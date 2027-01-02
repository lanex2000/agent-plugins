/**
 * 做什么:maid-agent-team-dsh —— 桌面端入口(DSH单会话:女仆长一格，拉人走智能体团队)
 * 入口:COMPONENTS、COMPONENT_NAMES、AUXILIARY_MODULES、TOOLS_DIR、GATE_DIR、name、inject、apply
 * 判据:node --check；桩ctx载入无抛且工具面逐名不变；check-surface/check-section-owners/mode-gate-selftest全绿
 * 变更:2026-11-03 桌面优先重构，前置自检由 core/readiness.js 派生；2026-12-02~09 接入一次性拉人票、<=6 硬上限、usedSlugs 持久化、standby 待命锁与 P0 越权硬闸(llm/stream 记用户消息指纹)
 * 2026-12-12(Gemini 4 Neon): 改用统一 resolveSessionId/extractLastUser；合并 maid_change_scope→maid_review(verdict|scope) 与 maid_split→maid_team；offTurnAuth 跳过子格流、同 userTurnSeq 仅领票一次；_flow.apply 加 try/catch；diff-tree 加 -m --first-parent -z；ctx.effect 挂齐清理
 * 2026-12-17(Gemini 4 Neon): v10 子格命中 parentSt 时 modeSid=parentSid 统一传给 ensureNameSetIndex/renderSection；usedSlugsBySid 与 ticketGrantedTurn 限容并在 ctx.effect 清理
 * 2026-12-20(Gemini 4 Neon): P2-2.1 接入防早退钩子(默认关闭，antiEarlyExit:true 时挂 agent/turn-stopping)
 * 2026-12-25(Gemini 4 Neon): offTurnAuth 命中短句急停指令(emergencyStop)时自动回锁 standby=true 物理冻结派单与子格写盘
 * 2027-01-02(女仆3 箫·鸦黑): fork/seeded会话查无division记录时从继承前缀继承旧条目并留痕(session/created+assemble兜底)
 * 2027-01-02(女仆1 霓·群青): 挂载 modules/auto-teams.js（agent/created，新会话默认 team+待命锁并开宿主 agentTeams，config.autoTeams===false 可关）
 * 2027-01-02(女仆1 霓·群青): 注册只读聚合工具 session_event_stats modules/stats.js（按会话聚合 turns/steps/tokens四列/reasoning/text/toolCalls/toolErrors/gateBlocks/sameArgRepeats，gateBlocks 无宿主记录 null）
 * ⚠ 踩过:v0.3.0→0.3.1 不写ctx属性(曾致装配中止)；日志不许先于事实说「已注册」；llm/stream 曾漏取 options?.agent?.session?.id
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SOLO_HEAD } from './core/text-blocks.js';
import { makeLogger, makeCallLogger } from './core/log.js';
import { touchedPath, isMaidSubagent } from './core/call-gate.js';
import { defineTool } from './core/define-tool.js';
import { checkReadiness } from './core/readiness.js';
import { resolveSessionId, resolveParentSessionId } from '../../_shared/core/session-id.mjs';
import { detectAgentSlug } from './core/agent-slug.js';

import * as audit from './modules/audit.js';
import * as procedure from './procedure/procedure.js';
import * as anchors from './modules/anchors.js';
import * as gitx from './modules/gitx.js';
import * as division from './modules/division.js';
import * as autoTeams from './modules/auto-teams.js';
import * as stats from './modules/stats.js';
import * as maidEffort from './modules/maid-effort.js';
import * as host from './modules/host.js';
import * as review from './modules/review.js';
import { registerToolFace } from './core/toolface.js';
import { registerSessionBridge } from './modules/session-bridge.js';
import { wireSession } from './core/session-wire.js';
import { PLUGIN_ROOT, DATA_ROOT, TOOLS_DIR, GATE_DIR } from './core/paths.js';
import * as _flow from './flow/index.js';
import * as repeatGuard from './persona/repeat-guard.js';
// === 组件注册表 ===
export { TOOLS_DIR, GATE_DIR };

export const COMPONENTS = [audit, procedure];
export const COMPONENT_NAMES = COMPONENTS.map((m) => m.NAME);
export const AUXILIARY_MODULES = ['anchors', 'budget'];

let LEDGER_ROOT = null;

export const name = 'maid-agent-team-dsh';
export const inject = ['systemPrompt', 'tools', 'subagents', 'agentDefaultModel'];

const REGISTRY = { components: null, log: null, calls: null, recorder: null };

let PKG_VERSION = '0.0.0';
try { PKG_VERSION = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8')).version ?? '0.0.0'; } catch { /* 可吞：读不到就用占位 */ }

function getSvc(ctx, key) {
  try { return typeof ctx.get === 'function' ? ctx.get(key) : ctx[key]; } catch { return null; }
}

/** 任务板owner集合:宿主不递roster时的名册兜底 */
async function approvedOwners(ctx) {
  const tt = getSvc(ctx, 'teamTasks');
  const board = tt && typeof tt.list === 'function' ? tt.list : null;
  if (!board) return [];
  const rows = await board();
  const set = new Set();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (r && typeof r.owner === 'string' && r.owner.trim()) set.add(r.owner.trim());
  }
  return [...set];
}

