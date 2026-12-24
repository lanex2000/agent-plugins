/**
 * 做什么:test/inbox.cases.mjs —— dsh-inbox 并发 FIFO 回执关联与 server.listen 早退防定时器泄漏回归用例
 * 入口:node test/inbox.cases.mjs
 * 判据:末行打印 CASES PASS 且退出码 0
 * 变更:2026-12-12: 新建(覆盖并发 queue 投递 FIFO/按ID摘除回执防串台、无效端口 listen 抛错清理 sweepTimer)
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { apply } from '../lib/inbox/index.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendJsonl, makeReplyBuffer, MAX_SESSIONS, readJsonl } from '../lib/inbox/inbox-store.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
}

function postMcp(port, token, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/mcp',
      method: 'POST',
      headers: {
        host: '127.0.0.1:' + port,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
        catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

await test('并发 queue 投递按会话维护 FIFO 队列,按 ID 摘除与无 ID shift 均不串台', async () => {
  const prevAllow = process.env.DSH_INBOX_ALLOW_NO_TOKEN;
  const prevToken = process.env.INBOX_TOKEN;
  process.env.INBOX_TOKEN = 'test-inbox-fifo-token';
  delete process.env.DSH_INBOX_ALLOW_NO_TOKEN;

  const port = 18790 + Math.floor(Math.random() * 1000);
  const prompted = [];
  let onSessionEvent = null;
  const cleanups = [];
  const ctx = {
    logger: { info() {}, warn() {} },
    get(svc) {
      if (svc === 'sessionController') {
        return {
          async list() { return [{ id: 'sess-fifo', updatedAt: new Date().toISOString() }]; },
          async prompt(req) { prompted.push(req); return { accepted: true }; },
        };
      }
      return null;
    },
    on(ev, fn) {
      if (ev === 'session/event') onSessionEvent = fn;
      return () => { onSessionEvent = null; };
    },
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') cleanups.push(d);
    },
  };

  const handle = apply(ctx, { port, dedupTtlMs: 5000 });
  await new Promise((r) => setTimeout(r, 80));
  try {
    const token = 'test-inbox-fifo-token';
    const uniq = String(Date.now());
    const r1 = await postMcp(port, token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'inbox_send', arguments: { sessionId: 'sess-fifo', text: 'msg-1-' + uniq } } });
    const r2 = await postMcp(port, token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'inbox_send', arguments: { sessionId: 'sess-fifo', text: 'msg-2-' + uniq } } });
    const r3 = await postMcp(port, token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'inbox_send', arguments: { sessionId: 'sess-fifo', text: 'msg-3-' + uniq } } });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 200);
    assert.equal(prompted.length, 3);
    const [id1, id2, id3] = prompted.map((p) => p.requestId);

    // 先收到显式携带 id2 的回执 -> 从队列中精确摘除 id2,不扰乱 id1/id3 顺序
    onSessionEvent({ id: 'sess-fifo' }, { type: 'assistant/message', data: { requestId: id2, message: { content: 'reply-for-2' } } });
    // 再收到两条未携带 requestId 的回执 -> 严格按 FIFO shift 出 id1、id3
    onSessionEvent({ id: 'sess-fifo' }, { type: 'assistant/message', data: { message: { content: 'reply-for-1' } } });
    onSessionEvent({ id: 'sess-fifo' }, { type: 'assistant/message', data: { message: { content: 'reply-for-3' } } });

    const q1 = await postMcp(port, token, { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'inbox_read', arguments: { sessionId: 'sess-fifo', requestId: id1 } } });
    const q2 = await postMcp(port, token, { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'inbox_read', arguments: { sessionId: 'sess-fifo', requestId: id2 } } });
    const q3 = await postMcp(port, token, { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'inbox_read', arguments: { sessionId: 'sess-fifo', requestId: id3 } } });

    assert.match(q1.body.result.content[0].text, /reply-for-1/);
    assert.match(q2.body.result.content[0].text, /reply-for-2/);
    assert.match(q3.body.result.content[0].text, /reply-for-3/);
  } finally {
    handle?.dispose?.();
    while (cleanups.length) cleanups.pop()();
    if (prevAllow === undefined) delete process.env.DSH_INBOX_ALLOW_NO_TOKEN;
    else process.env.DSH_INBOX_ALLOW_NO_TOKEN = prevAllow;
    if (prevToken === undefined) delete process.env.INBOX_TOKEN;
    else process.env.INBOX_TOKEN = prevToken;
  }
});

await test('server.listen 同步抛错早退时立即 clearInterval(sweepTimer) 无泄漏', async () => {
  const origClear = globalThis.clearInterval;
  const origListen = http.Server.prototype.listen;
  let cleared = 0;
  globalThis.clearInterval = (...args) => {
    cleared += 1;
    return origClear(...args);
  };
  http.Server.prototype.listen = () => {
    throw new Error('sync listen boom');
  };
  try {
    const res = apply({ logger: { info() {}, warn() {} } }, { port: 8799 });
    assert.equal(res, undefined);
    assert.ok(cleared >= 1, 'sweepTimer should be cleared when server.listen throws synchronously');
  } finally {
    http.Server.prototype.listen = origListen;
    globalThis.clearInterval = origClear;
  }
});

await test('NEW-05: 非法 port/dedupTtlMs/promptTimeoutMs 回退默认值', async () => {
  const origListen = http.Server.prototype.listen;
  const origSetInterval = globalThis.setInterval;
  const seenPorts = [];
  const seenIntervals = [];
  const warns = [];
  http.Server.prototype.listen = function mockListen(p) {
    seenPorts.push(p);
    return this;
  };
  globalThis.setInterval = (fn, ms, ...rest) => {
    seenIntervals.push(ms);
    return origSetInterval(fn, ms, ...rest);
  };
  try {
    const h1 = apply({ logger: { info() {}, warn(m) { warns.push(m); } } }, { port: 999999, dedupTtlMs: -1, promptTimeoutMs: NaN });
    h1?.dispose?.();
    const h2 = apply({ logger: { info() {}, warn(m) { warns.push(m); } } }, { port: 1.5, dedupTtlMs: Infinity, promptTimeoutMs: 0 });
    h2?.dispose?.();
    assert.deepEqual(seenPorts, [8799, 8799]);
    assert.deepEqual(seenIntervals, [60000, 60000]);
    assert.equal(warns.filter((w) => w.includes('非法 port 配置')).length, 2);
  } finally {
    http.Server.prototype.listen = origListen;
    globalThis.setInterval = origSetInterval;
  }
});

await test('inbox-store bySession 受 MAX_SESSIONS(128) 上限约束并淘汰最旧会话', async () => {
  assert.equal(MAX_SESSIONS, 128);
  const buf = makeReplyBuffer(5);
  for (let i = 1; i <= MAX_SESSIONS + 5; i += 1) {
    buf.push({ sessionId: 's-' + i, text: 'msg-' + i });
  }
  assert.equal(buf.sessionCount(), MAX_SESSIONS);
  // 最旧的 5 个会话应被淘汰
  for (let i = 1; i <= 5; i += 1) {
    assert.deepEqual(buf.last('s-' + i, 5), []);
  }
  // 较新会话正常保留
  assert.equal(buf.last('s-6', 1)[0]?.text, 'msg-6');
  assert.equal(buf.last('s-' + (MAX_SESSIONS + 5), 1)[0]?.text, 'msg-' + (MAX_SESSIONS + 5));

  // 活跃会话被再次 push 后刷新热度,淘汰最久未活跃的会话
  const lru = makeReplyBuffer(5, 3);
  lru.push({ sessionId: 'a', text: 'a1' });
  lru.push({ sessionId: 'b', text: 'b1' });
  lru.push({ sessionId: 'c', text: 'c1' });
  lru.push({ sessionId: 'a', text: 'a2' }); // 刷新 a
  lru.push({ sessionId: 'd', text: 'd1' }); // 应淘汰 b
  assert.equal(lru.sessionCount(), 3);
  assert.deepEqual(lru.last('b', 5), []);
  assert.equal(lru.last('a', 1)[0]?.text, 'a2');
  assert.equal(lru.last('d', 1)[0]?.text, 'd1');
});

await test('v10 P1(Gemini 4 Neon): ctl.prompt同步抛错纳入try/catch不泄漏pendingRequestsBySession', async () => {
  const prevToken = process.env.INBOX_TOKEN;
  process.env.INBOX_TOKEN = 'test-sync-throw-token';
  const port = 19790 + Math.floor(Math.random() * 1000);
  let callNum = 0;
  let onSessionEvent = null;
  const cleanups = [];
  const ctx = {
    logger: { info() {}, warn() {} },
    get(svc) {
      if (svc === 'sessionController') {
        return {
          async list() { return [{ id: 'sess-sync', updatedAt: new Date().toISOString() }]; },
          prompt(req) {
            callNum += 1;
            if (callNum === 1) throw new Error('sync boom');
            return Promise.resolve({ accepted: true, req });
          },
        };
      }
      return null;
    },
    on(ev, fn) { if (ev === 'session/event') onSessionEvent = fn; return () => {}; },
    effect(fn) { const d = fn(); if (typeof d === 'function') cleanups.push(d); },
  };
  const handle = apply(ctx, { port, dedupTtlMs: 5000 });
  await new Promise((r) => setTimeout(r, 80));
  try {
    const uniq = String(Date.now());
    const r1 = await postMcp(port, 'test-sync-throw-token', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'inbox_send', arguments: { sessionId: 'sess-sync', text: 'boom-' + uniq } } });
    assert.equal(r1.status, 200);
    assert.equal(r1.body.result?.isError, true);
    // 重试同内容不应被去重锁死,且后续回执应匹配新请求而非已失败的同步异常请求
    const r2 = await postMcp(port, 'test-sync-throw-token', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'inbox_send', arguments: { sessionId: 'sess-sync', text: 'boom-' + uniq } } });
    assert.equal(r2.status, 200);
    assert.notEqual(r2.body.result?.isError, true);
    onSessionEvent({ id: 'sess-sync' }, { type: 'assistant/message', data: { message: { content: 'ok-after-sync-throw' } } });
    const q = await postMcp(port, 'test-sync-throw-token', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'inbox_read', arguments: { sessionId: 'sess-sync' } } });
    assert.match(q.body.result.content[0].text, /ok-after-sync-throw/);
  } finally {
    handle?.dispose?.();
    while (cleanups.length) cleanups.pop()();
    if (prevToken === undefined) delete process.env.INBOX_TOKEN;
    else process.env.INBOX_TOKEN = prevToken;
  }
});

await test('v10 P1(Gemini 4 Neon): 单行超2MB触发裁剪时先JSON.parse截断text再序列化无坏行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-store-v10-'));
  const file = join(dir, 'replies.jsonl');
  try {
    // 写入一条 >2MB 的合法 JSONL 行
    const hugeRow = { sessionId: 's-big', text: 'A'.repeat(2_200_000) };
    writeFileSync(file, JSON.stringify(hugeRow) + '\n', 'utf8');
    appendJsonl(file, { sessionId: 's-big', text: 'next-line' });
    const loaded = readJsonl(file);
    assert.equal(loaded.bad, 0, 'truncated oversized single line must remain valid JSON');
    assert.equal(loaded.rows.length, 2);
    assert.equal(loaded.rows[0].truncated, true);
    assert.ok(loaded.rows[0].text.length < 1_000_000);
    assert.equal(loaded.rows[1].text, 'next-line');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test('holistic-review(Gemini 4 Neon): 非text字段超2MB时降级摘要壳截断保证合法JSON且不超预算', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-store-hr-'));
  const file = join(dir, 'replies.jsonl');
  try {
    const hugeMetaRow = { sessionId: 's-meta', text: 'short', extra: 'X'.repeat(2_200_000) };
    writeFileSync(file, JSON.stringify(hugeMetaRow) + '\n', 'utf8');
    appendJsonl(file, { sessionId: 's-meta', text: 'after-meta' });
    const loaded = readJsonl(file);
    assert.equal(loaded.bad, 0);
    assert.equal(loaded.rows.length, 2);
    assert.equal(loaded.rows[0].truncated, true);
    assert.equal(loaded.rows[0].extra, undefined);
    assert.equal(loaded.rows[0].sessionId, 's-meta');
    assert.equal(loaded.rows[1].text, 'after-meta');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

console.log('CASES PASS total=' + passed);
