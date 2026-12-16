/**
 * 做什么:test/read-cache.cases.mjs —— read-cache 顶层重复读短路、PTC 内层读写失效与 STOP-RETRY 回归用例
 * 入口:node dsh-toolbox/test/read-cache.cases.mjs
 * 判据:末行打印CASES PASS且退出码0;红=任一断言失败
 * 变更:2026-12-07(Gemini 4 Neon): 新建(覆盖同revision短路、写后失效、超热窗放行、连续二次逃生、REPEAT_OK=1、PTC内层跳过、stat兜底与pendingHints跨引用交付)
 * 2026-12-12(Gemini 4 Neon): 补充 repeat_ok=1/'1'、PTC 内层重复读与 ops_batch/apply_patch 写失效、链放行清零 guardBlockStreaks 用例
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as readCache from '../lib/components/read-cache.js';
import { apply } from '../lib/guards/index.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
}

function makeFakeHost() {
  const hooks = new Map();
  const cleanups = [];
  const ctx = {
    on(event, fn) {
      if (!hooks.has(event)) hooks.set(event, []);
      hooks.get(event).push(fn);
      return () => {
        const list = hooks.get(event) || [];
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
      };
    },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
    },
  };
  async function runExecute(exec, fn) {
    const list = hooks.get('tools/execute') || [];
    let idx = 0;
    const step = async () => {
      if (idx >= list.length) return fn();
      const h = list[idx++];
      return h(exec, step);
    };
    return step();
  }
  async function runPostExecute(exec, result) {
    const list = hooks.get('tools/post-execute') || [];
    let idx = 0;
    const step = async () => {
      if (idx >= list.length) return { kind: 'accept' };
      const h = list[idx++];
      return h(exec, result, step);
    };
    return step();
  }
  function disposeAll() {
    while (cleanups.length) cleanups.pop()();
  }
  return { ctx, runExecute, runPostExecute, disposeAll };
}

await test('同revision热窗内重复读触发短路,返回清晰提示且不刷lastTurn', async () => {
  readCache.reset();
  const { ctx, runPostExecute } = makeFakeHost();
  apply(ctx, { readCache: { enabled: true } });

  const exec1 = {
    name: 'ops_inspect_local_file',
    callId: 'c1',
    sessionId: 'sess-a',
    arguments: { path: '/repo/a.js', offset: 1, limit: 50 },
  };
  const fullContent = [{ type: 'text', text: 'FULL_BODY_LINE_1\nFULL_BODY_LINE_2' }];
  const res1 = { isError: false, value: { data: { revision: 'rev-100' } }, content: fullContent };

  const p1 = await runPostExecute(exec1, res1);
  assert.equal(p1.content, undefined);

  const exec2 = { ...exec1, callId: 'c2' };
  const p2 = await runPostExecute(exec2, res1);
  assert.ok(Array.isArray(p2.content));
  assert.match(p2.content[0].text, /\[read-cache 重复读短路\]/);
  assert.match(p2.content[0].text, /rev-100/);
  assert.match(p2.content[0].text, /再读一次将放行全文/);
});

await test('连续第2次命中短路触发逃生放行全文并重置计数,REPEAT_OK/repeat_ok兼容1与"1"', async () => {
  readCache.reset();
  const { ctx, runPostExecute } = makeFakeHost();
  apply(ctx, { readCache: { enabled: true } });

  const baseExec = {
    name: 'read',
    sessionId: 'sess-escape',
    arguments: { path: '/repo/b.js', offset: 10, limit: 40 },
  };
  const res = { isError: false, value: { revision: 'rev-200' }, content: [{ type: 'text', text: 'FULL_B' }] };

  const p1 = await runPostExecute({ ...baseExec, callId: 'e1' }, res);
  assert.equal(p1.content, undefined);

  const p2 = await runPostExecute({ ...baseExec, callId: 'e2' }, res);
  assert.match(p2.content[0].text, /\[read-cache 重复读短路\]/);

  const p3 = await runPostExecute({ ...baseExec, callId: 'e3' }, res);
  assert.equal(p3.content, undefined);

  const p4 = await runPostExecute({ ...baseExec, callId: 'e4' }, res);
  assert.match(p4.content[0].text, /\[read-cache 重复读短路\]/);

  const p5 = await runPostExecute({
    ...baseExec,
    callId: 'e5',
    arguments: { ...baseExec.arguments, REPEAT_OK: 1 },
  }, res);
  assert.equal(p5.content, undefined);

  const p6 = await runPostExecute({
    ...baseExec,
    callId: 'e6',
    arguments: { ...baseExec.arguments, repeat_ok: 1 },
  }, res);
  assert.equal(p6.content, undefined);

  const p7 = await runPostExecute({
    ...baseExec,
    callId: 'e7',
    arguments: { ...baseExec.arguments, repeat_ok: '1' },
  }, res);
  assert.equal(p7.content, undefined);
});

await test('改写后立即失效(单文件write/ops_batch/apply_patch)', async () => {
  readCache.reset();
  const { ctx, runExecute, runPostExecute } = makeFakeHost();
  apply(ctx, { readCache: { enabled: true }, textGuard: { enabled: false }, periodGuard: { enabled: false } });

  const readExec = {
    name: 'ops_read_file',
    sessionId: 'sess-write',
    arguments: { path: '/repo/c.js', offset: 1, limit: 80 },
  };
  const readRes = { isError: false, value: { data: { revision: 'rev-300' } }, content: [{ type: 'text', text: 'C_CONTENT' }] };

  await runPostExecute({ ...readExec, callId: 'w1' }, readRes);

  await runExecute({
    name: 'ops_edit_file',
    callId: 'w2',
    sessionId: 'sess-write',
    arguments: { path: '/repo/c.js' },
  }, async () => ({ isError: false, value: { ok: true }, content: [] }));

  const afterWrite = await runPostExecute({ ...readExec, callId: 'w3' }, readRes);
  assert.equal(afterWrite.content, undefined);

  await runExecute({
    name: 'ops_batch',
    callId: 'w4',
    sessionId: 'sess-write',
    arguments: { operations: [{ path: '/repo/c.js', old_string: 'a', new_string: 'b' }] },
  }, async () => ({ isError: false, value: { ok: true }, content: [] }));
  const afterBatch = await runPostExecute({ ...readExec, callId: 'w5' }, readRes);
  assert.equal(afterBatch.content, undefined);

  await runExecute({
    name: 'apply_patch',
    callId: 'w6',
    sessionId: 'sess-write',
    arguments: { patch: '*** Begin Patch\n*** Update File: /repo/c.js\n@@\n-a\n+b\n*** End Patch' },
  }, async () => ({ isError: false, value: { ok: true }, content: [] }));
  const afterPatch = await runPostExecute({ ...readExec, callId: 'w7' }, readRes);
  assert.equal(afterPatch.content, undefined);
});

await test('超过热区窗口(18次顶层调用)后自动放行全文防与dedupe折旧撞车', async () => {
  readCache.reset();
  const { ctx, runPostExecute } = makeFakeHost();
  apply(ctx, { readCache: { enabled: true } });

  const readExec = {
    name: 'read_file',
    sessionId: 'sess-hot',
    arguments: { path: '/repo/d.js', offset: 1, limit: 100 },
  };
  const readRes = { isError: false, value: { data: { revision: 'rev-400' } }, content: [{ type: 'text', text: 'D_CONTENT' }] };

  const p1 = await runPostExecute({ ...readExec, callId: 'h0' }, readRes);
  assert.equal(p1.content, undefined);

  for (let i = 1; i <= 18; i += 1) {
    await runPostExecute(
      { name: 'dsh_find', callId: 'other-' + i, sessionId: 'sess-hot', arguments: { query: 'x' + i } },
      { isError: false, value: { ok: true }, content: [{ type: 'text', text: 'ok' }] },
    );
  }

  const pAfter = await runPostExecute({ ...readExec, callId: 'h-after' }, readRes);
  assert.equal(pAfter.content, undefined);
});

await test('PTC内层调用(!isInnerCall=false)绝不短路,保留结构化返回', async () => {
  readCache.reset();
  const { ctx, runPostExecute } = makeFakeHost();
  apply(ctx, { readCache: { enabled: true } });

  const innerExec1 = {
    name: 'ops_read_files',
    callId: 'in1',
    rootCallId: 'root1',
    parent: { callId: 'root1' },
    sessionId: 'sess-ptc',
    arguments: { files: [{ path: '/repo/e.js', offset: 1, limit: 30 }] },
  };
  const res = {
    isError: false,
    value: { data: { items: [{ path: '/repo/e.js', revision: 'rev-500', items: ['line1'] }] } },
    content: [{ type: 'text', text: '{"items":["line1"]}' }],
  };

  await runPostExecute({ ...innerExec1, parent: undefined, callId: 'top1' }, res);

  const innerRes = await runPostExecute({ ...innerExec1, callId: 'in2' }, res);
  assert.equal(innerRes.content, undefined);
});

await test('PTC内层跨轮重复读正确记录并出ptc-hint,内层ops_batch/apply_patch写后立即失效', async () => {
  readCache.reset();
  const { ctx, runPostExecute, disposeAll } = makeFakeHost();
  apply(ctx, { readCache: { enabled: false }, outputGuard: { enabled: false } });

  const innerRes = { isError: false, value: { ok: true }, content: [{ type: 'text', text: 'ok' }] };
  const topRes = { isError: false, value: { ok: true }, content: [{ type: 'text', text: 'run-ok' }] };

  // 轮1: 内层读 /repo/ptc1.js 与 /repo/ptc2.js
  await runPostExecute({
    name: 'ops_read_files',
    callId: 'i1',
    rootCallId: 'r1',
    parent: { callId: 'r1' },
    sessionId: 'sess-ptc-track',
    arguments: { files: [{ path: '/repo/ptc1.js' }, { path: '/repo/ptc2.js' }] },
  }, innerRes);
  await runPostExecute({ name: 'run_code', callId: 'r1', rootCallId: 'r1', sessionId: 'sess-ptc-track', arguments: {} }, topRes);

  // 轮2: 内层 ops_batch 改 /repo/ptc2.js，再读 /repo/ptc1.js 和 /repo/ptc2.js
  await runPostExecute({
    name: 'ops_batch',
    callId: 'i2w',
    rootCallId: 'r2',
    parent: { callId: 'r2' },
    sessionId: 'sess-ptc-track',
    arguments: { operations: [{ path: '/repo/ptc2.js', old_string: 'a', new_string: 'b' }] },
  }, innerRes);
  await runPostExecute({
    name: 'ops_read_files',
    callId: 'i2r',
    rootCallId: 'r2',
    parent: { callId: 'r2' },
    sessionId: 'sess-ptc-track',
    arguments: { files: [{ path: '/repo/ptc1.js' }, { path: '/repo/ptc2.js' }] },
  }, innerRes);
  const top2 = await runPostExecute({ name: 'run_code', callId: 'r2', rootCallId: 'r2', sessionId: 'sess-ptc-track', arguments: {} }, topRes);
  const joined2 = (top2.content || []).map((b) => b.text).join('\n');
  assert.match(joined2, /\[ptc-hint\].*重复读:\/repo\/ptc1\.js/);
  assert.doesNotMatch(joined2, /\/repo\/ptc2\.js/);

  // 轮3: 内层 apply_patch 改 /repo/ptc2.js 后再读不应触发重复读提示
  await runPostExecute({
    name: 'apply_patch',
    callId: 'i3w',
    rootCallId: 'r3',
    parent: { callId: 'r3' },
    sessionId: 'sess-ptc-track',
    arguments: { patch: '*** Begin Patch\n*** Update File: /repo/ptc2.js\n@@\n-b\n+c\n*** End Patch' },
  }, innerRes);
  await runPostExecute({
    name: 'read',
    callId: 'i3r',
    rootCallId: 'r3',
    parent: { callId: 'r3' },
    sessionId: 'sess-ptc-track',
    arguments: { path: '/repo/ptc2.js' },
  }, innerRes);
  const top3 = await runPostExecute({ name: 'run_code', callId: 'r3', rootCallId: 'r3', sessionId: 'sess-ptc-track', arguments: {} }, topRes);
  assert.equal(top3.content, undefined);

  disposeAll();
});

await test('链放行清零guardBlockStreaks:90s内非连续撞同闸不误触[STOP-RETRY],连续撞仍触发', async () => {
  readCache.reset();
  const { ctx, runExecute } = makeFakeHost();
  apply(ctx, { readCache: { enabled: false }, outputGuard: { enabled: false }, textGuard: { enabled: false } });

  const sid = 'sess-streak';
  const t0 = 1_700_000_000_000;

  // 第1次撞 search-guard
  await assert.rejects(
    () => runExecute({ name: 'bash', sessionId: sid, _ts: t0, arguments: { command: 'rg foo .' } }, async () => 'ok'),
    (e) => !String(e.message).includes('[STOP-RETRY]'),
  );

  // 中间正常放行一次 -> 清零 guardBlockStreaks
  const passRes = await runExecute({ name: 'dsh_find', sessionId: sid, _ts: t0 + 1000, arguments: { query: 'foo' } }, async () => 'ok');
  assert.equal(passRes, 'ok');

  // 90s 内再次撞 search-guard(非连续) -> 不应误触 [STOP-RETRY]
  await assert.rejects(
    () => runExecute({ name: 'bash', sessionId: sid, _ts: t0 + 2000, arguments: { command: 'rg bar .' } }, async () => 'ok'),
    (e) => !String(e.message).includes('[STOP-RETRY]'),
  );

  // 紧接着连续第2次撞 search-guard -> 必须触发 [STOP-RETRY]
  await assert.rejects(
    () => runExecute({ name: 'bash', sessionId: sid, _ts: t0 + 3000, arguments: { command: 'rg baz .' } }, async () => 'ok'),
    (e) => String(e.message).includes('[STOP-RETRY]'),
  );
});

await test('无显式revision时用statSync(mtimeMs:size)兜底且文件改写后自动失效', async () => {
  readCache.reset();
  const dir = mkdtempSync(join(tmpdir(), 'dsh-rc-'));
  try {
    const fp = join(dir, 'sample.txt');
    writeFileSync(fp, 'hello world\n', 'utf8');
    const { ctx, runPostExecute } = makeFakeHost();
    apply(ctx, { readCache: { enabled: true } });

    const exec = { name: 'read', sessionId: 'sess-stat', arguments: { path: fp, offset: 1, limit: 20 } };
    const res = { isError: false, value: {}, content: [{ type: 'text', text: 'hello world\n' }] };

    const p1 = await runPostExecute({ ...exec, callId: 's1' }, res);
    assert.equal(p1.content, undefined);

    const p2 = await runPostExecute({ ...exec, callId: 's2' }, res);
    assert.match(p2.content[0].text, /\[read-cache 重复读短路\]/);

    writeFileSync(fp, 'hello world updated content!\n', 'utf8');
    const p3 = await runPostExecute({ ...exec, callId: 's3' }, res);
    assert.equal(p3.content, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test('pendingHints按callId存取:execute与post-execute传不同exec对象引用时warn提示不丢失', async () => {
  readCache.reset();
  const { ctx, runExecute, runPostExecute } = makeFakeHost();
  apply(ctx, { modes: { 'delete-guard': 'warn' }, readCache: { enabled: false } });

  const execIn = {
    name: 'bash',
    callId: 'call-diff-ref-1',
    sessionId: 'sess-hint',
    arguments: { command: 'rm -rf /repo/important.js' },
  };
  const envelope = { isError: false, value: { ok: true }, content: [{ type: 'text', text: 'cmd-out' }] };
  await runExecute(execIn, async () => envelope);

  const execPost = { ...execIn };
  assert.notEqual(execPost, execIn);
  const postRes = await runPostExecute(execPost, envelope);
  assert.ok(Array.isArray(postRes.content));
  assert.equal(postRes.content.length, 2);
  assert.match(postRes.content[1].text, /删除闸|回收站|rm/);
});

await test('PTC内层重复读在tools/execute短路保留宿主value结构契约,写工具立即失效', async () => {
  readCache.reset();
  const { ctx, runExecute, disposeAll } = makeFakeHost();
  apply(ctx, { readCache: { enabled: true }, textGuard: { enabled: false }, periodGuard: { enabled: false } });

  const innerExec = {
    name: 'ops_read_file',
    callId: 'ptc-in-1',
    parent: { callId: 'ptc-root-1' },
    sessionId: 'sess-ptc-inner',
    arguments: { path: '/repo/inner.js', offset: 1, limit: 100 },
  };
  const fullBody = 'LINE_1\n' + 'x'.repeat(2000);
  const fullEnvelope = {
    isError: false,
    value: { data: { path: '/repo/inner.js', revision: 'rev-in-1', content: fullBody } },
    content: [{ type: 'text', text: fullBody }],
  };

  // 第1次内层读: 放行全文并入缓存, 同时从 parent.callId 透传 rootCallId
  const r1 = await runExecute({ ...innerExec }, async () => fullEnvelope);
  assert.equal(r1.value.data.content, fullBody);

  // 第2次内层读: 短路为结构化 {cached:true,unchanged:true,revision,path,hint}, 保留 isError/value 对象契约
  const exec2 = { ...innerExec, callId: 'ptc-in-2' };
  const r2 = await runExecute(exec2, async () => fullEnvelope);
  assert.equal(r2.isError, false);
  assert.equal(typeof r2.value, 'object');
  assert.equal(r2[readCache.READ_CACHE_META]?.cached, true);
  assert.equal(r2[readCache.READ_CACHE_META]?.unchanged, true);
  assert.equal(Object.hasOwn(r2.value, 'cached'), false);
  const meta2 = r2[readCache.READ_CACHE_META];
  assert.equal(meta2?.revision, 'rev-in-1');
  assert.equal(meta2?.path, '/repo/inner.js');
  assert.equal(typeof meta2?.hint, 'string');
  assert.ok(!/[\r\n。]/.test(meta2.hint));
  assert.equal(JSON.parse(r2.content[0].text).cached, true);
  assert.equal(exec2.rootCallId, 'ptc-root-1');

  // 内层写工具立即失效缓存 -> 再次内层读必须放行全文
  await runExecute({
    name: 'ops_edit_file',
    callId: 'ptc-w-1',
    parent: { callId: 'ptc-root-1' },
    sessionId: 'sess-ptc-inner',
    arguments: { path: '/repo/inner.js' },
  }, async () => ({ isError: false, value: { ok: true }, content: [] }));

  const r3 = await runExecute({ ...innerExec, callId: 'ptc-in-3' }, async () => fullEnvelope);
  assert.equal(r3.value.data.content, fullBody);
  assert.equal(r3.value.cached, undefined);

  disposeAll();
});

await test('外层run_code通过AsyncLocalStorage向内层透传rootCallId,且obs-log统一记录rootCallId/shortCircuit/fixHint', async () => {
  readCache.reset();
  const { mountObsLog } = await import('../lib/obs/components/obs-log.js');
  const { readdirSync, readFileSync } = await import('node:fs');
  const logDir = mkdtempSync(join(tmpdir(), 'dsh-obs-rc-'));
  try {
    const { ctx, runExecute, disposeAll } = makeFakeHost();
    mountObsLog(ctx, { dir: logDir, enabled: true });
    apply(ctx, { readCache: { enabled: true }, textGuard: { enabled: false }, periodGuard: { enabled: false } });

    const innerRes = {
      isError: false,
      value: { data: { path: '/repo/nested.js', revision: 'rev-nest-1', content: 'BIG_CONTENT' } },
      content: [{ type: 'text', text: 'BIG_CONTENT' }],
    };

    const innerExec1 = { name: 'read', callId: 'c-in-1', parent: {}, sessionId: 'sess-als', arguments: { path: '/repo/nested.js' } };
    const innerExec2 = { name: 'read', callId: 'c-in-2', parent: {}, sessionId: 'sess-als', arguments: { path: '/repo/nested.js' } };

    await runExecute(
      { name: 'run_code', callId: 'root-als-99', sessionId: 'sess-als', arguments: { code: '1+1' } },
      async () => {
        await runExecute(innerExec1, async () => innerRes);
        const hitRes = await runExecute(innerExec2, async () => innerRes);
        assert.equal(hitRes[readCache.READ_CACHE_META]?.cached, true);
        assert.equal(hitRes[readCache.READ_CACHE_META]?.unchanged, true);
        assert.equal(Object.hasOwn(hitRes.value, 'cached'), false);
        return { isError: false, value: { ok: true }, content: [{ type: 'text', text: 'done' }] };
      },
    );

    assert.equal(innerExec1.rootCallId, 'root-als-99');
    assert.equal(innerExec2.rootCallId, 'root-als-99');

    const files = readdirSync(logDir).filter((f) => f.startsWith('obs-') && f.endsWith('.jsonl'));
    assert.equal(files.length, 1);
    const rows = readFileSync(join(logDir, files[0]), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const scRow = rows.find((r) => r.ev === 'tool-done' && r.tool === 'read' && r.shortCircuit === true);
    assert.ok(scRow, 'obs-log should record shortCircuit=true for inner read-cache hit');
    assert.equal(scRow.rootCallId, 'root-als-99');
    assert.equal(typeof scRow.fixHint, 'string');
    assert.ok(!/[\r\n。]/.test(scRow.fixHint));
    disposeAll();
  } finally {
    rmSync(logDir, { recursive: true, force: true });
  }
});

await test('PTC内层ops_read_files命中保留data.items[].content完整正文(脚本split不抛TypeError)', async () => {
  readCache.reset();
  const { ctx, runExecute, disposeAll } = makeFakeHost();
  apply(ctx, { readCache: { enabled: true }, textGuard: { enabled: false }, periodGuard: { enabled: false } });

  const innerExec = {
    name: 'ops_read_files',
    callId: 'ptc-items-1',
    parent: { callId: 'ptc-root-items' },
    sessionId: 'sess-ptc-items',
    arguments: { files: [{ path: '/repo/x.js' }, { path: '/repo/y.js' }] },
  };
  const batchEnv = {
    isError: false,
    value: {
      data: {
        items: [
          { path: '/repo/x.js', revision: 'rev-x1', content: 'alpha\nbeta' },
          { path: '/repo/y.js', revision: 'rev-y1', content: 'gamma\ndelta' },
        ],
      },
    },
    content: [{ type: 'text', text: '{"items":2}' }],
  };

  await runExecute({ ...innerExec }, async () => batchEnv);
  const r2 = await runExecute({ ...innerExec, callId: 'ptc-items-2' }, async () => batchEnv);
  assert.equal(r2[readCache.READ_CACHE_META]?.cached, true);
  assert.equal(r2[readCache.READ_CACHE_META]?.unchanged, true);
  assert.equal(Object.hasOwn(r2.value, 'cached'), false);
  assert.deepEqual(r2.value.data.items[0].content.split('\n'), ['alpha', 'beta']);
  assert.deepEqual(r2.value.data.items[1].content.split('\n'), ['gamma', 'delta']);
  disposeAll();
});

await test('安全区间包含(fail-closed):无截断且<8192才标真full,含截断或>=8192不误短路子区间,保留按请求键逃生阀', async () => {
  readCache.reset();
  const { ctx, runPostExecute, disposeAll } = makeFakeHost();
  apply(ctx, { readCache: { enabled: true } });

  // 1) 真 full (<8192 且无截断标记) -> 子区间命中短路 -> 同一子区间第2次逃生放行
  const smallFullRes = { isError: false, value: { data: { revision: 'rev-f1', content: 'line1\nline2\nline3' } }, content: [{ type: 'text', text: 'line1\nline2\nline3' }] };
  await runPostExecute({ name: 'ops_read_file', callId: 'f1', sessionId: 'sess-range', arguments: { path: '/repo/small.js' } }, smallFullRes);

  const sub1 = await runPostExecute(
    { name: 'ops_read_file', callId: 'f2', sessionId: 'sess-range', arguments: { path: '/repo/small.js', offset: 1, limit: 2 } },
    { isError: false, value: { data: { revision: 'rev-f1', content: 'line1\nline2' } }, content: [{ type: 'text', text: 'line1\nline2' }] },
  );
  assert.ok(Array.isArray(sub1.content));
  assert.match(sub1.content[0].text, /\[read-cache 重复读短路\]/);

  // 同子区间连续第2次 -> 触发按请求键的 consecutiveHits 逃生阀放行
  const sub2 = await runPostExecute(
    { name: 'ops_read_file', callId: 'f3', sessionId: 'sess-range', arguments: { path: '/repo/small.js', offset: 1, limit: 2 } },
    { isError: false, value: { data: { revision: 'rev-f1', content: 'line1\nline2' } }, content: [{ type: 'text', text: 'line1\nline2' }] },
  );
  assert.equal(sub2.content, undefined);

  // 2) 含 complete=false 截断标记 -> fail-closed 不标真 full -> 子区间必须放行
  const truncRes = { isError: false, value: { data: { revision: 'rev-t1', content: 'partial complete=false' } }, content: [{ type: 'text', text: 'partial complete=false' }] };
  await runPostExecute({ name: 'ops_read_file', callId: 't1', sessionId: 'sess-range', arguments: { path: '/repo/trunc.js' } }, truncRes);
  const subTrunc = await runPostExecute(
    { name: 'ops_read_file', callId: 't2', sessionId: 'sess-range', arguments: { path: '/repo/trunc.js', offset: 1, limit: 10 } },
    { isError: false, value: { data: { revision: 'rev-t1', content: 'part' } }, content: [{ type: 'text', text: 'part' }] },
  );
  assert.equal(subTrunc.content, undefined);

  // 3) 正文 >= 8192 字符 -> fail-closed 不标真 full -> 子区间必须放行
  const bigText = 'a'.repeat(8192);
  const bigRes = { isError: false, value: { data: { revision: 'rev-big1', content: bigText } }, content: [{ type: 'text', text: bigText }] };
  await runPostExecute({ name: 'ops_read_file', callId: 'b1', sessionId: 'sess-range', arguments: { path: '/repo/big.js' } }, bigRes);
  const subBig = await runPostExecute(
    { name: 'ops_read_file', callId: 'b2', sessionId: 'sess-range', arguments: { path: '/repo/big.js', offset: 1, limit: 20 } },
    { isError: false, value: { data: { revision: 'rev-big1', content: 'slice' } }, content: [{ type: 'text', text: 'slice' }] },
  );
  assert.equal(subBig.content, undefined);
  disposeAll();
});

await test('顶层post-execute对ops_read_files支持逐项部分短路:未变项替短提示,新增/变更项完整保留', async () => {
  readCache.reset();
  const { ctx, runPostExecute, disposeAll } = makeFakeHost();
  apply(ctx, { readCache: { enabled: true } });

  const seedExec = {
    name: 'ops_read_files',
    callId: 'p1',
    sessionId: 'sess-partial',
    arguments: { files: [{ path: '/repo/keep.js', offset: 1, limit: 20 }] },
  };
  const seedRes = {
    isError: false,
    value: { data: { items: [{ path: '/repo/keep.js', revision: 'rev-k1', content: 'KEEP_BODY' }] } },
    content: [{ type: 'text', text: 'KEEP_BODY' }],
  };
  await runPostExecute(seedExec, seedRes);

  const batchExec = {
    name: 'ops_read_files',
    callId: 'p2',
    sessionId: 'sess-partial',
    arguments: { files: [{ path: '/repo/keep.js', offset: 1, limit: 20 }, { path: '/repo/fresh.js', offset: 1, limit: 20 }] },
  };
  const batchRes = {
    isError: false,
    value: {
      data: {
        items: [
          { path: '/repo/keep.js', revision: 'rev-k1', content: 'KEEP_BODY' },
          { path: '/repo/fresh.js', revision: 'rev-f2', content: 'FRESH_BODY_FULL' },
        ],
      },
    },
    content: [{ type: 'text', text: 'KEEP_BODY' }, { type: 'text', text: 'FRESH_BODY_FULL' }],
  };
  const partialOut = await runPostExecute(batchExec, batchRes);
  assert.ok(Array.isArray(partialOut.content));
  assert.equal(partialOut.content.length, 2);
  assert.match(partialOut.content[0].text, /\[read-cache 重复读短路\]/);
  assert.equal(partialOut.content[1].text, 'FRESH_BODY_FULL');
  disposeAll();
});

await test('guards卸载effect同步清空readCache/repeatGuard/gateGuard模块级状态', async () => {
  const gateGuard = await import('../lib/components/gate-guard.js');
  const repeatGuard = await import('../lib/components/repeat-guard.js');
  readCache.reset();
  repeatGuard.reset();
  gateGuard.resetCounters();

  const { ctx, runPostExecute, disposeAll } = makeFakeHost();
  apply(ctx, { readCache: { enabled: true } });

  const exec = { name: 'read', callId: 'u1', sessionId: 'sess-unmount', arguments: { path: '/repo/u.js' } };
  const res = { isError: false, value: { revision: 'rev-u1' }, content: [{ type: 'text', text: 'U_BODY' }] };
  await runPostExecute(exec, res);
  gateGuard.markAskApproved('sess-unmount', 'gate');
  assert.equal(gateGuard.hasRecentAsk('sess-unmount', 'gate'), true);

  disposeAll();
  assert.equal(gateGuard.hasRecentAsk('sess-unmount', 'gate'), false);

  // 重新挂载后之前缓存已清空,读同文件不会命中短路
  const host2 = makeFakeHost();
  apply(host2.ctx, { readCache: { enabled: true } });
  const afterReload = await host2.runPostExecute({ ...exec, callId: 'u2' }, res);
  assert.equal(afterReload.content, undefined);
  host2.disposeAll();
});

console.log('CASES PASS total=' + passed);
