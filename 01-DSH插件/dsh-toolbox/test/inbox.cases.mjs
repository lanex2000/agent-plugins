/**
 * 做什么:test/inbox.cases.mjs —— dsh-inbox 并发 FIFO 回执关联与 server.listen 早退防定时器泄漏回归用例
 * 入口:node test/inbox.cases.mjs
 * 判据:末行打印 CASES PASS 且退出码 0
 * 变更:2026-12-12: 新建(覆盖并发 queue 投递 FIFO/按ID摘除回执防串台、无效端口 listen 抛错清理 sweepTimer)
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { apply } from '../lib/inbox/index.js';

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
  let cleared = 0;
  globalThis.clearInterval = (...args) => {
    cleared += 1;
    return origClear(...args);
  };
  try {
    const res = apply({ logger: { info() {}, warn() {} } }, { port: 999999 });
    assert.equal(res, undefined);
    assert.ok(cleared >= 1, 'sweepTimer should be cleared when server.listen throws synchronously');
  } finally {
    globalThis.clearInterval = origClear;
  }
});

console.log('CASES PASS total=' + passed);
