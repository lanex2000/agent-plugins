/**
 * 做什么:mode-gate-selftest.mjs —— P0 越权物理硬闸离线自检(零宿主依赖,临时 DATA_ROOT 不碰真实状态)
 * 入口:node scripts/mode-gate-selftest.mjs
 * 判据:末行打印 MODE GATE SELFTEST PASS;任意断言失败非零退出
 * 变更:2026-12-09(Gemini 4 Neon): 新建 P0 越权硬闸离线自检(直测 division + call-gate 真实联动与 index.js 源码接线断言)
 * 2026-12-12 补充否定词排除、两级授权防同回合 duo(standby=true)->standby=false 绕过、head 白名单、suspect 待命硬拦与 resolveSessionId 用例
 * ⚠ 踩过:离线环境无宿主 @deepseek-ai/dsh-tools,不得直接 import lib/index.js 触发 define-tool.js 宿主硬校验
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as division from '../lib/modules/division.js';
import * as deskassist from '../lib/modules/deskassist.js';
import { apply as applyPersona } from '../lib/persona/index.js';
import { ROLE_VOICE_CARDS, rosterLine } from '../lib/persona/naming.js';
import { ensureSectionsOnAssemble, __peekFoldFallback, releaseFoldFallback } from '../../_shared/fold-fallback.mjs';
import { isMaidSubagent, mountCallGate } from '../lib/core/call-gate.js';
import { resolveSessionId } from '../../_shared/core/session-id.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));
const tempRoot = mkdtempSync(join(tmpdir(), 'maid-p0-selftest-'));

try {
  // 静态接线断言:确认 lib/index.js 真实挂接了 llm/stream 观察者、resolveSessionId、checkMaidModeGate 并无单步解锁误导示例
  const indexSrc = readFileSync(join(__dir, '../lib/index.js'), 'utf8');
  assert.ok(indexSrc.includes("ctx.on('llm/stream'"), 'lib/index.js 必须挂载 llm/stream 轮次指纹观察者');
  assert.ok(indexSrc.includes('resolveSessionId('), 'lib/index.js 必须使用统一 resolveSessionId');
  assert.ok(indexSrc.includes('division.checkMaidModeGate('), 'lib/index.js 必须调用 division.checkMaidModeGate');
  assert.ok(!indexSrc.includes('standby: false, confirm: true'), 'maid_mode 工具描述不得残留单步解锁示例');

  // 统一会话 id 解析:优先 agent.session.id
  assert.equal(resolveSessionId({ agent: { session: { id: 's-agent' } }, session: { id: 's-sess' } }), 's-agent');
  assert.equal(resolveSessionId({}, { fallback: null }), null);
  assert.equal(isMaidSubagent({ role: 'head' }), false, 'head 角色应视为主格不误判为子格');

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
    procedure: { evaluateCommand: () => ({ level: 'ok', findings: [] }), clipCommand: (s) => String(s) },
    DATA_ROOT: tempRoot,
    ledgerRoot: () => tempRoot,
    spawnGate,
  });
  assert.equal(execHooks.length, 1, 'call-gate 应挂载 1 条 tools/execute 钩子');

  const fireToolExec = async (toolName, args, extra = {}) => {
    return execHooks[0]({ name: toolName, toolName, tool: { name: toolName }, arguments: args, agent: { session: { id: sid }, ...(extra.agent || {}) }, ...extra }, async () => ({ ok: true }));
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

  // 用例 1b: 大人原话里没有授权词 -> 任何特权 maid_mode(开团/补票/解锁)一律硬拒
  const sidNoGrant = sid + '-nogrant';
  division.resetTurnAuth(sidNoGrant);
  const fpNg = division.extractLastUserFp([{ role: 'user', content: '看下这两个模块' }]);
  division.noteUserTurn(sidNoGrant, fpNg, '看下这两个模块');
  const g1b = division.checkMaidModeGate({ curMode: 'team', want: 'team', hasStandbyArg: false, standby: undefined, sessionId: sidNoGrant });
  assert.equal(g1b.ok, false, '无授权词时禁止自助补票');
  assert.equal(g1b.code, 'no-user-grant');
  assert.ok(!g1b.note.includes('等他'), '提示词不得用「他」指代大人');
  const g1c = division.checkMaidModeGate({ curMode: 'team', want: '', hasStandbyArg: true, standby: false, sessionId: sidNoGrant });
  assert.equal(g1c.code, 'no-user-grant', '无授权词时禁止自助解锁写盘');
  division.noteUserTurn(sidNoGrant, 'fp-2:4:x', '叫呗');
  const g1d = division.checkMaidModeGate({ curMode: 'team', want: 'team', hasStandbyArg: false, standby: undefined, sessionId: sidNoGrant });
  assert.equal(g1d.ok, true, '大人说「叫呗」后放行 level 1 进团待命');

  // 用例 1c: 否定词与非唤人用法不得触发授权
  for (const neg of ['别叫女仆', '不要叫人', '不用叫', '别开团', '不要开团', '这个模块名叫 foo', '先别开工']) {
    assert.equal(division.getGrantLevel(neg), 0, '否定/非唤人短语不得授权: ' + neg);
    assert.equal(division.isSpawnGrantText(neg), false, 'isSpawnGrantText 应拒: ' + neg);
  }

  // 用例 1d: 同回合 level 1 进团(duo standby=true)后再调 maid_mode({ standby: false }) 必须被待命锁硬拒
  const sidBypass = sid + '-bypass';
  division.resetTurnAuth(sidBypass);
  division.noteUserTurn(sidBypass, 'fp-bypass:1', '叫一格先待命');
  assert.equal(division.getGrantLevel('叫一格先待命'), 1, '「叫一格先待命」应为 level 1');
  const gEnter = division.checkMaidModeGate({ curMode: 'solo', want: 'duo', hasStandbyArg: false, standby: undefined, sessionId: sidBypass });
  assert.equal(gEnter.ok, true, 'level 1 允许 solo->duo(standby=true)');
  const gBypass = division.checkMaidModeGate({ curMode: 'duo', want: '', hasStandbyArg: true, standby: false, sessionId: sidBypass });
  assert.equal(gBypass.ok, false, '同回合 level 1 不得再调 standby=false 绕过待命锁');
  assert.equal(gBypass.code, 'no-work-grant');

  // 用例 2: solo 正常切 team(不传 standby) -> 放行并强制落 standby=true；子格 suspect 脚本在待命态必须被硬拦
  const g2 = division.checkMaidModeGate({ curMode: 'solo', want: 'team', hasStandbyArg: false, standby: undefined, sessionId: sid });
  assert.equal(g2.ok, true, 'solo->team 待命进团应放行');
  const st2 = division.writeMode(tempRoot, 'team', 'test', 'model', [], true, sid);
  assert.equal(st2.standby, true);

  let suspectBlocked = false;
  try {
    await fireToolExec('ops_bash', { command: 'node scripts/foo.mjs' }, { agent: { session: { id: sid }, name: 'maid1', isSubagent: true } });
  } catch (e) {
    suspectBlocked = String(e?.message || e).includes('[待命只读锁]');
  }
  assert.equal(suspectBlocked, true, '待命态下子格 suspect 工具调用必须被硬拦');

  let subReadBlocked = false;
  try {
    await fireToolExec('ops_read_files', { path: 'README.md' }, { agent: { session: { id: sid }, name: 'maid1', isSubagent: true } });
  } catch (e) {
    subReadBlocked = String(e?.message || e).includes('[待命只读锁]');
  }
  assert.equal(subReadBlocked, true, '待命态下子格只读摸底工具也必须被硬拦');

  let leadDispatchBlocked = false;
  try {
    await fireToolExec('maid_session', { action: 'send', to: 'maid1', text: '解析数据表' }, { agent: { session: { id: sid }, name: 'lead' } });
  } catch (e) {
    leadDispatchBlocked = String(e?.message || e).includes('[待命只读锁]');
  }
  assert.equal(leadDispatchBlocked, true, '待命态下主格 maid_session(send) 派活必须被硬拦');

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

  // 用例 5: 大人发出新消息(level 2 开工令) -> 轮次推进自动解冻,解锁写盘与开团恢复正常
  const fp2 = division.extractLastUserFp([
    { role: 'user', content: '看下这两个模块' },
    { role: 'assistant', content: '已汇报' },
    { role: 'user', content: '同意开团,开工' },
  ]);
  assert.notEqual(fp2, fp1, '新用户消息应生成新指纹');
  const adv5 = division.noteUserTurn(sid, fp2, '同意开团,开工');
  assert.equal(adv5.advanced, true, '新用户消息应推进轮次');
  assert.equal(adv5.grantLevel, 2, '含「开工」应判定为 level 2');

  const g5a = division.checkMaidModeGate({ curMode: 'team', want: '', hasStandbyArg: true, standby: false, sessionId: sid });
  assert.equal(g5a.ok, true, '新用户消息后单独解锁写盘应放行');
  const g5b = division.checkMaidModeGate({ curMode: 'team', want: 'team', hasStandbyArg: false, standby: undefined, sessionId: sid });
  assert.equal(g5b.ok, true, '新用户消息后重发拉人票应放行');

  // 用例 6(v8): system-reminder 注入块含 Time sampled 不误拒真实用户开工放行
  const sidRem = sid + '-reminder';
  division.resetTurnAuth(sidRem);
  const remMsgs = [
    { role: 'user', content: '<system-reminder>Time sampled: 2026-12-17 09:00:00</system-reminder>\n开工' },
  ];
  const extRem = division.extractLastUser(remMsgs);
  assert.equal(extRem.text, '开工', 'extractLastUser 应剔除 system-reminder 注入块');
  division.noteUserTurn(sidRem, 'fp-rem-1', '<system-reminder>Time sampled: 2026-12-17 09:00:00</system-reminder>\n开工');
  assert.equal(division.getUserGrantLevel(sidRem), 2, 'noteUserTurn 应剔除 system-reminder 后正确识别 level 2 开工');
  const g6 = division.checkMaidModeGate({ curMode: 'team', want: '', hasStandbyArg: true, standby: false, sessionId: sidRem });
  assert.equal(g6.ok, true, '含 system-reminder 的真实开工消息应放行 maid_mode(standby:false)');
  assert.equal(division.getGrantLevel('<system-reminder>Time sampled: 开工 解锁</system-reminder>'), 0, '仅注入块内的授权词不得放行');
  const sidRemOnly = sid + '-remonly';
  division.resetTurnAuth(sidRemOnly);
  division.noteUserTurn(sidRemOnly, 'fp-rem-2', '<system-reminder>Time sampled: 2026-12-17</system-reminder>');
  const g6b = division.checkMaidModeGate({ curMode: 'team', want: '', hasStandbyArg: true, standby: false, sessionId: sidRemOnly });
  assert.equal(g6b.ok, false, '纯注入块无真实授权仍应硬拒');
  assert.ok(!g6b.note.includes('Time sampled'), '拒信原话提示不得捕获 system-reminder 里的 Time sampled');

  // 用例 7(v9): duo=2票、blocks>4、nameSetIndex持久化固化、renderSection硬断言
  assert.equal(division.DEFAULT_SLOTS.duo, 2, 'duo 默认票数应为 2');
  const j5 = division.judge({ blocks: 5, allWrite: true, serialSlower: true, sameFile: false });
  assert.equal(j5.mode, 'hold', 'blocks=5 必须被固定4工位拦下');
  const j4 = division.judge({ blocks: 4, allWrite: true, serialSlower: true, sameFile: false });
  assert.equal(j4.mode, 'team', 'blocks=4 应放行 team');
  const sidPin = sid + '-namepin';
  const pinned1 = division.writeMode(tempRoot, 'duo', 'v9', 'model', [], true, sidPin);
  assert.equal(Number.isInteger(pinned1.nameSetIndex) && pinned1.nameSetIndex >= 0, true, '切 duo 应固化 nameSetIndex');
  const pinned2 = division.ensureNameSetIndex(tempRoot, sidPin);
  assert.equal(pinned2.nameSetIndex, pinned1.nameSetIndex, '重复 ensureNameSetIndex 必须保持同一套');
  const secText = division.renderSection({ ...pinned1, sessionId: sidPin });
  assert.ok(secText.includes('硬规则H0'), 'renderSection 必须保留 硬规则H0');
  assert.ok(secText.includes('待命只读锁'), 'renderSection 必须保留 待命只读锁');
  assert.ok(secText.includes('approved'), 'renderSection 必须写明不代落 approved');
  assert.ok(secText.includes(rosterLine({ setIndex: pinned1.nameSetIndex })), 'renderSection 名册必须与固化 nameSetIndex 一致');
  assert.ok(ROLE_VOICE_CARDS.assistant.length <= 25, 'assistant 语态卡必须 <= 25 字');

  // 用例 8(v9): persona & fold-fallback 优先走 ctx.on('system-prompt/assemble', ..., 1000)
  let assemblePatched = false;
  const spMock = { async assemble() { return { sections: [] }; } };
  const origSpAssemble = spMock.assemble;
  const pListeners = [];
  const pCtx = {
    get(k) { return k === 'systemPrompt' ? spMock : null; },
    provide() {},
    emit() {},
    effect() {},
    on(ev, fn, order) { if (ev === 'system-prompt/assemble') pListeners.push({ fn, order }); return () => {}; },
  };
  applyPersona(pCtx);
  assert.equal(spMock.assemble, origSpAssemble, '有 ctx.on 时 persona 不得 monkey-patch systemPrompt.assemble');
  assert.equal(pListeners.length, 1, 'persona 应注册 1 个 system-prompt/assemble 事件监听器');
  assert.equal(pListeners[0].order, 1000, 'persona 事件监听器优先级应为 1000');
  const pOut = await pListeners[0].fn({ sections: [] }, { agent: { session: { id: sidPin } } }, async () => ({ sections: [] }));
  assert.ok(pOut.sections.some((s) => s.name === 'sister-persona' && s.text.includes('对话语气层')), 'persona 事件应注入 MAID_PERSONA/VOICE_LAYER');

  const fbCtx = {
    systemPrompt: spMock,
    effect() {},
    on(ev, fn, order) { if (ev === 'system-prompt/assemble') assemblePatched = order === 1000; return () => {}; },
  };
  const fbRes = ensureSectionsOnAssemble(fbCtx, { marker: 'v9-test', guardNames: ['g'], hint: { name: 'h', order: 9, text: 'hi' } });
  assert.equal(fbRes.hook, 'event', 'fold-fallback 应优先走 event');
  assert.equal(assemblePatched, true, 'fold-fallback 事件优先级应为 1000');
  assert.equal(__peekFoldFallback(fbCtx)?.hook, 'event');
  releaseFoldFallback(fbCtx, 'v9-test');

  // 用例 9(v9): deskassist owner 兼容、3 行口径校验、悬空子卡统计
  const sum = deskassist.summarize([
    { id: 't1', subject: '主任务', status: 'completed', owner: 'maid1' },
    { id: 't2', subject: '子任务', status: 'pending', ownerName: 'maid2' },
  ]);
  assert.equal(sum.rows[0].owner, 'maid1', 'deskassist 应优先读 t.owner');
  assert.equal(sum.rows[1].owner, 'maid2', 'deskassist 应兼容回退 t.ownerName');
  assert.equal(sum.danglingCount, 1, 'deskassist 应统计悬空未结任务数');
  assert.equal(deskassist.scopeHeaderCheck('范围上限: 仅改A\n明确不动区: B\n完工判据: PASS').ok, true, '完整 3 行口径应通过');
  assert.equal(deskassist.scopeHeaderCheck('随便写点啥').ok, false, '缺 3 行口径应判不通过');

  // 用例 10(v9): assistant 轻分层——硬拦源码写入,放行只读 git/node --check
  division.writeMode(tempRoot, 'duo', 'unlock', 'model', [], false, sid);
  let asstWriteBlocked = false;
  try {
    await fireToolExec('write', { file_path: 'src/app.js', content: 'x' }, { agent: { session: { id: sid }, name: 'assistant', isSubagent: true } });
  } catch (e) {
    asstWriteBlocked = String(e?.message || e).includes('女仆助理禁写源码');
  }
  assert.equal(asstWriteBlocked, true, 'assistant 写源码必须被硬拦');
  const asstGitRes = await fireToolExec('pwsh', { command: 'git status' }, { agent: { session: { id: sid }, name: 'assistant', isSubagent: true } });
  assert.equal(asstGitRes.ok, true, 'assistant 只读 git 应放行');

  console.log('MODE GATE SELFTEST PASS', JSON.stringify({ cases: 11, soloStandbyBlocked: true, sameTurnBypassBlocked: true, negExcluded: true, suspectStandbyBlocked: true, v9Regressions: true }));
} finally {
  division.resetTurnAuth();
  try { rmSync(tempRoot, { recursive: true, force: true }); } catch { /* 可吞:清理临时目录失败不影响测试结果 */ }
}
