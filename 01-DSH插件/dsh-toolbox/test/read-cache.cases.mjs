/**
 * 做什么:test/read-cache.cases.mjs —— read-cache 顶层重复读短路与 pendingHints 跨引用回归用例
 * 入口:node dsh-toolbox/test/read-cache.cases.mjs
 * 判据:末行打印CASES PASS且退出码0;红=任一断言失败
 * 变更:2026-12-07(Gemini 4 Neon): 新建(覆盖同revision短路、写后失效、超热窗放行、连续二次逃生、REPEAT_OK=1、PTC内层跳过、stat兜底与pendingHints跨引用交付)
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
    effect() {},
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
  return { ctx, runExecute, runPostExecute };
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

  // 第1次读:放行全文
  const p1 = await runPostExecute(exec1, res1);
  assert.equal(p1.content, undefined);

  // 第2次同参同revision读:命中短路
  const exec2 = { ...exec1, callId: 'c2' };
  const p2 = await runPostExecute(exec2, res1);
  assert.ok(Array.isArray(p2.content));
  assert.match(p2.content[0].text, /\[read-cache 重复读短路\]/);
  assert.match(p2.content[0].text, /rev-100/);
  assert.match(p2.content[0].text, /再读一次将放行全文/);
});

await test('连续第2次命中短路触发逃生放行全文并重置计数,REPEAT_OK=1立即放行', async () => {
  readCache.reset();
  const { ctx, runPostExecute } = makeFakeHost();
  apply(ctx, { readCache: { enabled: true } });

  const baseExec = {
    name: 'read',
    sessionId: 'sess-escape',
    arguments: { path: '/repo/b.js', offset: 10, limit: 40 },
  };
  const res = { isError: false, value: { revision: 'rev-200' }, content: [{ type: 'text', text: 'FULL_B' }] };

  // 1: 首次放行
  const p1 = await runPostExecute({ ...baseExec, callId: 'e1' }, res);
  assert.equal(p1.content, undefined);

  // 2: 第1次重复 -> 短路
  const p2 = await runPostExecute({ ...baseExec, callId: 'e2' }, res);
  assert.match(p2.content[0].text, /\[read-cache 重复读短路\]/);

  // 3: 连续第2次重复 -> 逃生放行全文并重置计数
  const p3 = await runPostExecute({ ...baseExec, callId: 'e3' }, res);
  assert.equal(p3.content, undefined);

  // 4: 重置后再读 -> 再次短路
  const p4 = await runPostExecute({ ...baseExec, callId: 'e4' }, res);
  assert.match(p4.content[0].text, /\[read-cache 重复读短路\]/);

  // 5: 传 REPEAT_OK=1 -> 直接放行
  const p5 = await runPostExecute({
    ...baseExec,
    callId: 'e5',
    arguments: { ...baseExec.arguments, REPEAT_OK: 1 },
  }, res);
  assert.equal(p5.content, undefined);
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

  // 首次读进缓存
  await runPostExecute({ ...readExec, callId: 'w1' }, readRes);

  // 单文件写入失效
  await runExecute({
    name: 'ops_edit_file',
    callId: 'w2',
    sessionId: 'sess-write',
    arguments: { path: '/repo/c.js' },
  }, async () => ({ isError: false, value: { ok: true }, content: [] }));

  // 写后即使用同revision也不会短路(缓存已清)
  const afterWrite = await runPostExecute({ ...readExec, callId: 'w3' }, readRes);
  assert.equal(afterWrite.content, undefined);

  // ops_batch 失效
  await runExecute({
    name: 'ops_batch',
    callId: 'w4',
    sessionId: 'sess-write',
    arguments: { operations: [{ path: '/repo/c.js', old_string: 'a', new_string: 'b' }] },
  }, async () => ({ isError: false, value: { ok: true }, content: [] }));
  const afterBatch = await runPostExecute({ ...readExec, callId: 'w5' }, readRes);
  assert.equal(afterBatch.content, undefined);

  // apply_patch 失效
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

  // 第1次读(turn=1)
  const p1 = await runPostExecute({ ...readExec, callId: 'h0' }, readRes);
  assert.equal(p1.content, undefined);

  // 中间穿插 18 次其它顶层工具调用(turn 走到 19)
  for (let i = 1; i <= 18; i += 1) {
    await runPostExecute(
      { name: 'dsh_find', callId: 'other-' + i, sessionId: 'sess-hot', arguments: { query: 'x' + i } },
      { isError: false, value: { ok: true }, content: [{ type: 'text', text: 'ok' }] },
    );
  }

  // 第20次调用再读(age = 20 - 1 = 19 > 18) -> 必须放行全文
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

  // 先顶层读一次写入缓存
  await runPostExecute({ ...innerExec1, parent: undefined, callId: 'top1' }, res);

  // 内层再读同文件同revision:必须原样透传(不得短路)
  const innerRes = await runPostExecute({ ...innerExec1, callId: 'in2' }, res);
  assert.equal(innerRes.content, undefined);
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

    // 第1次放行
    const p1 = await runPostExecute({ ...exec, callId: 's1' }, res);
    assert.equal(p1.content, undefined);

    // 第2次同文件未改 -> 短路
    const p2 = await runPostExecute({ ...exec, callId: 's2' }, res);
    assert.match(p2.content[0].text, /\[read-cache 重复读短路\]/);

    // 外部改写文件(字节数变化) -> statSync兜底revision变了 -> 放行全文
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

  // 宿主在 post-execute 传一个全新克隆对象(不同引用, 同 callId)
  const execPost = { ...execIn };
  assert.notEqual(execPost, execIn);
  const postRes = await runPostExecute(execPost, envelope);
  assert.ok(Array.isArray(postRes.content));
  assert.equal(postRes.content.length, 2);
  assert.match(postRes.content[1].text, /删除闸|回收站|rm/);
});

console.log('CASES PASS total=' + passed);
