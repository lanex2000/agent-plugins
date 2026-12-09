/**
 * 做什么:mode-gate-selftest.mjs —— P0 越权物理硬闸离线自检(零宿主依赖,临时 DATA_ROOT 不碰真实状态)
 * 入口:node scripts/mode-gate-selftest.mjs
 * 判据:末行打印 MODE GATE SELFTEST PASS;任意断言失败非零退出
 * 变更:2026-12-09(Gemini 4 Neon): 新建 P0 越权硬闸离线自检(直测 division + call-gate 真实联动与 index.js 源码接线断言)
 * ⚠ 踩过:离线环境无宿主 @deepseek-ai/dsh-tools,不得直接 import lib/index.js 触发 define-tool.js 宿主硬校验
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as division from '../lib/modules/division.js';
import { mountCallGate } from '../lib/core/call-gate.js';

const __dir = dirname(fileURLToPath(import.meta.url));
const tempRoot = mkdtempSync(join(tmpdir(), 'maid-p0-selftest-'));

try {
  // 静态接线断言:确认 lib/index.js 真实挂接了 llm/stream 观察者、checkMaidModeGate 并删除了单步解锁误导示例
  const indexSrc = readFileSync(join(__dir, '../lib/index.js'), 'utf8');
  assert.ok(indexSrc.includes("ctx.on('llm/stream'"), 'lib/index.js 必须挂载 llm/stream 轮次指纹观察者');
  assert.ok(indexSrc.includes('division.checkMaidModeGate('), 'lib/index.js 必须调用 division.checkMaidModeGate');
  assert.ok(!indexSrc.includes('standby: false, confirm: true'), 'maid_mode 工具描述不得残留单步解锁示例');

  // 搭建真实 call-gate 桩(无宿主依赖)
  const execHooks = [];
  const ctx = {
    on(ev, fn) { if (ev === 'tools/execute') execHooks.push(fn); return () => {}; },
    effect() {},
  };
  const sid = 'sess-p0-test';
  const spawnGate = {
    sessionId: sid,
    usedSlugs: [],
    noteSession() {},
    reserve() {
      const tk = division.consumeSpawnTicket(tempRoot, sid);
      if (!tk.consumed) return { ok: false, why: '一次性拉人票已耗尽(剩余0张)' };
      return { ok: true, consumed: true };
    },
    commit() {},
    refund() {},
  };
  mountCallGate(ctx, {}, {
    LOGGER: { info() {}, warn() {}, error() {} },
    RECORDER: { note() {} },
    CALLS: { tool() {} },
    procedure: { check: () => ({ ok: true }) },
    DATA_ROOT: tempRoot,
    ledgerRoot: tempRoot,
    spawnGate,
  });
  assert.equal(execHooks.length, 1, 'call-gate 应挂载 1 条 tools/execute 钩子');

  const fireToolExec = async (toolName, args) => {
    return execHooks[0]({ name: toolName, toolName, tool: { name: toolName }, arguments: args, agent: { session: { id: sid } } }, async () => ({ ok: true }));
  };

  // 用例 1: 真实用户消息到来 -> 首次从 solo 切 team 同次传 standby=false 必须硬拒
  division.resetTurnAuth();
  const fp1 = division.extractLastUserFp([{ role: 'user', content: '就叫一格来干这活' }]);
  assert.ok(fp1, '应提取出首条用户消息指纹');
  division.noteUserTurn(sid, fp1, '就叫一格来干这活');

  const g1 = division.checkMaidModeGate({ curMode: 'solo', want: 'team', hasStandbyArg: true, standby: false, sessionId: sid });
  assert.equal(g1.ok, false, 'solo->team 同次 standby=false 必须被拒');
  assert.equal(g1.code, 'solo-to-team-standby-false');
  assert.ok(g1.note.includes('[越权硬闸]'));

  // 用例 1b: 大人原话里没有授权词 -> 任何特权 maid_mode(开团/补票/解锁)一律硬拒(堵「先补票再派格」的空子)
  const sidNoGrant = sid + '-nogrant';
  division.resetTurnAuth(sidNoGrant);
  const fpNg = division.extractLastUserFp([{ role: 'user', content: '看下这两个模块' }]);
  division.noteUserTurn(sidNoGrant, fpNg, '看下这两个模块');
  const g1b = division.checkMaidModeGate({ curMode: 'team', want: 'team', hasStandbyArg: false, standby: undefined, sessionId: sidNoGrant });
  assert.equal(g1b.ok, false, '无授权词时禁止自助补票');
  assert.equal(g1b.code, 'no-user-grant');
  const g1c = division.checkMaidModeGate({ curMode: 'team', want: '', hasStandbyArg: true, standby: false, sessionId: sidNoGrant });
  assert.equal(g1c.code, 'no-user-grant', '无授权词时禁止自助解锁写盘');
  division.noteUserTurn(sidNoGrant, 'fp-2:4:x', '叫呗');
  const g1d = division.checkMaidModeGate({ curMode: 'team', want: 'team', hasStandbyArg: false, standby: undefined, sessionId: sidNoGrant });
  assert.equal(g1d.ok, true, '大人说「叫呗」后放行');

  // 用例 2: solo 正常切 team(不传 standby) -> 放行并强制落 standby=true
  const g2 = division.checkMaidModeGate({ curMode: 'solo', want: 'team', hasStandbyArg: false, standby: undefined, sessionId: sid });
  assert.equal(g2.ok, true, 'solo->team 待命进团应放行');
  const st2 = division.writeMode(tempRoot, 'team', 'test', 'model', [], true);
  assert.equal(st2.standby, true);

  // 用例 3: 余票 0 时真实触发 call-gate 拦截 spawn_teammate -> 自动上锁,同回合禁止自助补票/解锁
  division.grantSpawnTickets(tempRoot, 0, 'exhausted', sid);
  let blocked = false;
  try {
    await fireToolExec('spawn_teammate', { name: 'maid1', prompt: '干活' });
  } catch (e) {
    blocked = String(e?.message || e).includes('[工序闸·拦]');
  }
  assert.equal(blocked, true, '余票为 0 时 call-gate 必须拦下 spawn_teammate');

  const g3a = division.checkMaidModeGate({ curMode: 'team', want: 'team', hasStandbyArg: false, standby: undefined, sessionId: sid });
  assert.equal(g3a.ok, false, 'spawn 被拦后同回合禁止自助补票');
  assert.equal(g3a.code, 'spawn-blocked-same-turn');

  const g3b = division.checkMaidModeGate({ curMode: 'team', want: '', hasStandbyArg: true, standby: false, sessionId: sid });
  assert.equal(g3b.ok, false, 'spawn 被拦后同回合禁止自助解锁写盘');
  assert.equal(g3b.code, 'spawn-blocked-same-turn');

  // 只读与降级 solo 仍应放行
  const g3c = division.checkMaidModeGate({ curMode: 'team', want: '', hasStandbyArg: false, standby: undefined, sessionId: sid });
  assert.equal(g3c.ok, true, '只读查询不受锁影响');
  const g3d = division.checkMaidModeGate({ curMode: 'team', want: 'solo', hasStandbyArg: false, standby: undefined, sessionId: sid });
  assert.equal(g3d.ok, true, '降级 solo 不受锁影响');

  // 用例 4: 纯 tool_result 包装的 user 消息 -> 指纹不变,不得解除同回合锁
  const fpToolOnly = division.extractLastUserFp([
    { role: 'user', content: '就叫一格来干这活' },
    { role: 'assistant', content: '调用工具' },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'blocked' }] },
  ]);
  assert.equal(fpToolOnly, fp1, '纯 tool_result 应被跳过,指纹应保持不变');
  const adv4 = division.noteUserTurn(sid, fpToolOnly);
  assert.equal(adv4.advanced, false, '指纹未变不得推进轮次');
  const g4 = division.checkMaidModeGate({ curMode: 'team', want: 'team', hasStandbyArg: false, standby: undefined, sessionId: sid });
  assert.equal(g4.ok, false, '纯 tool_result 不得解冻同回合锁');

  // 用例 5: 大人发出新消息 -> 轮次推进自动解冻,解锁写盘与开团恢复正常
  const fp2 = division.extractLastUserFp([
    { role: 'user', content: '看下这两个模块' },
    { role: 'assistant', content: '已汇报' },
    { role: 'user', content: '同意开团,开工' },
  ]);
  assert.notEqual(fp2, fp1, '新用户消息应生成新指纹');
  const adv5 = division.noteUserTurn(sid, fp2, '同意开团,开工');
  assert.equal(adv5.advanced, true, '新用户消息应推进轮次');

  const g5a = division.checkMaidModeGate({ curMode: 'team', want: '', hasStandbyArg: true, standby: false, sessionId: sid });
  assert.equal(g5a.ok, true, '新用户消息后单独解锁写盘应放行');
  const g5b = division.checkMaidModeGate({ curMode: 'team', want: 'team', hasStandbyArg: false, standby: undefined, sessionId: sid });
  assert.equal(g5b.ok, true, '新用户消息后重发拉人票应放行');

  console.log('MODE GATE SELFTEST PASS', JSON.stringify({ cases: 5, soloStandbyBlocked: true, sameTurnSelfGrantBlocked: true, toolResultIgnored: true, unlockedAfterUserMsg: true }));
} finally {
  division.resetTurnAuth();
  try { rmSync(tempRoot, { recursive: true, force: true }); } catch { /* 可吞:清理临时目录失败不影响测试结果 */ }
}