// === 插件挂载主入口 ===
export async function apply(ctx, config = {}) {
  const ready = await checkReadiness();
  if (!ready.ok) {
    const detail = ready.issues.map((i) => {
      if (i.kind === 'rule') return '规则段' + i.name + '缺' + i.path;
      return String(i.rel ?? i.path ?? '?') + ' ' + String(i.why ?? '缺件');
    });
    throw new Error('[maid-agent-team-dsh] 前置依赖不全，整包不挂（技能/纪律/路由/工具均未注册）：' + detail.join('；') + '；修法见README「前置依赖」');
  }

  const LOGGER = makeLogger(DATA_ROOT, name);
  const CALLS = makeCallLogger(DATA_ROOT, name);
  REGISTRY.log = LOGGER; REGISTRY.calls = CALLS;
  LOGGER.info('调用日志就绪：' + CALLS.file);

  let budget;
  let _kernel;
  let _persona;
  try {
    [budget, _kernel, _persona] = await Promise.all([
      import('./modules/budget.js'),
      import('./core/kernel.js'),
      import('./persona/index.js'),
    ]);
  } catch (e) {
    const msg = '[maid-agent-team-dsh] _shared动态载入失败，整包不挂：' + String(e?.message ?? e) + '；修法见README「前置依赖」';
    LOGGER.error(msg);
    throw new Error(msg);
  }
  await _persona.apply(ctx, config?.persona ?? {});
  LEDGER_ROOT = config?.ledgerDir ?? null;

  const RECORDER = audit.makeRecorder(DATA_ROOT, () => { const p = touchedPath(); return p ? gitx.anchorOf(p) : null; });
  REGISTRY.recorder = RECORDER;
  LOGGER.info('载入：components=[' + COMPONENT_NAMES.join(', ') + ']（' + COMPONENT_NAMES.length + ' 件）｜辅助=[' + AUXILIARY_MODULES.join(', ') + ']（' + AUXILIARY_MODULES.length + ' 件）｜宿主=' + host.describe());
  RECORDER.load({ log: LOGGER.file });

  const components = { audit, procedure, log: LOGGER, recorder: RECORDER };
  REGISTRY.components = components;
  try { if (typeof ctx.provide === 'function') ctx.provide('maidComponents', components); } catch { /* 可吞：可选能力，不做依赖 */ }
  LOGGER.info('组件装配完成：注册表就绪（不写ctx属性）');

  const BUDGET = budget.mount(ctx, config?.budget || {});
  LOGGER.info('水位测量：' + (BUDGET.enabled ? '已挂（只记usage）' : '未挂（' + BUDGET.reason + '）'));

  const ts = await import('./core/tool-strip.js');
  const emitPromptChange = () => { try { ctx.emit?.('system-prompt/change'); } catch { /* 可吞:通知刷新失败不影响落盘 */ } };
  const countMembers = () => {
    try {
      const r = getSvc(ctx, 'roster');
      const live = r && typeof r.list === 'function' ? r.list() : null;
      if (Array.isArray(live) && live.length > 0) return live.length;
    } catch { /* 可吞:动态读roster失败回退文件 */ }
    return division.readMemberCount(DATA_ROOT);
  };
  // team省略slots时按现役在册(含女仆长)补足空缺席位；不能只数usedSlugs，也不依赖DEFAULT_SLOTS.team
  const defaultTeamSlots = () => {
    const occupied = countMembers();
    if (occupied == null || !Number.isFinite(Number(occupied))) return 5;
    return Math.min(5, Math.max(0, division.MAX_MEMBERS - Number(occupied)));
  };
  const MAX_SESSION_CACHE = 128;
  const trimSessionMap = (m) => {
    while (m.size > MAX_SESSION_CACHE) {
      const oldest = m.keys().next().value;
      if (oldest === undefined) break;
      m.delete(oldest);
    }
  };
  const usedSlugsBySid = new Map();
  const getSessionSlugs = (sessionId = null) => {
    const key = sessionId != null && String(sessionId).trim() ? String(sessionId).trim() : 'global';
    if (!usedSlugsBySid.has(key)) {
      try {
        const st = division.readMode(DATA_ROOT, key);
        usedSlugsBySid.set(key, Array.isArray(st.usedSlugs) ? [...st.usedSlugs] : []);
      } catch {
        usedSlugsBySid.set(key, []);
      }
      trimSessionMap(usedSlugsBySid);
    }
    return usedSlugsBySid.get(key);
  };
  const forkInheritNoted = new Set();
  const noteForkInherit = (sid, text) => {
    if (forkInheritNoted.has(sid)) return;
    forkInheritNoted.add(sid);
    trimSessionMap(forkInheritNoted);
    LOGGER.warn(text);
  };
  const resolveSessionObject = (context, sid) => {
    const agent = context?.agent ?? (context?.scope && typeof context.scope === 'object' ? context.scope : null);
    for (const cand of [agent?.session, context?.session, context?.scope?.session]) {
      if (cand && typeof cand === 'object' && String(cand.id || '') === String(sid)) return cand;
    }
    try {
      const sessions = getSvc(ctx, 'sessions');
      return sessions && typeof sessions.get === 'function' ? (sessions.get(sid) || null) : null;
    } catch { return null; /* 可吞:宿主不提供sessions服务时按取不到会话对象,由session/created路径兜底 */ }
  };
  const inheritForkModeIfNeeded = (sid, session) => {
    if (!sid || !session || typeof session !== 'object') return;
    try {
      const r = division.inheritForkMode(DATA_ROOT, sid, session);
      if (r.status === 'inherited') {
        LOGGER.info('fork继承分工状态: sid=' + sid + ' <- ' + (r.sourceSessionId || '-') + ' mode=' + String(r.state?.mode || '?') + ' standby=' + (r.state?.standby === true));
      } else if (r.status === 'no-source' || r.status === 'source-missing') {
        noteForkInherit(sid, 'fork会话无完整继承信息,回落按当前sid读: sid=' + sid + ' status=' + r.status + ' source=' + (r.sourceSessionId || '-'));
      } else if (r.status === 'corrupt') {
        noteForkInherit(sid, 'fork继承分工状态跳过: division.json损坏或不可读 sid=' + sid);
      }
    } catch (e) {
      noteForkInherit(sid, 'fork继承分工状态失败,回落按当前sid读: sid=' + sid + ' err=' + String((e && e.message) || e));
    }
  };
  const spawnGate = {
    get usedSlugs() { return getSessionSlugs('global'); },
    getSlugs(sessionId = null) { return getSessionSlugs(sessionId); },
    resetSlugs(sessionId = null) {
      const list = getSessionSlugs(sessionId);
      list.length = 0;
      try { division.writeUsedSlugs(DATA_ROOT, [], sessionId); } catch { /* 可吞:清空已占slug落盘失败不影响运行 */ }
    },
    reserve(toolName, sessionId = null) {
      if (!ts.spawnGateEnabled()) return { ok: true, consumed: false };
      const curMembers = countMembers();
      if (curMembers != null && Number(curMembers) >= division.MAX_MEMBERS) {
        return {
          ok: false,
          consumed: false,
          why: '已达硬上限(' + Number(curMembers) + '/' + division.MAX_MEMBERS + '人,含女仆长),即使MAID_NEW_SLOT=1或MAID_GATE_REUSE=0也不得超员新起',
        };
      }
      if (!ts.reuseGateEnabled() || ts.newSlotRequested()) return { ok: true, consumed: false };
      const sid = sessionId ? String(sessionId) : null;
      const res = division.consumeSpawnTicket(DATA_ROOT, sid);
      if (!res.consumed) {
        return { ok: false, consumed: false, why: '一次性拉人票已耗尽(剩余0张),严禁反复新起女仆｜过闸方法：优先用send_message复用现有格；确需补格请先请大人明示补足席数，须待大人新消息后按尚缺席数调maid_mode领票(同一用户轮次仅领票一次，耗尽即停手汇报，不可循环重试；或置MAID_NEW_SLOT=1)' };
      }
      LOGGER.info('拉人票扣减:tool=' + toolName + ' sid=' + (sid || '-') + ' remaining=' + res.remaining + '/' + res.granted);
      return { ok: true, consumed: true, remaining: res.remaining };
    },
    commit(_toolName = '', sessionId = null) {
      try {
        const next = division.writeUsedSlugs(DATA_ROOT, getSessionSlugs(sessionId), sessionId, { merge: true });
        if (next && Array.isArray(next.usedSlugs)) {
          const list = getSessionSlugs(sessionId);
          list.splice(0, list.length, ...next.usedSlugs);
        }
      } catch { /* 可吞:回写已占slug失败不影响刷新 */ }
      emitPromptChange();
    },
    refund(toolName, sessionId = null) {
      const sid = sessionId ? String(sessionId) : null;
      const next = division.refundSpawnTicket(DATA_ROOT, sid);
      LOGGER.info('拉人票退还(spawn失败):tool=' + toolName + ' sid=' + (sid || '-') + ' remaining=' + next.remaining);
    },
  };

  wireSession(ctx, config, { LOGGER, RECORDER, CALLS, audit, procedure, DATA_ROOT,
    ledgerRoot: () => LEDGER_ROOT, spawnGate });

  const ticketGrantedTurn = new Map();
  const seenTurnSids = new Set();
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      const sids = new Set([...usedSlugsBySid.keys(), ...ticketGrantedTurn.keys(), ...seenTurnSids]);
      usedSlugsBySid.clear();
      ticketGrantedTurn.clear();
      seenTurnSids.clear();
      for (const sid of sids) {
        division.resetTurnAuth(sid);
      }
    });
  }

  let divisionMode = 'solo';
  let divisionState = null;
  try {
    divisionState = division.readMode(DATA_ROOT);
    divisionMode = divisionState.mode;
  } catch (e) { LOGGER.warn('分工模式读取失败，按solo：' + String((e && e.message) || e)); }
  try {
    if (typeof ctx.systemPrompt?.section === 'function') {
      if (divisionMode === 'solo') {
        ctx.systemPrompt.section({ name: 'maid-agent-team:solo', order: 1, text: SOLO_HEAD });
      } else {
        const st = divisionState ?? { mode: 'solo' };
        ctx.systemPrompt.section({ name: 'maid-division', order: 2, text: division.renderSection(st) + '\n· ' + host.describe() });
      }
    }
  } catch (e) { LOGGER.warn('常驻段注入失败:' + String((e && e.message) || e)); }
  if (typeof ctx.on === 'function') {
    // === 提示词与轮次观察 ===
    const offMode = ctx.on('system-prompt/assemble', async (assembly, context, next) => {
      const out = typeof next === 'function' ? await next() : assembly;
      if (!out || !Array.isArray(out.sections)) return out;
      try {
        const sid = resolveSessionId(context, { fallback: 'global' });
        // 复用 _shared/core/session-id.mjs 的 resolveParentSessionId
        const parentSid = resolveParentSessionId(context);
        const sessObj = resolveSessionObject(context, sid);
        if (sessObj) inheritForkModeIfNeeded(sid, sessObj);
        let st = division.readMode(DATA_ROOT, sid);
        let modeSid = sid;
        if (st.mode === 'solo' && isMaidSubagent(context, ctx) && parentSid) {
          const parentSt = division.readMode(DATA_ROOT, parentSid);
          if (parentSt && parentSt.mode !== 'solo') {
            st = parentSt;
            modeSid = parentSid;
          }
        }
        const drop = st.mode === 'solo' ? 'maid-division' : 'maid-agent-team:solo';
        const wantName = st.mode === 'solo' ? 'maid-agent-team:solo' : 'maid-division';
        const wantOrder = st.mode === 'solo' ? 1 : 2;
        if (st.mode !== 'solo' && st.nameSetIndex == null) {
          st = division.ensureNameSetIndex(DATA_ROOT, modeSid);
        }
        const wantText = st.mode === 'solo' ? SOLO_HEAD : (division.renderSection({ ...st, sessionId: modeSid }) + '\n· ' + host.describe());
        const curSec = out.sections.find((s) => s?.name === wantName);
        const staleSec = out.sections.some((s) => s?.name === drop);
        if (curSec && !staleSec && curSec.text === wantText && (curSec.order ?? 0) === wantOrder) return out;
        for (let i = out.sections.length - 1; i >= 0; i -= 1) {
          if (out.sections[i]?.name === drop || out.sections[i]?.name === wantName) out.sections.splice(i, 1);
        }
        out.sections.push({ name: wantName, order: wantOrder, text: wantText });
        out.sections.sort((a, b) => (a?.order ?? 0) - (b?.order ?? 0));
      } catch { /* 可吞:动态模式刷新失败沿用已有段 */ }
      return out;
    });
    if (typeof ctx.effect === 'function' && typeof offMode === 'function') ctx.effect(() => offMode);
    try {
      const offCreated = ctx.on('session/created', (session) => {
        try {
          const sid = String(session?.id || '').trim();
          if (sid) inheritForkModeIfNeeded(sid, session);
        } catch (e) {
          LOGGER.warn('session/created继承分工状态失败: ' + String((e && e.message) || e));
        }
      });
      if (typeof ctx.effect === 'function' && typeof offCreated === 'function') ctx.effect(() => offCreated);
    } catch (e) {
      LOGGER.warn('session/created监听跳过(宿主不支持或旧版ctx): ' + String((e && e.message) || e));
    }
    // 2027-01-02(女仆1 霓·群青): 新会话默认开团队协作并落 team+待命锁;config.autoTeams===false 整段不挂
    if (config?.autoTeams !== false) {
      try {
        const offAutoTeams = autoTeams.mountAutoTeams(ctx, { DATA_ROOT, LOGGER, emitPromptChange });
        if (typeof ctx.effect === 'function' && typeof offAutoTeams === 'function') ctx.effect(() => offAutoTeams);
        if (offAutoTeams) LOGGER.info('新会话默认协作已挂载：agent/created（team+待命锁，autoTeams 可关）');
      } catch (e) {
        LOGGER.warn('新会话默认协作挂载失败：' + String((e && e.message) || e));
      }
    }
    // 只读透传观察主格 llm/stream 末条真实 user 消息指纹与原文(跳过子格流),供 P0 两级授权硬闸使用
    const offTurnAuth = ctx.on('llm/stream', (options, next) => {
      try {
        if (!isMaidSubagent(options, ctx)) {
          const msgs = options && Array.isArray(options.messages) ? options.messages : null;
          if (msgs && msgs.length > 0) {
            const sid = resolveSessionId(options, { fallback: 'global' });
            const { fp, text: utext } = division.extractLastUser(msgs);
            if (fp) {
              if (!seenTurnSids.has(sid)) {
                seenTurnSids.add(sid);
                while (seenTurnSids.size > MAX_SESSION_CACHE) {
                  const oldest = seenTurnSids.values().next().value;
                  if (oldest === undefined) break;
                  seenTurnSids.delete(oldest);
                }
              }
              const turnRes = division.noteUserTurn(sid, fp, utext);
              if (turnRes.advanced && turnRes.emergencyStop) {
                const curSt = division.readMode(DATA_ROOT, sid);
                if (curSt.mode !== 'solo' && curSt.standby !== true) {
                  division.setStandby(DATA_ROOT, true, sid);
                  emitPromptChange();
                  LOGGER.warn('emergency-stop auto-standby sid=' + sid + ' text=' + String(utext || '').replace(/\s+/g, ' ').slice(0, 32));
                  try { RECORDER.note('待命只读锁｜auto-lock｜emergency-stop｜mode=' + curSt.mode); } catch { /* 可吞:打点失败不影响急停回锁 */ }
                }
              }
            }
          }
        }
      } catch { /* 可吞:用户轮次指纹记录失败不拦流 */ }
      return typeof next === 'function' ? next() : undefined;
    });
    if (typeof ctx.effect === 'function' && typeof offTurnAuth === 'function') ctx.effect(() => offTurnAuth);
    // 文风避重注入:只改末条真实 user 消息尾部(同 maid-lore 路线),同轮缓存冻结保前缀缓存;不动 system/历史
    try {
      const _rgCfg = config?.repeatGuard === false
        ? { enabled: false }
        : (config?.repeatGuard && typeof config.repeatGuard === 'object' ? config.repeatGuard : {});
      const rg = repeatGuard.mountRepeatGuard(ctx, Object.assign({}, _rgCfg, { logger: LOGGER }));
      LOGGER.info('文风避重注入：' + (rg.enabled ? '已挂(llm/stream,末条user尾部)' : '未挂(' + (rg.reason || 'disabled') + ')'));
    } catch (e) {
      LOGGER.warn('文风避重注入挂载失败:' + String((e && e.message) || e));
    }
  }

  let rosterWritten = '未写';
  try {
    const roster = getSvc(ctx, 'roster');
    const names = roster && typeof roster.list === 'function' ? roster.list() : null;
    const count = Array.isArray(names) ? names.length : division.readMemberCount(DATA_ROOT);
    if (Array.isArray(names) && names.length > 0) {
      division.writeMembers(DATA_ROOT, names);
      rosterWritten = '已写 ' + names.length + ' 人';
    } else {
      const owners = await approvedOwners(ctx);
      if (owners.length > 0) {
        division.writeMembers(DATA_ROOT, owners);
        rosterWritten = '宿主无roster，按任务板owner补写 ' + owners.length + ' 人';
      } else {
        rosterWritten = '读不到roster也无在办owner，保留上次已知 ' + (count == null ? '未知' : count + ' 人');
      }
    }
  } catch (e) {
    rosterWritten = '名册读写失败：' + String((e && e.message) || e);
    LOGGER.warn(rosterWritten);
  }
  LOGGER.info('名册：' + rosterWritten);

  try {
    if (typeof ts.wireDesktopStrips === 'function') {
      const gw = ts.wireDesktopStrips(ctx, {
        logger: LOGGER,
        record: (text) => { try { RECORDER.note(text); } catch { /* 可吞：打点失败不影响装配 */ } },
        spawnTickets: (context) => division.readSpawnTickets(DATA_ROOT, resolveSessionId(context, { fallback: null })).remaining,
        countMembers,
      });
      LOGGER.info('装配闸 ' + (gw.wired ? '已挂(禁子代理+拉人票+人数闸)' : '未挂(' + gw.why + ')'));
    } else {
      LOGGER.warn('装配闸未挂（tool-strip无wireDesktopStrips）');
    }
  } catch (e) {
    LOGGER.warn('装配闸挂载失败：' + String((e && e.message) || e));
  }

  let soloSkills = 0;
  try { await _kernel.apply(ctx, config?.kernel ?? {}); soloSkills = _kernel.enumerateSkills().reduce((n, g) => n + g.names.length, 0); } catch (e) { LOGGER.warn('技能注册失败：' + String((e && e.message) || e)); }

  try {
    if (typeof ctx.tools?.register === 'function') {
      // === 模式工具注册 ===
      const offModeTool = ctx.tools.register(defineTool({
        name: 'maid_mode',
        description: '桌面端分工模式:读或切solo(单格,默认,0票)/duo(长1+助理1+女仆1,默认2票一次起assistant+maid1)/team(长1+助理1+女仆4,固定4工位maid1~4,全体<=6,省略slots时按现役在册(含女仆长)补足6人空缺席位,最多5票;名册未知按5票);切入duo/team默认开启待命双端锁(standby=true:物理禁主格派活与非只读写盘/git提交、禁子格一切读写与执行工具,仅做纸面分工),首次进团强制standby=true(硬拒同次传standby=false),大人下开工令后再单独调maid_mode({ standby: false }) 解锁(不消耗额外拉人票也不清空已占名册);不传mode与standby时只读;返回ok/mode/standby/updatedAt/reason/spawnTickets/note；大人说『叫人/开团』时直接按流程:先ask_user_question(id以maid_team开头)出单卡等大人选档→按所选调maid_mode→spawn_teammate×N;本说明即参数口径,不要为此读插件源码或闸源码;撞闸按fixHint走或停手汇报',
        parameters: {
          mode: { type: 'string', description: 'solo / duo / team;不传且不传standby=只读;切换后动态刷新生效' },
          standby: { type: 'boolean', description: '待命双端锁开关:切入duo/team默认true(禁主格派活与写盘/git提交、禁子格一切工具);大人下开工令后传false解锁(不消耗拉人票也不清空usedSlugs),solo恒为false' },
          reason: { type: 'string', description: '切换理由(可选,记账用)' },
          confirm: { type: 'boolean', description: '开团确认位:已获大人点名或提问同意后切到duo/team时传true(仅作调用确认,不可替大人拍板)' },
          slots: { type: 'integer', description: '一次性拉人票张数(0~5):显式传入优先(含0);省略时duo默认2票、team按现役在册占位(含女仆长)补足6人上限,最多5票,名册未知按5票发放;solo恒清零,仅复用现有格传0(同一用户轮次内仅领票一次)' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean', required: true },
              mode: { type: 'string', required: true },
              standby: { type: 'boolean', required: true },
              updatedAt: { type: 'string', required: true },
              reason: { type: 'string', required: true },
              spawnTickets: { type: 'number', required: true },
              note: { type: 'string', required: true },
            },
          },
          render: (_args, value) => [{ type: 'text', text: 'maid_mode｜现行 ' + value.mode + '｜待命锁 ' + (value.standby ? '开(只读)' : '关(可写)') + '｜拉人票 ' + value.spawnTickets + '｜' + value.note }],
        },
        execute(args, context) {
          const a = args && typeof args === 'object' ? args : {};
          const want = String(a.mode || '').trim().toLowerCase();
          const hasStandbyArg = typeof a.standby === 'boolean';
          const sid = resolveSessionId(context, { fallback: 'global' });
          const preCur = division.readMode(DATA_ROOT, sid);
          if (want && !division.MODE_NAMES.includes(want)) {
            const tk = division.readSpawnTickets(DATA_ROOT, sid);
            return Promise.resolve({
              ok: false,
              mode: preCur.mode,
              standby: preCur.standby,
              updatedAt: preCur.updatedAt || '',
              reason: '',
              spawnTickets: tk.remaining,
              note: '参数错误：未知模式 ' + want + '（仅支持 ' + division.MODE_NAMES.join('/') + '）',
            });
          }
          const gateCheck = division.checkMaidModeGate({
            curMode: preCur.mode,
            want,
            hasStandbyArg,
            standby: a.standby,
            sessionId: sid,
          });
          if (!gateCheck.ok) {
            const tk = division.readSpawnTickets(DATA_ROOT, sid);
            LOGGER.warn('maid_mode blocked ' + gateCheck.code + ' sid=' + sid + ' want=' + (want || '-') + ' standby=' + String(a.standby));
            return Promise.resolve({
              ok: false,
              mode: preCur.mode,
              standby: preCur.standby,
              updatedAt: preCur.updatedAt || '',
              reason: '',
              spawnTickets: tk.remaining,
              note: gateCheck.note,
            });
          }
          if (!want && !hasStandbyArg) {
            const tk = division.readSpawnTickets(DATA_ROOT, sid);
            if (a.slots != null || a.confirm === true) {
              return Promise.resolve({
                ok: false,
                mode: preCur.mode,
                standby: preCur.standby,
                updatedAt: preCur.updatedAt || '',
                reason: '',
                spawnTickets: tk.remaining,
                note: '领票或授权须同时给mode(如duo或team),不可仅传slots/confirm｜过闸方法：查状态请无参调maid_mode({})；领票请调maid_mode({ mode: "duo", confirm: true, slots: 2 })',
              });
            }
            return Promise.resolve({
              ok: true,
              mode: preCur.mode,
              standby: preCur.standby,
              updatedAt: preCur.updatedAt || '',
              reason: preCur.reason || '',
              spawnTickets: tk.remaining,
              note: division.MODES[preCur.mode].label + '：' + division.formatModeWho(preCur) + '（待命锁=' + (preCur.standby ? '开' : '关') + '，授权直通=' + (preCur.autoProceed ? '开' : '关') + '，剩余拉人票 ' + tk.remaining + ' 张）',
            });
          }
          if (want && want !== 'solo' && a.confirm !== true) {
            const tk = division.readSpawnTickets(DATA_ROOT, sid);
            return Promise.resolve({ ok: false, mode: want, standby: preCur.standby, updatedAt: '', reason: '', spawnTickets: tk.remaining, note: '切到' + want + '须大人点名并带confirm=true｜过闸方法：确认已获大人授权后调maid_mode({ mode: "' + want + '", confirm: true })' });
          }
          try {
            // 无损切换待命锁:仅传 standby 或已在目标团队模式且未重发 slots 时,不动拉人票也不清空 usedSlugs
            const isStandbyOnly = hasStandbyArg && (!want || (preCur.mode === want && want !== 'solo' && a.slots == null));
            if (isStandbyOnly) {
              const st = division.setStandby(DATA_ROOT, a.standby, sid);
              const tk = division.readSpawnTickets(DATA_ROOT, sid);
              LOGGER.info('maid_mode standby=' + String(st.standby) + ' autoProceed=' + String(st.autoProceed) + ' mode=' + st.mode + ' keepSlots=' + tk.remaining);
              emitPromptChange();
              return Promise.resolve({
                ok: true,
                mode: st.mode,
                standby: st.standby,
                updatedAt: st.updatedAt || '',
                reason: st.reason || '',
                spawnTickets: tk.remaining,
                note: (st.standby ? '已开启待命双端锁(standby=true,禁主格派活与写盘/git提交、禁子格一切工具)' : '已解锁开工并继承授权直通(standby=false,autoProceed=' + String(st.autoProceed) + ',常规推进静默省字)') + '(' + division.formatModeWho(st) + '；保留拉人票=' + tk.remaining + '张与已占名册)',
              });
            }
            const wantSlots = want === 'solo'
              ? 0
              : (a.slots != null ? a.slots : (want === 'team' ? defaultTeamSlots() : (division.DEFAULT_SLOTS[want] ?? 0)));
            if (want !== 'solo' && (typeof wantSlots === 'boolean' || !Number.isFinite(Number(wantSlots)))) {
              const tkNow = division.readSpawnTickets(DATA_ROOT, sid);
              return Promise.resolve({
                ok: false,
                mode: preCur.mode,
                standby: preCur.standby,
                updatedAt: preCur.updatedAt || '',
                reason: '',
                spawnTickets: tkNow.remaining,
                note: '参数错误：slots必须是整数',
              });
            }
            const shouldResetSlugs = want === 'solo' || (preCur.mode === 'solo' && want !== 'solo');
            const curSlugs = spawnGate.getSlugs(sid);
            const prevSlugs = curSlugs.length ? [...curSlugs] : (Array.isArray(preCur.usedSlugs) ? [...preCur.usedSlugs] : []);
            const nextStandby = want === 'solo' ? false : (preCur.mode === 'solo' ? true : (hasStandbyArg ? a.standby : undefined));
            const st = division.writeMode(DATA_ROOT, want, a.reason || '', 'model', shouldResetSlugs ? [] : prevSlugs, nextStandby, sid);
            if (shouldResetSlugs) curSlugs.length = 0;
            const curTurnSeq = division.getUserTurnSeq(sid);
            const skipDupGrant = want !== 'solo' && Number(wantSlots) > 0 && curTurnSeq > 0 && ticketGrantedTurn.get(sid) === curTurnSeq;
            let tk;
            try {
              tk = skipDupGrant
                ? division.readSpawnTickets(DATA_ROOT, sid)
                : division.grantSpawnTickets(DATA_ROOT, wantSlots, a.reason || ('maid_mode ' + want), sid);
            } catch (grantErr) {
              try {
                division.writeMode(DATA_ROOT, preCur.mode, preCur.reason || '', 'rollback', prevSlugs, preCur.standby, sid);
                const slotList = spawnGate.getSlugs(sid);
                if (Array.isArray(slotList)) slotList.splice(0, slotList.length, ...prevSlugs);
              } catch { /* 可吞:回滚失败不掩盖主错 */ }
              throw grantErr;
            }
            if (!skipDupGrant && want !== 'solo' && Number(wantSlots) > 0 && curTurnSeq > 0) {
              if (ticketGrantedTurn.has(sid)) ticketGrantedTurn.delete(sid);
              ticketGrantedTurn.set(sid, curTurnSeq);
              trimSessionMap(ticketGrantedTurn);
            }
            LOGGER.info('maid_mode self-grant ' + want + ' confirm=' + String(a.confirm === true) + ' standby=' + String(st.standby) + ' slots=' + tk.remaining + (skipDupGrant ? ' dupGrantSkipped=true' : ''));
            emitPromptChange();
            const grantNote = skipDupGrant ? '本回合已领过拉人票，不再重复发放；当前余票=' + tk.remaining + '张' : '一次性拉人票=' + tk.remaining + '张';
            return Promise.resolve({ ok: true, mode: st.mode, standby: st.standby, updatedAt: st.updatedAt, reason: st.reason, spawnTickets: tk.remaining, note: '已切到 ' + division.MODES[st.mode].label + '(已触发刷新;待命双端锁=' + (st.standby ? '开' : '关') + ';' + grantNote + ')' });
          } catch (e) {
            const cur = division.readMode(DATA_ROOT, sid);
            const tk = division.readSpawnTickets(DATA_ROOT, sid);
            return Promise.resolve({ ok: false, mode: want || cur.mode, standby: cur.standby, updatedAt: '', reason: '', spawnTickets: tk.remaining, note: String((e && e.message) || e) });
          }
        },
      }));
      if (typeof ctx.effect === 'function' && typeof offModeTool === 'function') ctx.effect(() => offModeTool);
      LOGGER.info('分工工具已注册：maid_mode');
    }
  } catch (e) { LOGGER.warn('分工工具注册失败：' + String((e && e.message) || e)); }

  try {
    if (typeof ctx.tools?.register === 'function') {
      // === 努力度工具注册 ===
      const offEffortTool = ctx.tools.register(defineTool({
        name: 'maid_effort',
        description: '宿主 subagents.selectModel 直接设定子格后续思考档(仅女仆长主格可用):maid=assistant|maid1|maid2|maid3|maid4|all,effort=off|low|medium|high|max;maid与effort两者必填',
        parameters: {
          maid: { type: 'string', required: true, description: 'assistant / maid1 / maid2 / maid3 / maid4 / all' },
          effort: { type: 'string', required: true, description: 'off / low / medium / high / max' },
        },
        output: {
          schema: {
            type: 'object', additionalProperties: true,
            properties: {
              ok: { type: 'boolean', required: true },
              error: { type: 'string' },
              maid: { type: 'string' },
              effort: { type: 'string' },
            },
          },
          render: (_args, value) => [{
            type: 'text',
            text: value && value.ok
              ? ('maid_effort｜' + String(value.maid || '') + ' → ' + String(value.effort || '') + (value.note ? '｜' + value.note : ''))
              : ('maid_effort｜' + String((value && value.error) || '设置失败')),
          }],
        },
        async execute(args, context) {
          const a = args && typeof args === 'object' ? args : {};
          const maid = String(a.maid || '').trim().toLowerCase();
          const effort = String(a.effort || '').trim().toLowerCase();
          const maids = ['assistant', 'maid1', 'maid2', 'maid3', 'maid4', 'all'];
          const efforts = ['off', 'low', 'medium', 'high', 'max'];
          if (!maids.includes(maid) || !efforts.includes(effort)) {
            return {
              ok: false,
              error: 'maid/effort仅支持:maid=' + maids.join('|') + ',effort=' + efforts.join('|'),
            };
          }
          let slug = '';
          try {
            slug = detectAgentSlug(context, getSvc(ctx, 'subagents')) || '';
          } catch (e) {
            LOGGER.warn('maid_effort active slug识别失败: ' + String((e && e.message) || e));
          }
          if (isMaidSubagent(context, ctx) || (slug && slug !== 'lead' && slug !== 'head')) {
            return { ok: false, error: 'maid_effort仅女仆长主格可用' };
          }
          try {
            return await maidEffort.setEffort(context, ctx, { maid, effort, logger: LOGGER, recorder: RECORDER });
          } catch (e) {
            LOGGER.warn('maid_effort写入失败: ' + String((e && e.message) || e));
            return { ok: false, error: 'maid_effort写入失败: ' + String((e && e.message) || e) };
          }
        },
      }));
      if (typeof ctx.effect === 'function' && typeof offEffortTool === 'function') ctx.effect(() => offEffortTool);
      LOGGER.info('努力度工具已注册：maid_effort');
    }
  } catch (e) { LOGGER.warn('努力度工具注册失败：' + String((e && e.message) || e)); }

  try {
    if (typeof ctx.tools?.register === 'function') {
      // === 评审工具注册 ===
      const offReviewTool = ctx.tools.register(defineTool({
        name: 'maid_review',
        description: '任务级裁决与改动卡统一入口:action=verdict(默认)记PR Review裁决(approved|changes_requested|pending,退回notes至少1条且带 文件:行号,落reviews-<task>.jsonl);action=scope跑改动卡(git diff-tree摘要+声明写作用域命中/越界计数)',
        parameters: {
          action: { type: 'string', description: 'verdict(默认) | scope' },
          task_id: { type: 'string', description: '任务id(宿主任务板id)' },
          verdict: { type: 'string', description: 'verdict用:approved / changes_requested / pending' },
          notes: { type: 'array', items: { type: 'string' }, description: 'verdict用:退回理由与判据读数;changes_requested时至少1条且带 文件:行号' },
          reviewer: { type: 'string', description: 'verdict用:裁决人(默认「女仆长」)' },
          commit: { type: 'string', description: 'scope用:commit短号或全号(缺省HEAD)' },
          scopes: { type: 'array', items: { type: 'string' }, description: 'scope用:声明的写作用域前缀;未声明的改动计入outOfScope' },
          repo: { type: 'string', description: 'scope用:仓路径(默认当前工作目录)' },
        },
        output: {
          schema: {
            type: 'object', additionalProperties: true,
            properties: {
              ok: { type: 'boolean', required: true },
              action: { type: 'string' },
              taskId: { type: 'string' },
              verdict: { type: 'string' },
              round: { type: 'number' },
              file: { type: 'string' },
              note: { type: 'string' },
              commit: { type: 'string' },
              files: { type: 'number' },
              hit: { type: 'number' },
              outOfScope: { type: 'array', items: { type: 'string' } },
              text: { type: 'string' },
            },
          },
          render: (_a, v) => [{
            type: 'text',
            text: v?.action === 'scope'
              ? String(v?.text ?? '')
              : ('maid_review｜' + String(v?.taskId ?? '') + ' → ' + String(v?.verdict ?? '') + '（第 ' + String(v?.round ?? 0) + ' 轮）｜' + String(v?.note ?? '')),
          }],
        },
        async execute(args = {}) {
          const a = args && typeof args === 'object' ? args : {};
          const action = String(a.action || 'verdict').trim().toLowerCase();
          if (action === 'scope') {
            try {
              const cp = await import('node:child_process');
              const repo = String(a.repo || process.cwd());
              const commit = String(a.commit || 'HEAD');
              if (commit.startsWith('-') || !/^[0-9A-Za-z._/~^-]+$/.test(commit)) {
                return { ok: false, action: 'scope', commit, files: 0, hit: 0, outOfScope: [], text: '改动卡失败：commit只接受单个提交名' };
              }
              const rawFiles = await new Promise((resolve, reject) => {
                cp.execFile('git', ['-C', repo, '-c', 'core.quotepath=false', 'diff-tree', '--no-commit-id', '--name-only', '-r', '--root', '-m', '--first-parent', '-z', '--end-of-options', commit],
                  { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 15000, windowsHide: true },
                  (err, out) => (err ? reject(err) : resolve(out)));
              });
              const touched = rawFiles.split('\0').filter(Boolean);
              const card = review.changeCard({ taskId: String(a.task_id || ''), commit, touched, scopes: Array.isArray(a.scopes) ? a.scopes : [] });
              const MAX_OUT = 30;
              const cappedOut = card.outOfScope.length > MAX_OUT
                ? [...card.outOfScope.slice(0, MAX_OUT), '...共' + card.outOfScope.length + '项']
                : card.outOfScope;
              return { action: 'scope', ...card, outOfScope: cappedOut };
            } catch (e) {
              return { ok: false, action: 'scope', commit: String(a.commit || ''), files: 0, hit: 0, outOfScope: [], text: '改动卡失败：' + String((e && e.message) || e) };
            }
          }
          if (action !== 'verdict') {
            return { ok: false, action, taskId: String(a.task_id || ''), verdict: '', round: 0, file: '', note: '未知action：' + action + '（仅支持verdict／scope）' };
          }
          try {
            const row = review.record(DATA_ROOT, { taskId: String(a.task_id || ''), verdict: String(a.verdict || ''), notes: Array.isArray(a.notes) ? a.notes : [], reviewer: String(a.reviewer || '女仆长') });
            return { ok: true, action: 'verdict', taskId: row.taskId, verdict: row.verdict, round: row.round, file: row.file, note: review.completeAllowed(DATA_ROOT, row.taskId).why };
          } catch (e) {
            return { ok: false, action: 'verdict', taskId: String(a.task_id || ''), verdict: String(a.verdict || ''), round: 0, file: '', note: String((e && e.message) || e) };
          }
        },
      }));
      if (typeof ctx.effect === 'function' && typeof offReviewTool === 'function') ctx.effect(() => offReviewTool);
      LOGGER.info('Review工具已注册：maid_review（verdict／scope）');
    }
  } catch (e) { LOGGER.warn('Review工具注册失败：' + String((e && e.message) || e)); }

  // === 外设与防早退 ===
  await registerToolFace(ctx, { LOGGER, DATA_ROOT, config });
  try {
    const offBridge = registerSessionBridge(ctx, { LOGGER });
    if (typeof ctx.effect === 'function' && typeof offBridge === 'function') ctx.effect(() => offBridge);
    LOGGER.info('会话互通已注册：maid_session（list／send／read）');
  } catch (e) { LOGGER.warn('会话互通挂载失败：' + String((e && e.message) || e)); }
  try {
    const offStats = stats.registerSessionEventStats(ctx, { getSvc });
    if (typeof ctx.effect === 'function' && typeof offStats === 'function') ctx.effect(() => offStats);
    LOGGER.info('聚合统计工具已注册：session_event_stats（只读）');
  } catch (e) { LOGGER.warn('聚合统计工具注册失败：' + String((e && e.message) || e)); }
  try {
    await _flow.apply(ctx);
  } catch (e) {
    LOGGER.warn('流程工具挂载失败：' + String((e && e.message) || e));
  }
  try {
    // 防早退钩子默认关闭(antiEarlyExit:false); 开启后才挂 ctx.on('agent/turn-stopping')
    const aee = await import('./core/anti-early-exit.js');
    const offAee = aee.registerAntiEarlyExit(ctx, config?.antiEarlyExit === true ? { enabled: true, maxSteer: config?.maxSteer } : { enabled: false });
    if (typeof ctx.effect === 'function' && typeof offAee === 'function') ctx.effect(() => offAee);
    if (config?.antiEarlyExit === true) LOGGER.info('防早退钩子已挂载：agent/turn-stopping（最多退回 ' + String(aee.MAX_STEER) + ' 次）');
  } catch (e) { LOGGER.warn('防早退钩子挂载失败：' + String((e && e.message) || e)); }

  LOGGER.info('载入完成：组件 ' + COMPONENT_NAMES.length + ' 件｜辅助 ' + AUXILIARY_MODULES.length + ' 件｜模式 ' + divisionMode + '｜技能 ' + soloSkills + ' 件｜审计=' + RECORDER.file);
  RECORDER.note('载入完成mode=' + divisionMode + ' 组件=' + COMPONENT_NAMES.join('/'));
}
