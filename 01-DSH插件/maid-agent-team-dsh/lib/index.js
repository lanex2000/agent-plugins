/**
 * 做什么:maid-agent-team-dsh —— 桌面端入口(DSH单会话:女仆长一格，拉人走智能体团队)
 * 入口:COMPONENTS、COMPONENT_NAMES、AUXILIARY_MODULES、TOOLS_DIR、GATE_DIR、name、inject、apply
 * 判据:node --check；桩ctx载入无抛且工具面逐名不变；check-surface/check-section-owners/mode-gate-selftest全绿
 * 变更:2026-11-03 桌面优先重构；2026-11-27 前置自检由 core/readiness.js 派生；2026-12-02 接入一次性拉人票
 * 2026-12-07 spawnGate.reserve 复核 <=6 硬上限并持久化 usedSlugs；2026-12-08 maid_mode 接入 standby 待命只读锁
 * 2026-12-09 P0 越权物理硬闸——挂 llm/stream 记用户消息指纹,硬拒 solo->duo/team 同次 standby=false 与同回合自助补票解锁
 * 2026-12-12 改用统一 resolveSessionId 与 extractLastUser；合并 maid_mode 重复 standby 分支；readSpawnTickets 全补 sid；git show 补 timeout:15000
 * 2026-12-12(Neon小姐): 工具面精简合并——maid_change_scope 并入 maid_review(action=verdict|scope)，maid_split 并入 toolface 的 maid_team；消除 spawnGate.sessionId 全局单槽并挂载 tools.register 清理函数到 ctx.effect
 * 2026-12-12(小Neon DSH-C): offTurnAuth 跳过子格流；同 userTurnSeq 仅领票一次；ctx.effect 清理 resetTurnAuth；对齐 maid_mode 描述；_flow.apply 加 try/catch；diff-tree 加 -m --first-parent -z 按 \0 切分；verdict 返回真实落盘相对路径
 * 2026-12-17(Gemini 4 Neon): v10 子格命中 parentSt 时 modeSid=parentSid 统一传给 ensureNameSetIndex 与 renderSection；usedSlugsBySid 与 ticketGrantedTurn 加容量上限并在 ctx.effect 清理 usedSlugsBySid.clear()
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

import * as audit from './modules/audit.js';
import * as procedure from './procedure/procedure.js';
import * as anchors from './modules/anchors.js';
import * as gitx from './modules/gitx.js';
import * as division from './modules/division.js';
import * as host from './modules/host.js';
import * as review from './modules/review.js';
import { registerToolFace } from './core/toolface.js';
import { registerSessionBridge } from './modules/session-bridge.js';
import { wireSession } from './core/session-wire.js';
import { PLUGIN_ROOT, DATA_ROOT, TOOLS_DIR, GATE_DIR } from './core/paths.js';
import * as _flow from './flow/index.js';
export { TOOLS_DIR, GATE_DIR };

export const COMPONENTS = [audit, procedure];
export const COMPONENT_NAMES = COMPONENTS.map((m) => m.NAME);
export const AUXILIARY_MODULES = ['anchors', 'budget'];

let LEDGER_ROOT = null;

export const name = 'maid-agent-team-dsh';
export const inject = ['systemPrompt', 'tools'];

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

export async function apply(ctx, config = {}) {
  const ready = await checkReadiness();
  if (!ready.ok) {
    const detail = ready.issues.map((i) => {
      if (i.kind === 'rule') return '规则段' + i.name + '缺' + i.path;
      return String(i.rel ?? i.path ?? '?') + ' ' + String(i.why ?? '缺件');
    });
    throw new Error('[maid-agent-team-dsh] 前置依赖不全，整包不挂（技能/纪律/路由/工具均未注册）：' + detail.join('；') + '；修法见 README「前置依赖」');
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
    const msg = '[maid-agent-team-dsh] _shared 动态载入失败，整包不挂：' + String(e?.message ?? e) + '；修法见 README「前置依赖」';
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
  LOGGER.info('组件装配完成：注册表就绪（不写 ctx 属性）');

  const BUDGET = budget.mount(ctx, config?.budget || {});
  LOGGER.info('水位测量：' + (BUDGET.enabled ? '已挂（只记 usage）' : '未挂（' + BUDGET.reason + '）'));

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
          why: '已达硬上限(' + Number(curMembers) + '/' + division.MAX_MEMBERS + '人,含女仆长),即使 MAID_NEW_SLOT=1 或 MAID_GATE_REUSE=0 也不得超员新起',
        };
      }
      if (!ts.reuseGateEnabled() || ts.newSlotRequested()) return { ok: true, consumed: false };
      const sid = sessionId ? String(sessionId) : null;
      const res = division.consumeSpawnTicket(DATA_ROOT, sid);
      if (!res.consumed) {
        return { ok: false, consumed: false, why: '一次性拉人票已耗尽(剩余0张),严禁反复新起女仆;确需补格请先由大人点名并调maid_mode(confirm=true,slots=N)领票或置MAID_NEW_SLOT=1' };
      }
      LOGGER.info('拉人票扣减:tool=' + toolName + ' sid=' + (sid || '-') + ' remaining=' + res.remaining + '/' + res.granted);
      return { ok: true, consumed: true, remaining: res.remaining };
    },
    commit(_toolName = '', sessionId = null) {
      try { division.writeUsedSlugs(DATA_ROOT, getSessionSlugs(sessionId), sessionId); } catch { /* 可吞:回写已占slug失败不影响刷新 */ }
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
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      usedSlugsBySid.clear();
      ticketGrantedTurn.clear();
      division.resetTurnAuth();
    });
  }

  let divisionMode = 'solo';
  let divisionState = null;
  try {
    divisionState = division.readMode(DATA_ROOT);
    divisionMode = divisionState.mode;
  } catch (e) { LOGGER.warn('分工模式读取失败，按 solo：' + String((e && e.message) || e)); }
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
    const offMode = ctx.on('system-prompt/assemble', async (assembly, context, next) => {
      const out = typeof next === 'function' ? await next() : assembly;
      if (!out || !Array.isArray(out.sections)) return out;
      try {
        const sid = resolveSessionId(context, { fallback: 'global' });
        // 2026-12-17(Gemini 4 Neon): 复用 _shared/core/session-id.mjs 的 resolveParentSessionId
        const parentSid = resolveParentSessionId(context);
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
    // 只读透传观察主格 llm/stream 末条真实 user 消息指纹与原文(跳过子格流),供 P0 两级授权硬闸使用
    const offTurnAuth = ctx.on('llm/stream', (options, next) => {
      try {
        if (!isMaidSubagent(options, ctx)) {
          const msgs = options && Array.isArray(options.messages) ? options.messages : null;
          if (msgs && msgs.length > 0) {
            const sid = resolveSessionId(options, { fallback: 'global' });
            const { fp, text: utext } = division.extractLastUser(msgs);
            if (fp) division.noteUserTurn(sid, fp, utext);
          }
        }
      } catch { /* 可吞:用户轮次指纹记录失败不拦流 */ }
      return typeof next === 'function' ? next() : undefined;
    });
    if (typeof ctx.effect === 'function' && typeof offTurnAuth === 'function') ctx.effect(() => offTurnAuth);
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
        rosterWritten = '宿主无 roster，按任务板 owner 补写 ' + owners.length + ' 人';
      } else {
        rosterWritten = '读不到 roster 也无在办 owner，保留上次已知 ' + (count == null ? '未知' : count + ' 人');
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
      LOGGER.warn('装配闸未挂（tool-strip 无 wireDesktopStrips）');
    }
  } catch (e) {
    LOGGER.warn('装配闸挂载失败：' + String((e && e.message) || e));
  }

  let soloSkills = 0;
  try { await _kernel.apply(ctx, config?.kernel ?? {}); soloSkills = _kernel.enumerateSkills().reduce((n, g) => n + g.names.length, 0); } catch (e) { LOGGER.warn('技能注册失败：' + String((e && e.message) || e)); }

  try {
    if (typeof ctx.tools?.register === 'function') {
      const offModeTool = ctx.tools.register(defineTool({
        name: 'maid_mode',
        description: '桌面端分工模式:读或切 solo(单格,默认,0票)/duo(长1+助理1+女仆1,默认2票一次起assistant+maid1)/team(长1+助理1+女仆4,固定4工位maid1~4,全体<=6,默认1票);切入 duo/team 默认开启待命双端锁(standby=true:物理禁主格派活与非只读写盘/git提交、禁子格一切读写与执行工具,仅做纸面分工),首次进团强制 standby=true(硬拒同次传 standby=false),大人下开工令后再单独调 maid_mode({ standby: false }) 解锁(不消耗额外拉人票也不清空已占名册);不传 mode 与 standby 时只读;返回 ok/mode/standby/updatedAt/reason/spawnTickets/note',
        parameters: {
          mode: { type: 'string', description: 'solo / duo / team;不传且不传 standby=只读;切换后动态刷新生效' },
          standby: { type: 'boolean', description: '待命双端锁开关:切入 duo/team 默认 true(禁主格派活与写盘/git提交、禁子格一切工具);大人下开工令后传 false 解锁(不消耗拉人票也不清空 usedSlugs),solo 恒为 false' },
          reason: { type: 'string', description: '切换理由(可选,记账用)' },
          confirm: { type: 'boolean', description: '开团确认位:已获大人点名或提问同意后切到 duo/team 时传 true(仅作调用确认,不可替大人拍板)' },
          slots: { type: 'integer', description: '一次性拉人票张数(0~5):省略时按模式默认发放,solo 清零,仅复用现有格传 0(同一用户轮次内仅领票一次)' },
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
          const want = String(args.mode || '').trim().toLowerCase();
          const hasStandbyArg = typeof args.standby === 'boolean';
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
            standby: args.standby,
            sessionId: sid,
          });
          if (!gateCheck.ok) {
            const tk = division.readSpawnTickets(DATA_ROOT, sid);
            LOGGER.warn('maid_mode blocked ' + gateCheck.code + ' sid=' + sid + ' want=' + (want || '-') + ' standby=' + String(args.standby));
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
            if (args.slots != null || args.confirm === true) {
              return Promise.resolve({
                ok: false,
                mode: preCur.mode,
                standby: preCur.standby,
                updatedAt: preCur.updatedAt || '',
                reason: '',
                spawnTickets: tk.remaining,
                note: '领票或授权须同时给 mode(如 duo 或 team),不可仅传 slots/confirm;仅读当前状态请勿传 mode/standby/slots/confirm',
              });
            }
            return Promise.resolve({
              ok: true,
              mode: preCur.mode,
              standby: preCur.standby,
              updatedAt: preCur.updatedAt || '',
              reason: preCur.reason || '',
              spawnTickets: tk.remaining,
              note: division.MODES[preCur.mode].label + '：' + division.MODES[preCur.mode].who + '（待命锁=' + (preCur.standby ? '开' : '关') + '，剩余拉人票 ' + tk.remaining + ' 张）',
            });
          }
          if (want && want !== 'solo' && args.confirm !== true) {
            const tk = division.readSpawnTickets(DATA_ROOT, sid);
            return Promise.resolve({ ok: false, mode: want, standby: preCur.standby, updatedAt: '', reason: '', spawnTickets: tk.remaining, note: '切到 ' + want + ' 须大人点名：带 confirm=true 才算授权，代码不替你开团' });
          }
          try {
            // 无损切换待命锁:仅传 standby 或已在目标团队模式且未重发 slots 时,不动拉人票也不清空 usedSlugs
            const isStandbyOnly = hasStandbyArg && (!want || (preCur.mode === want && want !== 'solo' && args.slots == null));
            if (isStandbyOnly) {
              const st = division.setStandby(DATA_ROOT, args.standby, sid);
              const tk = division.readSpawnTickets(DATA_ROOT, sid);
              LOGGER.info('maid_mode standby=' + String(st.standby) + ' mode=' + st.mode + ' keepSlots=' + tk.remaining);
              emitPromptChange();
              return Promise.resolve({
                ok: true,
                mode: st.mode,
                standby: st.standby,
                updatedAt: st.updatedAt || '',
                reason: st.reason || '',
                spawnTickets: tk.remaining,
                note: (st.standby ? '已开启待命双端锁(standby=true,禁主格派活与写盘/git提交、禁子格一切工具)' : '已解锁开工(standby=false,可按写域派活与写盘)') + '(保留拉人票=' + tk.remaining + '张与已占名册)',
              });
            }
            const shouldResetSlugs = want === 'solo' || (preCur.mode === 'solo' && want !== 'solo');
            const curSlugs = spawnGate.getSlugs(sid);
            const keepSlugs = curSlugs.length ? [...curSlugs] : preCur.usedSlugs;
            const nextStandby = want === 'solo' ? false : (preCur.mode === 'solo' ? true : (hasStandbyArg ? args.standby : undefined));
            const st = division.writeMode(DATA_ROOT, want, args.reason || '', 'model', shouldResetSlugs ? [] : keepSlugs, nextStandby, sid);
            const wantSlots = want === 'solo'
              ? 0
              : (args.slots != null ? args.slots : (division.DEFAULT_SLOTS[want] ?? 0));
            if (shouldResetSlugs) spawnGate.resetSlugs(sid);
            const curTurnSeq = division.getUserTurnSeq(sid);
            const skipDupGrant = want !== 'solo' && wantSlots > 0 && curTurnSeq > 0 && ticketGrantedTurn.get(sid) === curTurnSeq;
            const tk = skipDupGrant
              ? division.readSpawnTickets(DATA_ROOT, sid)
              : division.grantSpawnTickets(DATA_ROOT, wantSlots, args.reason || ('maid_mode ' + want), sid);
            if (!skipDupGrant && want !== 'solo' && wantSlots > 0 && curTurnSeq > 0) {
              if (ticketGrantedTurn.has(sid)) ticketGrantedTurn.delete(sid);
              ticketGrantedTurn.set(sid, curTurnSeq);
              trimSessionMap(ticketGrantedTurn);
            }
            LOGGER.info('maid_mode self-grant ' + want + ' confirm=' + String(args.confirm === true) + ' standby=' + String(st.standby) + ' slots=' + tk.remaining + (skipDupGrant ? ' dupGrantSkipped=true' : ''));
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
      const offReviewTool = ctx.tools.register(defineTool({
        name: 'maid_review',
        description: '任务级裁决与改动卡统一入口:action=verdict(默认)记 PR Review 裁决(approved|changes_requested|pending,退回 notes 至少 1 条且带 文件:行号,落 reviews-<task>.jsonl);action=scope 跑改动卡(git diff-tree 摘要+声明写作用域命中/越界计数)',
        parameters: {
          action: { type: 'string', description: 'verdict(默认) | scope' },
          task_id: { type: 'string', description: '任务 id(宿主任务板 id)' },
          verdict: { type: 'string', description: 'verdict 用:approved / changes_requested / pending' },
          notes: { type: 'array', items: { type: 'string' }, description: 'verdict 用:退回理由与判据读数;changes_requested 时至少 1 条且带 文件:行号' },
          reviewer: { type: 'string', description: 'verdict 用:裁决人(默认「女仆长」)' },
          commit: { type: 'string', description: 'scope 用:commit 短号或全号(缺省 HEAD)' },
          scopes: { type: 'array', items: { type: 'string' }, description: 'scope 用:声明的写作用域前缀;未声明的改动计入 outOfScope' },
          repo: { type: 'string', description: 'scope 用:仓路径(默认当前工作目录)' },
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
          const action = String(args.action || 'verdict').trim().toLowerCase();
          if (action === 'scope') {
            try {
              const cp = await import('node:child_process');
              const repo = String(args.repo || process.cwd());
              const commit = String(args.commit || 'HEAD');
              if (commit.startsWith('-') || !/^[0-9A-Za-z._/~^-]+$/.test(commit)) {
                return { ok: false, action: 'scope', commit, files: 0, hit: 0, outOfScope: [], text: '改动卡失败：commit 只接受单个提交名' };
              }
              const rawFiles = await new Promise((resolve, reject) => {
                cp.execFile('git', ['-C', repo, '-c', 'core.quotepath=false', 'diff-tree', '--no-commit-id', '--name-only', '-r', '--root', '-m', '--first-parent', '-z', '--end-of-options', commit],
                  { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 15000 },
                  (err, out) => (err ? reject(err) : resolve(out)));
              });
              const touched = rawFiles.split('\0').filter(Boolean);
              const card = review.changeCard({ taskId: String(args.task_id || ''), commit, touched, scopes: Array.isArray(args.scopes) ? args.scopes : [] });
              const MAX_OUT = 30;
              const cappedOut = card.outOfScope.length > MAX_OUT
                ? [...card.outOfScope.slice(0, MAX_OUT), '...共' + card.outOfScope.length + '项']
                : card.outOfScope;
              return { action: 'scope', ...card, outOfScope: cappedOut };
            } catch (e) {
              return { ok: false, action: 'scope', commit: String(args.commit || ''), files: 0, hit: 0, outOfScope: [], text: '改动卡失败：' + String((e && e.message) || e) };
            }
          }
          if (action !== 'verdict') {
            return { ok: false, action, taskId: String(args.task_id || ''), verdict: '', round: 0, file: '', note: '未知 action：' + action + '（仅支持 verdict／scope）' };
          }
          try {
            const row = review.record(DATA_ROOT, { taskId: String(args.task_id || ''), verdict: String(args.verdict || ''), notes: Array.isArray(args.notes) ? args.notes : [], reviewer: String(args.reviewer || '女仆长') });
            return { ok: true, action: 'verdict', taskId: row.taskId, verdict: row.verdict, round: row.round, file: row.file, note: review.completeAllowed(DATA_ROOT, row.taskId).why };
          } catch (e) {
            return { ok: false, action: 'verdict', taskId: String(args.task_id || ''), verdict: String(args.verdict || ''), round: 0, file: '', note: String((e && e.message) || e) };
          }
        },
      }));
      if (typeof ctx.effect === 'function' && typeof offReviewTool === 'function') ctx.effect(() => offReviewTool);
      LOGGER.info('Review 工具已注册：maid_review（verdict／scope）');
    }
  } catch (e) { LOGGER.warn('Review 工具注册失败：' + String((e && e.message) || e)); }

  await registerToolFace(ctx, { LOGGER, DATA_ROOT, config });
  try {
    const offBridge = registerSessionBridge(ctx, { LOGGER });
    if (typeof ctx.effect === 'function' && typeof offBridge === 'function') ctx.effect(() => offBridge);
    LOGGER.info('会话互通已注册：maid_session（list／send／read）');
  } catch (e) { LOGGER.warn('会话互通挂载失败：' + String((e && e.message) || e)); }
  try {
    await _flow.apply(ctx);
  } catch (e) {
    LOGGER.warn('流程工具挂载失败：' + String((e && e.message) || e));
  }
  try {
    // 2026-12-20: P2-2.1 防早退钩子, 默认关闭(antiEarlyExit:false); 开启后才挂 ctx.on('agent/turn-stopping')
    const aee = await import('./core/anti-early-exit.js');
    const offAee = aee.registerAntiEarlyExit(ctx, config?.antiEarlyExit === true ? { enabled: true, maxSteer: config?.maxSteer } : { enabled: false });
    if (typeof ctx.effect === 'function' && typeof offAee === 'function') ctx.effect(() => offAee);
    if (config?.antiEarlyExit === true) LOGGER.info('防早退钩子已挂载：agent/turn-stopping（最多退回 ' + String(aee.MAX_STEER) + ' 次）');
  } catch (e) { LOGGER.warn('防早退钩子挂载失败：' + String((e && e.message) || e)); }

  LOGGER.info('载入完成：组件 ' + COMPONENT_NAMES.length + ' 件｜辅助 ' + AUXILIARY_MODULES.length + ' 件｜模式 ' + divisionMode + '｜技能 ' + soloSkills + ' 件｜审计=' + RECORDER.file);
  RECORDER.note('载入完成 mode=' + divisionMode + ' 组件=' + COMPONENT_NAMES.join('/'));
}
