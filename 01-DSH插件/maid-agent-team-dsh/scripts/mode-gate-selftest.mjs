/**
 * 做什么:mode-gate-selftest.mjs —— P0 越权物理硬闸离线自检(零宿主依赖,临时 DATA_ROOT 不碰真实状态)
 * 入口:node scripts/mode-gate-selftest.mjs
 * 判据:末行打印 MODE GATE SELFTEST PASS;任意断言失败非零退出
 * 变更:2026-12-09(Gemini 4 Neon): 新建 P0 越权硬闸离线自检(直测 division + call-gate 真实联动与 index.js 源码接线断言)
 * 2026-12-12 补充否定词排除、两级授权防同回合 duo(standby=true)->standby=false 绕过、head 白名单、suspect 待命硬拦与 resolveSessionId 用例
 * 2026-12-17(Gemini 4 Neon): v10 同步更新 { prepend: true } 桩契约并补 context.scope、花名同步、dsh_find 缺失防死锁、助理拦 approved/串联命令/apply_patch、ask turnSeq===0、write-scan 数组参数、deskassist 与 budget 分桶回归用例
 * ⚠ 踩过:离线环境无宿主 @deepseek-ai/dsh-tools,不得直接 import lib/index.js 触发 define-tool.js 宿主硬校验
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as division from '../lib/modules/division.js';
import * as deskassist from '../lib/modules/deskassist.js';
import { classifyWrite } from '../lib/modules/write-scan.js';
import { createObserver as createBudgetObserver } from '../lib/modules/budget.js';
import { ROLE_VOICE_CARDS, rosterLine, assignName } from '../lib/persona/naming.js';
import { ensureSectionsOnAssemble, __peekFoldFallback, releaseFoldFallback } from '../../_shared/fold-fallback.mjs';
import { isMaidSubagent, mountCallGate } from '../lib/core/call-gate.js';
import { restrictSearchTools, wireDesktopStrips } from '../lib/core/tool-strip.js';
import { resolveParentSessionId } from '../../_shared/core/session-id.mjs';
import { apply as applyPersona } from '../lib/persona/index.js';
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

  // 统一会话 id 解析:优先 agent.session.id 并兼容 context.scope 对象形态
  assert.equal(resolveSessionId({ agent: { session: { id: 's-agent' } }, session: { id: 's-sess' } }), 's-agent');
  assert.equal(resolveSessionId({ scope: { session: { id: 's-scope' } } }), 's-scope', '应兼容 scope.session.id');
  assert.equal(resolveSessionId({ scope: { sessionId: 's-scope-flat' } }), 's-scope-flat', '应兼容 scope.sessionId');
  assert.equal(resolveSessionId({}, { fallback: null }), null);
  assert.equal(isMaidSubagent({ role: 'head' }), false, 'head 角色应视为主格不误判为子格');
  assert.equal(isMaidSubagent({ scope: { name: 'maid1', isSubagent: true } }), true, 'exec.scope 对象形态应识别为子格');

  // 搭建真实 call-gate 桩(无宿主依赖)
  const execHooks = [];
  const auqReqHooks = [];
  const sessionEvtHooks = [];
  const warnLogs = [];
  const subagentsMock = {
    namesOf(agent) {
      if (agent && agent._rosterSelf) return { self: agent._rosterSelf };
      return null;
    },
  };
  const ctx = {
    get(k) { return k === 'subagents' ? subagentsMock : null; },
    on(ev, fn) {
      if (ev === 'tools/execute') execHooks.push(fn);
      if (ev === 'user-questions/request') auqReqHooks.push(fn);
      if (ev === 'session/event') sessionEvtHooks.push(fn);
      return () => {};
    },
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
    LOGGER: { info() {}, warn(m) { warnLogs.push(String(m)); }, error() {} },
    RECORDER: { note() {} },
    CALLS: { tool() {} },
    procedure: { evaluateCommand: () => ({ level: 'ok', findings: [] }), clipCommand: (s) => String(s) },
    DATA_ROOT: tempRoot,
    ledgerRoot: () => tempRoot,
    spawnGate,
  });
  assert.equal(execHooks.length, 1, 'call-gate 应挂载 1 条 tools/execute 钩子');

  const fireToolExec = async (toolName, args, extra = {}) => {
    const payload = { name: toolName, toolName, tool: { name: toolName }, arguments: args, ...extra };
    if (!('agent' in extra) && !('scope' in extra)) {
      payload.agent = { session: { id: sid } };
    }
    return execHooks[0](payload, async () => ({ ok: true }));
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

  // 用例 8(v10): persona & fold-fallback 走 ctx.on('system-prompt/assemble', ..., { prepend: true })，兼容 context.scope 与主/子格同套名号
  let fbOptOk = false;
  const spMock = { async assemble() { return { sections: [] }; } };
  const origSpAssemble = spMock.assemble;
  const pListeners = [];
  const pCtx = {
    get(k) {
      if (k === 'systemPrompt') return spMock;
      if (k === 'subagents') return subagentsMock;
      return null;
    },
    provide() {},
    emit() {},
    effect() {},
    on(ev, fn, opts) { if (ev === 'system-prompt/assemble') pListeners.push({ fn, opts }); return () => {}; },
  };
  applyPersona(pCtx, { dataRoot: tempRoot });
  applyPersona(pCtx, { dataRoot: tempRoot }); // 防重复注册
  assert.equal(spMock.assemble, origSpAssemble, '有 ctx.on 时 persona 不得 monkey-patch systemPrompt.assemble');
  assert.equal(pListeners.length, 1, 'persona 同 ctx 重复 apply 只应注册 1 个事件监听器');
  assert.deepEqual(pListeners[0].opts, { prepend: true }, 'persona 事件监听器选项应为 { prepend: true }');
  const pOut = await pListeners[0].fn({ sections: [] }, { scope: { session: { id: sidPin }, options: { model: 'deepseek-chat' } } }, async () => ({ sections: [] }));
  const leadPersona = pOut.sections.find((s) => s.name === 'sister-persona');
  assert.ok(leadPersona && leadPersona.text.includes('对话语气层'), 'persona 经 context.scope 应注入 MAID_PERSONA/VOICE_LAYER');
  assert.ok(leadPersona.text.includes('DeepSeek模型补丁'), 'persona 经 context.scope.options.model 应识别 DeepSeek');
  const subOut = await pListeners[0].fn(
    { sections: [] },
    { scope: { session: { id: sidPin + '-sub' }, parentSessionId: sidPin, _rosterSelf: 'maid1' } },
    async () => ({ sections: [] }),
  );
  const subPersona = subOut.sections.find((s) => s.name === 'sister-persona');
  const expectedMaid1 = rosterLine({ setIndex: pinned1.nameSetIndex }).split('｜').find((x) => x.startsWith('maid1='))?.slice('maid1='.length);
  assert.ok(subPersona && expectedMaid1 && subPersona.text.includes(expectedMaid1), '子格通过 context.scope + parentSessionId 应与主格取同一套名号');

  // naming.js 优先使用 sessionId 而非 WEZTERM_UNIX_SOCKET
  const prevSock = process.env.WEZTERM_UNIX_SOCKET;
  try {
    process.env.WEZTERM_UNIX_SOCKET = '/tmp/gui-sock-999999';
    const nA = assignName({ sessionId: 'v10-sid-a-' + Date.now() });
    const nB = assignName({ sessionId: 'v10-sid-b-' + Date.now() });
    assert.notEqual(nA.setIndex, nB.setIndex, '不同 sessionId 在同一 WEZTERM_UNIX_SOCKET 下应独立轮转而不撞套');
  } finally {
    if (prevSock === undefined) delete process.env.WEZTERM_UNIX_SOCKET;
    else process.env.WEZTERM_UNIX_SOCKET = prevSock;
  }

  // fold-fallback: { prepend: true }、无改动原样返回、注入时浅拷贝并按 order 排序
  let fbHandler = null;
  const fbCtx = {
    systemPrompt: spMock,
    effect() {},
    on(ev, fn, opts) { if (ev === 'system-prompt/assemble') { fbOptOk = opts?.prepend === true; fbHandler = fn; } return () => {}; },
  };
  const fbRes = ensureSectionsOnAssemble(fbCtx, { marker: 'v10-test', guardNames: ['g'], hint: { name: 'h', order: 2, text: 'hi' } });
  assert.equal(fbRes.hook, 'event', 'fold-fallback 应优先走 event');
  assert.equal(fbOptOk, true, 'fold-fallback 事件选项应为 { prepend: true }');
  assert.equal(__peekFoldFallback(fbCtx)?.hook, 'event');
  const origNoop = { sections: [{ name: 'g', order: 1, text: 'present' }] };
  const afterNoop = await fbHandler(origNoop, {}, async () => origNoop);
  assert.equal(afterNoop, origNoop, 'fold-fallback 无改动时必须原样返回原 assembly 引用');
  const origNeed = { sections: [{ name: 'late', order: 10, text: 'z' }] };
  const afterNeed = await fbHandler(origNeed, {}, async () => origNeed);
  assert.notEqual(afterNeed, origNeed, 'fold-fallback 注入时应返回浅拷贝对象');
  assert.equal(origNeed.sections.length, 1, 'fold-fallback 不得原地修改原 sections 数组');
  assert.deepEqual(afterNeed.sections.map((s) => s.name), ['h', 'late'], 'fold-fallback 注入后应按 order 排序');
  releaseFoldFallback(fbCtx, 'v10-test');

  // 用例 9(v10): deskassist owner.trim()、阻塞/悬空[#id]/在忙工位、shapeCheck 接线 scopeHeaderCheck
  const sum = deskassist.summarize([
    { id: 't1', subject: '主任务', status: 'completed', owner: ' maid1 ' },
    { id: 't2', subject: '子任务', status: 'in_progress', ownerName: ' maid2 ', blockedBy: ['t1'] },
  ]);
  assert.equal(sum.rows[0].owner, 'maid1', 'deskassist 应对 t.owner 做 trim');
  assert.equal(sum.rows[1].owner, 'maid2', 'deskassist 应对 t.ownerName 做 trim');
  assert.equal(sum.danglingCount, 1, 'deskassist 应统计悬空未结任务数');
  assert.ok(sum.text.includes('阻塞 1 条'), 'summarize 摘要应含 阻塞 B 条');
  assert.ok(sum.text.includes('悬空[#t2]'), 'summarize 摘要应含 悬空[#id]');
  assert.ok(sum.text.includes('在忙工位：maid2'), 'summarize 摘要应含在忙工位');
  assert.equal(deskassist.scopeHeaderCheck('范围上限: 仅改A\n明确不动区: B\n完工判据: PASS').ok, true, '完整 3 行口径应通过');
  assert.equal(deskassist.scopeHeaderCheck('随便写点啥').ok, false, '缺 3 行口径应判不通过');
  const badShape = deskassist.shapeCheck({
    subject: '改A',
    description: '在 feat 分支上修改模块 A 并跑完所有验收测试确保完全通过且无回归问题。',
    writeScopes: ['lib/a.js'],
  });
  assert.equal(badShape.ok, false, 'shapeCheck 接线 scopeHeaderCheck 后缺 3 行口径应判不通过');

  // 用例 10(v10): assistant 轻分层与闭环——scope/subagents 识别、硬拦源码/apply_patch/ops_batch/maid_git(commit)/approved/串联命令、放行 git -C/--no-pager/只读 git branch
  division.writeMode(tempRoot, 'duo', 'unlock', 'model', [], false, sid);
  const asstScopeExec = { scope: { session: { id: sid }, _rosterSelf: 'assistant', isSubagent: true } };
  const expectBlock = async (tool, args, execExtra, needle, msg) => {
    let hit = false;
    try {
      await fireToolExec(tool, args, execExtra);
    } catch (e) {
      hit = String(e?.message || e).includes(needle);
    }
    assert.equal(hit, true, msg);
  };
  await expectBlock('write', { file_path: 'src/app.js', content: 'x' }, { agent: { session: { id: sid }, name: 'assistant', isSubagent: true } }, '女仆助理禁写源码', 'assistant 写 .js 必须被硬拦');
  await expectBlock('write', { file_path: 'cfg/app.json', content: '{}' }, asstScopeExec, '女仆助理禁写源码', 'assistant 经 scope+subagents 写 .json 必须被硬拦');
  await expectBlock('apply_patch', { patch: '*** Begin Patch' }, asstScopeExec, '女仆助理禁写源码', 'assistant 调 apply_patch 必须被硬拦');
  await expectBlock('ops_batch', { ops: [] }, asstScopeExec, '女仆助理禁写源码', 'assistant 调 ops_batch 必须被硬拦');
  await expectBlock('maid_git', { action: 'commit', message: 'x' }, asstScopeExec, '女仆助理禁写源码', 'assistant 调 maid_git(commit) 必须被硬拦');
  await expectBlock('maid_review', { action: 'verdict', task_id: 't1', verdict: 'approved' }, asstScopeExec, '禁止代落最终 approved', 'assistant 调 maid_review(approved) 必须被硬拦');
  await expectBlock('maid_flow', { action: 'review', task: 'task-1', verdict: 'approve' }, asstScopeExec, '禁止代落最终 approved', 'assistant 调 maid_flow(approve) 必须被硬拦');
  await expectBlock('pwsh', { command: 'git status && echo hi' }, asstScopeExec, '禁执行多命令串联', 'assistant 串联命令 && 必须被硬拦');
  await expectBlock('pwsh', { command: 'git log $(whoami)' }, asstScopeExec, '禁执行多命令串联', 'assistant 命令替换 $() 必须被硬拦');
  const asstGitRes = await fireToolExec('pwsh', { command: 'git -C repo --no-pager status' }, asstScopeExec);
  assert.equal(asstGitRes.ok, true, 'assistant 只读 git -C --no-pager 应放行');
  const asstBranchRo = await fireToolExec('pwsh', { command: 'git branch --show-current' }, asstScopeExec);
  assert.equal(asstBranchRo.ok, true, 'assistant 只读 git branch --show-current 应放行');
  const beforeWarnCount = warnLogs.length;
  await fireToolExec('pwsh', { command: 'git branch new-feature' }, { scope: { session: { id: sid + '-br' }, slug: 'assistant', isSubagent: true } });
  assert.ok(warnLogs.length > beforeWarnCount, 'assistant 非只读 git branch new-feature 不在白名单应触发告警');

  // 用例 11(v10): P0-5 tool-strip.js 防 dsh_find 缺失死锁
  let restrictCalled = 0;
  const noFindCtx = {
    get(k) {
      if (k !== 'tools') return null;
      return { definitions: () => [{ name: 'glob' }, { name: 'grep' }], restrict: () => { restrictCalled += 1; return () => {}; } };
    },
  };
  const rNoFind = restrictSearchTools(noFindCtx, { warn() {} });
  assert.equal(rNoFind.ok, false, '缺少 dsh_find 时不得摘除宿主 glob/grep');
  assert.equal(restrictCalled, 0, '缺少 dsh_find 时不得调用 tools.restrict');
  const withFindCtx = {
    get(k) {
      if (k !== 'tools') return null;
      return { definitions: () => [{ name: 'dsh_find' }, { name: 'glob' }, { name: 'grep' }], restrict: () => { restrictCalled += 1; return () => {}; } };
    },
  };
  const rWithFind = restrictSearchTools(withFindCtx, { warn() {} });
  assert.equal(rWithFind.ok, true, '存在 dsh_find 时应正常摘除宿主 glob/grep');
  assert.equal(restrictCalled, 1);

  // 用例 12(v10): ask.js turnSeq === 0 落盘 0 而非 Number.MAX_SAFE_INTEGER（隔离临时 DATA_ROOT）
  const askUrl = pathToFileURL(join(__dir, '../lib/modules/ask.js')).href;
  const askScript = `
    import assert from 'node:assert/strict';
    import * as ask from ${JSON.stringify(askUrl)};
    const st = ask.openAsk([{ id: 'q1', kind: 'approval', title: '确认?' }], { sessionId: 's0', turnSeq: 0 });
    assert.equal(st.openedTurnSeq, 0, 'turnSeq===0 应落盘 0 而非 MAX_SAFE_INTEGER');
    let sameBlocked = false;
    try { ask.answerAsk(st.id, { q1: 'Y' }, undefined, { sessionId: 's0', turnSeq: 0 }); } catch { sameBlocked = true; }
    assert.equal(sameBlocked, true, '同轮 turnSeq=0 仍应拒答');
    const ans = ask.answerAsk(st.id, { q1: 'Y' }, undefined, { sessionId: 's0', turnSeq: 1 });
    assert.equal(ans.answers.q1.verdict, 'approve', '下一轮 turnSeq=1 应正常答复不死卡');
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', askScript], {
    env: { ...process.env, MAID_TEAM_LOG_DIR: tempRoot },
    stdio: 'pipe',
  });

  // 用例 13(v10): write-scan.js 数组参数拼接与 fs 写规则 + budget.js 按 sessionId 分桶
  assert.equal(classifyWrite('run_code', { code: "execFile('rm', ['-rf', 'tmp.txt'])" }).verdict, 'write', 'execFile 数组 rm 应判 write');
  assert.equal(classifyWrite('run_code', { code: "spawn('git', ['commit', '-m', 'ok'])" }).verdict, 'write', 'spawn 数组 git commit 应判 write');
  assert.equal(classifyWrite('run_code', { code: 'fs.writeSync(fd, buf)' }).verdict, 'write', 'writeSync 应判 write');
  assert.equal(classifyWrite('run_code', { code: 'fs.symlinkSync(a, b)' }).verdict, 'write', 'symlinkSync 应判 write');
  assert.equal(classifyWrite('run_code', { code: 'fs.rm("a.txt", cb)' }).verdict, 'write', '回调版 fs.rm 应判 write');

  const budgetRows = [];
  const obs = createBudgetObserver((r) => budgetRows.push(r), () => 'dsh');
  const runStream = async (sKey, promptTokens) => {
    const it = obs({ agent: { session: { id: sKey } } }, () => (async function* () {
      yield { type: 'usage', usage: { promptTokens, completionTokens: 10 } };
    })());
    for await (const _c of it) { /* consume */ }
  };
  await runStream('b-s1', 100);
  await runStream('b-s2', 500);
  await runStream('b-s1', 160);
  assert.deepEqual(budgetRows.map((r) => r.delta), [0, 0, 60], 'budget delta 应按 sessionId 独立分桶不串扰');

  // 用例 14(holistic-review, Gemini 4 Neon): AsyncLocalStorage 并发 system-prompt/assemble 不互相吞人设 + 同上下文重入仍防重入
  {
    const handlers = [];
    const pCtx = {
      provide() {},
      get(k) { return k === 'systemPrompt' ? { assemble: async () => ({ sections: [] }) } : null; },
      on(ev, fn) { if (ev === 'system-prompt/assemble') handlers.push(fn); return () => {}; },
      effect() {},
    };
    applyPersona(pCtx, { dataRoot: tempRoot });
    assert.equal(handlers.length, 1);
    const assembleFn = handlers[0];
    const [resA, resB] = await Promise.all([
      assembleFn({ sections: [] }, { session: { id: 'conc-main' } }, async () => {
        await new Promise((r) => setTimeout(r, 25));
        return { sections: [] };
      }),
      assembleFn({ sections: [] }, { session: { id: 'conc-sub' }, parentSessionId: 'conc-main', agent: { slug: 'maid1' } }, async () => {
        await new Promise((r) => setTimeout(r, 10));
        return { sections: [] };
      }),
    ]);
    assert.ok(resA.sections.some((s) => s.name === 'sister-persona'), '并发主格装配应保留 sister-persona');
    assert.ok(resB.sections.some((s) => s.name === 'sister-persona'), '并发子格装配不应被主格吞掉 sister-persona');

    let reentrantInnerHasPersona = null;
    await assembleFn({ sections: [] }, { session: { id: 'reent-1' } }, async () => {
      const inner = await assembleFn({ sections: [] }, { session: { id: 'reent-1' } }, async () => ({ sections: [] }));
      reentrantInnerHasPersona = inner.sections.some((s) => s.name === 'sister-persona');
      return { sections: [] };
    });
    assert.equal(reentrantInnerHasPersona, false, '同一异步上下文内的重入 system-prompt/assemble 应仍被防重入跳过');
  }

  // 用例 15(holistic-review, Gemini 4 Neon): resolveParentSessionId 全形态覆盖 + isMaidSubagent 识别 subagents.namesOf
  {
    assert.equal(resolveParentSessionId({ parentSessionId: 'p1' }), 'p1');
    assert.equal(resolveParentSessionId({ session: { parentId: 'p2' } }), 'p2');
    assert.equal(resolveParentSessionId({ scope: { parentSessionId: 'p3' } }), 'p3');
    assert.equal(resolveParentSessionId({ scope: { session: { parentId: 'p4' } } }), 'p4');
    assert.equal(resolveParentSessionId({ agent: { parentId: 'p5' } }), 'p5');
    assert.equal(resolveParentSessionId({ agent: { session: { parentSessionId: 'p6' } } }), 'p6');

    const agentObj = { opaque: true };
    const subCtx = { get(k) { return k === 'subagents' ? { namesOf: (a) => (a === agentObj ? { self: 'maid2' } : { self: 'lead' }) } : null; } };
    assert.equal(isMaidSubagent({ scope: agentObj }, subCtx), true, 'subagents.namesOf 返回 maid2 应识别为子格');
    assert.equal(isMaidSubagent({ scope: { opaque: false } }, subCtx), false, 'subagents.namesOf 返回 lead 不应误判为子格');
  }

  // 用例 16(holistic-review, Gemini 4 Neon): ask.js turnSeq 为 null / '' / undefined 时 fail-closed 落盘 Number.MAX_SAFE_INTEGER
  {
    const askFailClosedScript = `
      import assert from 'node:assert/strict';
      import * as ask from ${JSON.stringify(askUrl)};
      for (const badSeq of [null, '', undefined]) {
        const meta = badSeq === undefined ? { sessionId: 's-fc' } : { sessionId: 's-fc', turnSeq: badSeq };
        const st = ask.openAsk([{ id: 'q1', kind: 'approval', title: '确认?' }], meta);
        assert.equal(st.openedTurnSeq, Number.MAX_SAFE_INTEGER, 'bad turnSeq=' + String(badSeq) + ' must fail-closed');
      }
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', askFailClosedScript], {
      env: { ...process.env, MAID_TEAM_LOG_DIR: tempRoot },
      stdio: 'pipe',
    });
  }

  // 用例 17(holistic-review, Gemini 4 Neon): wireDesktopStrips 仅在 searchRestricted 为 true 时才摘 assembly.tools 搜索工具
  {
    let stripHandlerNoFind = null;
    wireDesktopStrips({
      on(ev, fn) { if (ev === 'system-prompt/assemble') stripHandlerNoFind = fn; return () => {}; },
      get(k) { return k === 'tools' ? { definitions: () => [{ name: 'glob' }, { name: 'grep' }], restrict: () => () => {} } : null; },
    }, { logger: { info() {}, warn() {} } });
    const keptAsm = await stripHandlerNoFind({ tools: [{ name: 'glob' }, { name: 'read' }] }, {}, async () => ({ tools: [{ name: 'glob' }, { name: 'read' }] }));
    assert.equal(keptAsm.tools.some((t) => t.name === 'glob'), true, '缺少 dsh_find 时 wireDesktopStrips 不应摘除 assembly.tools 中的 glob');

    let stripHandlerWithFind = null;
    wireDesktopStrips({
      on(ev, fn) { if (ev === 'system-prompt/assemble') stripHandlerWithFind = fn; return () => {}; },
      get(k) { return k === 'tools' ? { definitions: () => [{ name: 'dsh_find' }, { name: 'glob' }], restrict: () => () => {} } : null; },
    }, { logger: { info() {}, warn() {} } });
    const strippedAsm = await stripHandlerWithFind({ tools: [{ name: 'glob' }, { name: 'read' }] }, {}, async () => ({ tools: [{ name: 'glob' }, { name: 'read' }] }));
    assert.equal(strippedAsm.tools.some((t) => t.name === 'glob'), false, '存在 dsh_find 且 restrict 成功后应摘除 assembly.tools 中的 glob');
  }

  // 用例 18(session-4e7adaea): ask_user_question 解锁/开工选项(不含「同意」)授 L2，否定短语与保持待命严禁误授
  {
    const runAuq = async (sId, qArgs, ansPayload) => {
      division.resetTurnAuth(sId);
      division.noteUserTurn(sId, 'fp-auq-' + sId, '你们4个分工下，按照不同的线去读正文，看有什么问题');
      const payload = {
        name: 'ask_user_question',
        toolName: 'ask_user_question',
        tool: { name: 'ask_user_question' },
        arguments: qArgs,
        agent: { session: { id: sId } },
      };
      await execHooks[0](payload, async () => ansPayload);
      return division.getUserGrantLevel(sId);
    };
    const unlockQ = {
      questions: [{
        id: 'maid_team_unlock',
        header: '解除待命锁',
        question: '确认现在解除待命锁并开工读稿?',
        options: [
          { label: '解锁并开工读稿 (Recommended)' },
          { label: '先别解锁' },
        ],
      }],
    };
    assert.equal(await runAuq('auq-unlock-ok', unlockQ, { answers: [{ id: 'maid_team_unlock', selected: ['解锁并开工读稿'] }] }), 2, '点选「解锁并开工读稿」应授 level 2');
    const gUnlock = division.checkMaidModeGate({ curMode: 'duo', want: '', hasStandbyArg: true, standby: false, sessionId: 'auq-unlock-ok' });
    assert.equal(gUnlock.ok, true, '点选「解锁并开工读稿」后应放行 maid_mode({ standby: false })');
    assert.equal(await runAuq('auq-unlock-no', unlockQ, { answers: [{ id: 'maid_team_unlock', selected: ['先别解锁'] }] }), 0, '点选「先别解锁」不得授予任何授权');
    assert.equal(await runAuq('auq-unlock-hold', unlockQ, { answers: [{ id: 'maid_team_unlock', selected: ['保持待命'] }] }), 0, '点选「保持待命」不得授 level 2');
    assert.equal(await runAuq('auq-unlock-custom-ok', unlockQ, { answers: [{ id: 'maid_team_unlock', custom: '好，解锁开工吧' }] }), 2, '自定义文本「好，解锁开工吧」应授 level 2');
    assert.equal(await runAuq('auq-unlock-custom-no', unlockQ, { answers: [{ id: 'maid_team_unlock', custom: '先不解锁，继续待命' }] }), 0, '自定义文本「先不解锁，继续待命」不得授予授权');
    const toolfaceSrc = readFileSync(join(__dir, '../lib/core/toolface.js'), 'utf8');
    assert.ok(toolfaceSrc.includes('AUQ_WORK_L2_RE') && toolfaceSrc.includes('noteStructuredGrant(sid, grantLv)'), 'toolface.js maid_ask 审批应动态区分 level 1/2');
  }

  // 用例 19(session-4e7adaea): formatModeWho 动态编队口径与 renderSection 压缩后防倒带指引
  {
    assert.equal(division.formatModeWho({ mode: 'solo', usedSlugs: [] }), '只有长一格');
    assert.equal(division.formatModeWho({ mode: 'duo', usedSlugs: [] }), division.MODES.duo.who);
    const duoExpanded = { mode: 'duo', standby: false, usedSlugs: ['assistant', 'maid1', 'maid2'], nameSetIndex: 0 };
    assert.equal(division.formatModeWho(duoExpanded), '女仆长1+女仆助理1+女仆2（共4格；在岗:assistant,maid1,maid2）', 'duo 加补 1 位女仆后应如实反映 4 格在岗');
    const duoSec = division.renderSection(duoExpanded);
    assert.ok(duoSec.includes('女仆长1+女仆助理1+女仆2（共4格；在岗:assistant,maid1,maid2）'), 'renderSection 应注入真实编队口径');
    assert.ok(duoSec.includes('[压缩后防倒带]') && duoSec.includes('team_task_list') && duoSec.includes('进度树'), '团队态 renderSection 应注入压缩后防倒带对账指引');
    const indexSrcNow = readFileSync(join(__dir, '../lib/index.js'), 'utf8');
    assert.ok(indexSrcNow.includes('division.formatModeWho(preCur)') && indexSrcNow.includes('division.formatModeWho(st)'), 'maid_mode 状态输出应使用 formatModeWho');
  }

  // 用例 20(session-4e7adaea): 待命态 spawn_teammate 静态 description 不得写入过期 standby=true 禁令，同时仍剥离任务词
  {
    const sidDesc = sid + '-standby-desc';
    division.writeMode(tempRoot, 'duo', 'desc-test', 'model', [], true, sidDesc);
    division.grantSpawnTickets(tempRoot, 2, 'desc-test', sid);
    const execDesc = {
      name: 'spawn_teammate',
      toolName: 'spawn_teammate',
      tool: { name: 'spawn_teammate' },
      arguments: { name: 'maid1', description: '偷塞任务:马上改代码', prompt: '请立即修改 src/app.js' },
      agent: { session: { id: sidDesc } },
    };
    await execHooks[0](execDesc, async () => ({ ok: true }));
    assert.ok(!execDesc.arguments.description.includes('standby=true'), '静态 description 不得写死过期 standby=true');
    assert.ok(!execDesc.arguments.description.includes('严禁调用任何工具'), '静态 description 不得写死过期禁工具文案');
    assert.ok(!execDesc.arguments.description.includes('偷塞任务'), '待命态 description 仍必须剥离任务词');
    assert.ok(execDesc.arguments.description.includes('maid_mode'), '静态 description 应指向实时 maid_mode 状态');
    assert.ok(execDesc.arguments.prompt.includes('[待命只读锁]'), 'prompt 仍应强制覆写待命报到指令');
  }

  // 用例 21(2026-12-23): 授权直通持久化、放手推进正则与否定排除、冒泡/协作边界/宿主限制注入、撞闸过闸提示及 send_message sentTo 兜底
  {
    const sidAuto = sid + '-autoproceed';
    assert.equal(division.getGrantLevel('好，放手推进吧，不用中途问我'), 2, '明确「放手推进」应授 level 2');
    assert.equal(division.getGrantLevel('大人说全权处理直接推进到底'), 2, '明确「全权处理/直接推进到底」应授 level 2');
    assert.equal(division.getGrantLevel('先别放手推进，等我确认'), 0, '否定「先别放手推进」不得误授');
    assert.equal(division.getGrantLevel('不要全权处理，先待命'), 0, '否定「不要全权处理」不得误授');

    const stInit = division.writeMode(tempRoot, 'duo', 'init-auto', 'model', [], true, sidAuto);
    assert.equal(stInit.autoProceed, false, '待命态 autoProceed 应为 false');
    const stUnlocked = division.setStandby(tempRoot, false, sidAuto);
    assert.equal(stUnlocked.autoProceed, true, '解锁开工后 autoProceed 应持久化为 true');
    const stReadBack = division.readMode(tempRoot, sidAuto);
    assert.equal(stReadBack.autoProceed, true, '跨读取/压缩后应稳稳继承 autoProceed=true');
    const secAuto = division.renderSection(stReadBack);
    assert.ok(secAuto.includes('autoProceed=true') && secAuto.includes('[授权直通与冒泡纪律]'), 'renderSection 应显式注入继承的授权直通');
    assert.ok(secAuto.includes('卡顿偏久') && secAuto.includes('自动压缩对账') && secAuto.includes('审阅意见明显分歧'), '应包含三种破例冒泡条件');
    assert.ok(secAuto.includes('错别字/标点/明显语病') && secAuto.includes('退回执笔女仆重改'), 'H0 应明确小修与大段退回边界');
    assert.ok(secAuto.includes('锁旧节+派新节') && secAuto.includes('同轮并发派审+合并记账') && secAuto.includes('list_agents'), '应包含减负与并发派审防轮询提示');
    assert.ok(secAuto.includes('[宿主底层限制]') && secAuto.includes('乐观锁') && secAuto.includes('空壳'), '应包含宿主底层限制避坑提示');

    const stRelock = division.setStandby(tempRoot, true, sidAuto);
    assert.equal(stRelock.autoProceed, false, '切回待命锁时 autoProceed 应归零');
    const stSolo = division.writeMode(tempRoot, 'solo', 'back-solo', 'model', [], undefined, sidAuto);
    assert.equal(stSolo.autoProceed, false, '切回 solo 时 autoProceed 应归零');

    division.resetTurnAuth('gate-hint-sid');
    const gHint1 = division.checkMaidModeGate({ curMode: 'solo', want: 'duo', hasStandbyArg: false, standby: undefined, sessionId: 'gate-hint-sid' });
    assert.equal(gHint1.ok, false);
    assert.ok(gHint1.note.includes('｜过闸方法：'), 'no-user-grant 撞闸提示应含可直接照用的过闸方法');
    const gHint2 = division.checkMaidModeGate({ curMode: 'solo', want: 'duo', hasStandbyArg: true, standby: false, sessionId: 'gate-hint-sid' });
    assert.equal(gHint2.ok, false);
    assert.ok(gHint2.note.includes('｜过闸方法：') && gHint2.note.includes('standby: true'), 'solo-to-team-standby-false 应给出先 standby:true 的调用示例');

    // send_message 宿主回显 sentTo: [undefined] 安全兜底
    const execSendFrozen = Object.freeze({ ok: true, sentTo: [undefined] });
    const sendResFixed = await execHooks[0]({
      name: 'send_message',
      toolName: 'send_message',
      tool: { name: 'send_message' },
      arguments: { to: 'maid1', message: '请开始第一节' },
      agent: { session: { id: sidAuto } },
    }, async () => execSendFrozen);
    assert.deepEqual(sendResFixed.sentTo, ['maid1'], 'send_message 返回 sentTo:[undefined] 时应浅拷贝补齐入参目标');
    assert.equal(execSendFrozen.sentTo[0], undefined, '不得原地篡改宿主冻结对象');
    const sendResValid = await execHooks[0]({
      name: 'send_message',
      toolName: 'send_message',
      tool: { name: 'send_message' },
      arguments: { to: 'maid1', message: '请继续' },
      agent: { session: { id: sidAuto } },
    }, async () => ({ ok: true, sentTo: ['maid2'] }));
    assert.deepEqual(sendResValid.sentTo, ['maid2'], '合法 sentTo 不得被覆盖');
  }

  // 用例 22(2026-12-23 v7.1): classifyAuthMode 三处 P0、user-questions/request waterfall 授权、session/event 晚回与 write-scan/本地 commit 规则
  {
    assert.equal(auqReqHooks.length, 1, '应挂载 user-questions/request waterfall 钩子');
    assert.equal(sessionEvtHooks.length, 1, '应挂载 session/event 监听');

    // ① view-only（「同意，但别改文件」）绝不授 L1
    const sidV1 = sid + '-v71-viewonly';
    division.resetTurnAuth(sidV1);
    await auqReqHooks[0]({
      id: 'req-viewonly-1',
      agent: { session: { id: sidV1 } },
      questions: [{ id: 'maid_team_confirm', header: '开团确认', question: '是否开团?' }],
    }, async () => ({ answers: { maid_team_confirm: '同意，但别改文件' } }));
    assert.equal(division.getUserGrantLevel(sidV1), 0, 'view-only 回答不得误授 L1');

    // ② 「放手推进，不用再问」不被裸 AUQ_NO_RE 误杀,应授 L2
    const sidV2 = sid + '-v71-auto';
    division.resetTurnAuth(sidV2);
    await auqReqHooks[0]({
      id: 'req-auto-1',
      agent: { session: { id: sidV2 } },
      questions: [{ id: 'maid_team_confirm', header: '开团确认', question: '是否开团?' }],
    }, async () => ({ answers: { maid_team_confirm: '放手推进，不用再问' } }));
    assert.equal(division.getUserGrantLevel(sidV2), 2, '放手推进且不用再问应经 waterfall 授 L2');

    // ③ 纯疑问句「同意吗？」不得误授 L1
    const sidV3 = sid + '-v71-question';
    division.resetTurnAuth(sidV3);
    await auqReqHooks[0]({
      id: 'req-question-1',
      agent: { session: { id: sidV3 } },
      questions: [{ id: 'maid_team_confirm', header: '开团确认', question: '是否开团?' }],
    }, async () => ({ answers: { maid_team_confirm: '同意吗？' } }));
    assert.equal(division.getUserGrantLevel(sidV3), 0, '纯疑问句「同意吗？」不得误授 L1');

    // ④ session/event user-question-reply 晚回可授权
    const sidV4 = sid + '-v71-late';
    division.resetTurnAuth(sidV4);
    sessionEvtHooks[0]({
      source: { kind: 'user-question-reply', requestId: 'req-late-1' },
      sessionId: sidV4,
      questions: [{ id: 'maid_team_confirm', header: '开团确认', question: '是否开团?' }],
      answers: { maid_team_confirm: '同意' },
    });
    assert.equal(division.getUserGrantLevel(sidV4), 1, 'session/event 晚回同意应授 L1');

    // ⑤ write-scan: 只读 git fetch 放行, sqlite3/gh api PUT/curl -d/perl -i/find -delete/branch -D/tools['bash'] 判写
    assert.equal(classifyWrite('bash', { command: 'git fetch origin main' }).verdict, 'read', '只读 git fetch 应判 read');
    assert.equal(classifyWrite('bash', { command: 'git fetch --force origin main' }).verdict, 'write', 'git fetch --force 应判 write');
    assert.equal(classifyWrite('bash', { command: 'gh api -X PUT /repos/a/b' }).verdict, 'write', 'gh api PUT 应判 write');
    assert.equal(classifyWrite('bash', { command: 'gh pr create --title x' }).verdict, 'write', 'gh pr create 应判 write');
    assert.equal(classifyWrite('bash', { command: 'curl -X POST https://example.com -d "{}"' }).verdict, 'write', 'curl POST 应判 write');
    assert.equal(classifyWrite('bash', { command: 'perl -i -pe "s/a/b/" f.txt' }).verdict, 'write', 'perl -i 应判 write');
    assert.equal(classifyWrite('bash', { command: 'find . -name "*.tmp" -delete' }).verdict, 'write', 'find -delete 应判 write');
    assert.equal(classifyWrite('bash', { command: 'git branch -D old' }).verdict, 'write', 'git branch -D 应判 write');
    assert.equal(classifyWrite('bash', { command: 'git update-ref HEAD abc' }).verdict, 'write', 'git update-ref 应判 write');
    assert.equal(classifyWrite('pwsh', { command: 'Set-Item Env:FOO bar' }).verdict, 'write', 'Set-Item 应判 write');
    assert.equal(classifyWrite('pwsh', { command: 'Invoke-RestMethod -Uri https://x -Method Put -Body "{}"' }).verdict, 'write', 'Invoke-RestMethod Put 应判 write');
    assert.equal(classifyWrite('run_code', { code: "import sqlite3; sqlite3.connect('a.db')" }).verdict, 'write', 'sqlite3.connect 非只读应判 write');
    assert.equal(classifyWrite('run_code', { code: "import os; os.system('ls')" }).verdict, 'write', 'os.system 应判 write');
    assert.equal(classifyWrite('run_code', { code: "import subprocess; subprocess.run(['ls'])" }).verdict, 'write', 'subprocess.run 应判 write');
    assert.equal(classifyWrite('run_code', { code: "p.unlink()" }).verdict, 'write', '.unlink() 应判 write');
    assert.equal(classifyWrite('run_code', { code: "tools['bash']({ command: 'ls' })" }).verdict, 'read', "tools['bash'] 只读命令应判 read");
    assert.equal(classifyWrite('run_code', { code: "tools['pwsh']({ command: 'Get-Date' })" }).verdict, 'read', "tools['pwsh'] 只读命令应判 read");
    assert.equal(classifyWrite('run_code', { code: "tools.pwsh({ command: 'Get-Date' })" }).verdict, 'read', 'tools.pwsh 只读命令应判 read');
    assert.equal(classifyWrite('run_code', { code: "tools.bash({ command: 'git status' })" }).verdict, 'read', 'tools.bash 只读命令应判 read');
    assert.equal(classifyWrite('run_code', { code: "tools['bash']({ command: 'rm -rf tmp' })" }).verdict, 'write', "tools['bash'] 写盘命令应判 write");
    assert.equal(classifyWrite('run_code', { code: "tools.pwsh({ command: 'rm -rf tmp' })" }).verdict, 'write', 'tools.pwsh 写盘命令应判 write');
    assert.equal(classifyWrite('run_code', { code: "tools['terminal_send']({ text: 'ls' })" }).verdict, 'write', "tools['terminal_send'] 应判 write");

    // ⑥ 无 reqId 的 content 回退键: 3000ms 短窗内去重, 短窗外同文案可再授
    const sidV5 = sid + '-v71-dedupe-win';
    const origDateNow = Date.now;
    let fakeNow = origDateNow();
    Date.now = () => fakeNow;
    try {
      division.resetTurnAuth(sidV5);
      await auqReqHooks[0]({
        agent: { session: { id: sidV5 } },
        questions: [{ id: 'maid_team_confirm', header: '开团确认', question: '是否开团?' }],
      }, async () => ({ answers: { maid_team_confirm: '同意' } }));
      assert.equal(division.getUserGrantLevel(sidV5), 1, '首次无 reqId 审批卡应授 L1');

      division.resetTurnAuth(sidV5);
      fakeNow += 500;
      await auqReqHooks[0]({
        agent: { session: { id: sidV5 } },
        questions: [{ id: 'maid_team_confirm', header: '开团确认', question: '是否开团?' }],
      }, async () => ({ answers: { maid_team_confirm: '同意' } }));
      assert.equal(division.getUserGrantLevel(sidV5), 0, '500ms 短窗内无 reqId 同文案应被去重');

      division.resetTurnAuth(sidV5);
      fakeNow += 3100;
      await auqReqHooks[0]({
        agent: { session: { id: sidV5 } },
        questions: [{ id: 'maid_team_confirm', header: '开团确认', question: '是否开团?' }],
      }, async () => ({ answers: { maid_team_confirm: '同意' } }));
      assert.equal(division.getUserGrantLevel(sidV5), 1, '超过 3000ms 短窗后无 reqId 同文案应可再授 L1');
    } finally {
      Date.now = origDateNow;
    }

    // ⑦ 越权硬闸文案含不靠切 solo 躲闸提示
    division.resetTurnAuth('gate-v71-solo-hint');
    const gV71 = division.checkMaidModeGate({ curMode: 'solo', want: 'duo', hasStandbyArg: false, standby: undefined, sessionId: 'gate-v71-solo-hint' });
    assert.ok(gV71.note.includes('待命锁期间不得靠切 solo 躲闸，散班须经大人同意'), '越权硬闸应提示待命锁期不得靠切 solo 躲闸');
  }

  // 用例 24(2026-12-24 方案 B): F3 写盘闸已退役，非待命主格命令写盘放行;待命态与助理写源码仍硬拦
  {
    const sidF3 = sid + '-f3-retired';
    division.resetTurnAuth(sidF3);
    // ① 非待命主格(solo)执行带写盘特征的 bash 命令应放行(不再被 F3 拦)
    let leadPassed = false;
    const leadRes = await execHooks[0]({
      name: 'bash',
      toolName: 'bash',
      tool: { name: 'bash' },
      arguments: { command: 'echo ok > f3-retired.tmp' },
      agent: { session: { id: sidF3 }, role: 'lead' },
    }, async () => {
      leadPassed = true;
      return { ok: true };
    });
    assert.equal(leadPassed, true, 'F3 退役后非待命态主格命令写盘必须放行');
    assert.equal(leadRes?.ok, true, 'F3 退役后放行返回值应原样透传');

    // ② 待命态(standby=true)主格命令写盘仍必须被待命只读锁硬拦
    division.writeMode(tempRoot, 'duo', 'f3-test', 'model', [], true, sidF3);
    let standbyLeadBlocked = false;
    try {
      await execHooks[0]({
        name: 'bash',
        toolName: 'bash',
        tool: { name: 'bash' },
        arguments: { command: 'echo ok > f3-retired.tmp' },
        agent: { session: { id: sidF3 }, role: 'lead' },
      }, async () => ({ ok: true }));
    } catch (e) {
      standbyLeadBlocked = String(e?.message || e).includes('[待命只读锁]');
    }
    assert.equal(standbyLeadBlocked, true, '待命态 standby=true 时主格命令写盘仍必须被硬拦');

    // ③ 解锁后(standby=false)，主格命令写盘放行，但女仆助理写源码仍必须被硬拦
    division.writeMode(tempRoot, 'duo', 'f3-test', 'model', [], false, sidF3);
    let unlockedLeadPassed = false;
    await execHooks[0]({
      name: 'bash',
      toolName: 'bash',
      tool: { name: 'bash' },
      arguments: { command: 'echo ok > f3-retired.tmp' },
      agent: { session: { id: sidF3 }, role: 'lead' },
    }, async () => {
      unlockedLeadPassed = true;
      return { ok: true };
    });
    assert.equal(unlockedLeadPassed, true, '非待命态 duo(standby=false) 主格命令写盘必须放行');

    let assistantSrcBlocked = false;
    try {
      await execHooks[0]({
        name: 'bash',
        toolName: 'bash',
        tool: { name: 'bash' },
        arguments: { command: 'echo x > src/app.js' },
        agent: { session: { id: sidF3 + '-asst' }, parentSessionId: sidF3, role: 'assistant', name: 'assistant' },
      }, async () => ({ ok: true }));
    } catch (e) {
      assistantSrcBlocked = String(e?.message || e).includes('女仆助理禁写源码');
    }
    assert.equal(assistantSrcBlocked, true, 'F3 退役后女仆助理写源码仍必须被硬拦');
  }

  console.log('MODE GATE SELFTEST PASS', JSON.stringify({ cases: 24, soloStandbyBlocked: true, sameTurnBypassBlocked: true, negExcluded: true, suspectStandbyBlocked: true, v10Regressions: true, holisticRegressions: true, session4e7adaeaRegressions: true, autoProceedAndHostFallback: true, v71Regressions: true, f3Retired: true }));
} finally {
  division.resetTurnAuth();
  try { rmSync(tempRoot, { recursive: true, force: true }); } catch { /* 可吞:清理临时目录失败不影响测试结果 */ }
}
