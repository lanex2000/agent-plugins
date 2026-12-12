/**
 * 做什么:maid-agent-team-dsh —— 桌面端入口(DSH单会话:女仆长一格，拉人走智能体团队)
 * 入口:COMPONENTS、COMPONENT_NAMES、AUXILIARY_MODULES、TOOLS_DIR、GATE_DIR、name、inject、apply
 * 判据:node --check；桩ctx载入无抛且工具面逐名不变；check-surface/check-section-owners/mode-gate-selftest全绿
 * 变更:2026-11-03 桌面优先重构；2026-11-27 前置自检由 core/readiness.js 派生；2026-12-02 接入一次性拉人票
 * 2026-12-07 spawnGate.reserve 复核 <=6 硬上限并持久化 usedSlugs；2026-12-08 maid_mode 接入 standby 待命只读锁
 * 2026-12-09 P0 越权物理硬闸——挂 llm/stream 记用户消息指纹,硬拒 solo->duo/team 同次 standby=false 与同回合自助补票解锁
 * 2026-12-12 改用统一 resolveSessionId 与 extractLastUser；合并 maid_mode 重复 standby 分支；readSpawnTickets 全补 sid；git show 补 timeout:15000
 * ⚠ 踩过:v0.3.0→0.3.1 不写ctx属性(曾致装配中止)；日志不许先于事实说「已注册」；llm/stream 曾漏取 options?.agent?.session?.id
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SOLO_HEAD } from './core/text-blocks.js';
import { makeLogger, makeCallLogger } from './core/log.js';
import { touchedPath } from './core/call-gate.js';
import { defineTool } from './core/define-tool.js';
import { checkReadiness } from './core/readiness.js';
import { resolveSessionId } from '../../_shared/core/session-id.mjs';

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
  const initUsedSlugs = (() => {
    try {
      const st = division.readMode(DATA_ROOT);
      return Array.isArray(st.usedSlugs) ? [...st.usedSlugs] : [];
    } catch { return []; }
  })();
  const spawnGate = {
    usedSlugs: initUsedSlugs,
    sessionId: null,
    /** 登记当前会话 id（拉人票只在该会话内有效） */
    noteSession(sid) { this.sessionId = sid ? String(sid) : null; },
    resetSlugs() {
      this.usedSlugs.length = 0;
      try { division.writeUsedSlugs(DATA_ROOT, []); } catch { /* 可吞:清空已占slug落盘失败不影响运行 */ }
    },
    reserve(toolName) {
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
      const res = division.consumeSpawnTicket(DATA_ROOT, this.sessionId);
      if (!res.consumed) {
        return { ok: false, consumed: false, why: '一次性拉人票已耗尽(剩余0张),严禁反复新起女仆;确需补格请先由大人点名并调maid_mode(confirm=true,slots=N)领票或置MAID_NEW_SLOT=1' };
      }
      LOGGER.info('拉人票扣减:tool=' + toolName + ' remaining=' + res.remaining + '/' + res.granted);
      return { ok: true, consumed: true, remaining: res.remaining };
    },
    commit() {
      try { division.writeUsedSlugs(DATA_ROOT, this.usedSlugs); } catch { /* 可吞:回写已占slug失败不影响刷新 */ }
      emitPromptChange();
    },
    refund(toolName) {
      const next = division.refundSpawnTicket(DATA_ROOT, this.sessionId);
      LOGGER.info('拉人票退还(spawn失败):tool=' + toolName + ' remaining=' + next.remaining);
    },
  };

  wireSession(ctx, config, { LOGGER, RECORDER, CALLS, audit, procedure, DATA_ROOT,
    ledgerRoot: () => LEDGER_ROOT, spawnGate });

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
    const offMode = ctx.on('system-prompt/assemble', async (assembly, _context, next) => {
      const out = typeof next === 'function' ? await next() : assembly;
      if (!out || !Array.isArray(out.sections)) return out;
      try {
        const st = division.readMode(DATA_ROOT);
        const drop = st.mode === 'solo' ? 'maid-division' : 'maid-agent-team:solo';
        const wantName = st.mode === 'solo' ? 'maid-agent-team:solo' : 'maid-division';
        const wantOrder = st.mode === 'solo' ? 1 : 2;
        const wantText = st.mode === 'solo' ? SOLO_HEAD : (division.renderSection(st) + '\n· ' + host.describe());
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
    // 只读透传观察 llm/stream 末条真实 user 消息指纹与原文(单次扫描),供 P0 两级授权硬闸使用
    const offTurnAuth = ctx.on('llm/stream', (options, next) => {
      try {
        const msgs = options && Array.isArray(options.messages) ? options.messages : null;
        if (msgs && msgs.length > 0) {
          const sid = resolveSessionId(options, { fallback: spawnGate.sessionId || 'global' });
          const { fp, text: utext } = division.extractLastUser(msgs);
          if (fp) division.noteUserTurn(sid, fp, utext);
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
        spawnTickets: () => division.readSpawnTickets(DATA_ROOT, spawnGate.sessionId).remaining,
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
      ctx.tools.register(defineTool({
        name: 'maid_mode',
        description: '桌面端分工模式:读或切 solo(单格,默认)/duo(长1+助理1+女仆1)/team(长1+助理1+女仆4,全体<=6);切入 duo/team 默认开启待命只读锁(standby=true,物理禁子格写盘改码,仅做纸面分工),首次进团强制 standby=true(硬拒同次传 standby=false),大人下开工令后再单独调 maid_mode({ standby: false }) 解锁写盘(不消耗额外拉人票也不清空已占名册);不传 mode 与 standby 时只读;返回 ok/mode/standby/updatedAt/reason/spawnTickets/note',
        parameters: {
          mode: { type: 'string', description: 'solo / duo / team;不传且不传 standby=只读;切换后动态刷新生效' },
          standby: { type: 'boolean', description: '待命只读锁开关:切入 duo/team 默认 true(只读待命);大人下开工令后传 false 解锁子格写盘(不消耗拉人票也不清空 usedSlugs),solo 恒为 false' },
          reason: { type: 'string', description: '切换理由(可选,记账用)' },
          confirm: { type: 'boolean', description: '开团确认位:已获大人点名或提问同意后切到 duo/team 时传 true(仅作调用确认,不可替大人拍板)' },
          slots: { type: 'integer', description: '一次性拉人票张数(0~5):省略时按模式默认发放,solo 清零,仅复用现有格传 0' },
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
          const sid = resolveSessionId(context, { fallback: spawnGate.sessionId || 'global' });
          const preCur = division.readMode(DATA_ROOT);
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
              const st = division.setStandby(DATA_ROOT, args.standby);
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
                note: (st.standby ? '已开启待命只读锁(standby=true,禁子格写盘)' : '已解锁开工(standby=false,子格可按写域写盘)') + '(保留拉人票=' + tk.remaining + '张与已占名册)',
              });
            }
            const nextStandby = want === 'solo' ? false : (preCur.mode === 'solo' ? true : (hasStandbyArg ? args.standby : undefined));
            const st = division.writeMode(DATA_ROOT, want, args.reason || '', 'model', [], nextStandby);
            const wantSlots = want === 'solo'
              ? 0
              : (args.slots != null ? args.slots : (division.DEFAULT_SLOTS[want] ?? 0));
            spawnGate.resetSlugs();
            const tk = division.grantSpawnTickets(DATA_ROOT, wantSlots, args.reason || ('maid_mode ' + want), sid);
            LOGGER.info('maid_mode self-grant ' + want + ' confirm=' + String(args.confirm === true) + ' standby=' + String(st.standby) + ' slots=' + tk.remaining);
            emitPromptChange();
            return Promise.resolve({ ok: true, mode: st.mode, standby: st.standby, updatedAt: st.updatedAt, reason: st.reason, spawnTickets: tk.remaining, note: '已切到 ' + division.MODES[st.mode].label + '(已触发刷新;待命只读锁=' + (st.standby ? '开' : '关') + ';一次性拉人票=' + tk.remaining + '张)' });
          } catch (e) {
            const cur = division.readMode(DATA_ROOT);
            const tk = division.readSpawnTickets(DATA_ROOT, sid);
            return Promise.resolve({ ok: false, mode: want || cur.mode, standby: cur.standby, updatedAt: '', reason: '', spawnTickets: tk.remaining, note: String((e && e.message) || e) });
          }
        },
      }));
      ctx.tools.register(defineTool({
        name: 'maid_split',
        description: '分工判据闸：四判据（块数≥2／每块都改盘／串行明显更慢／写作用域不重叠）判「可以叫/不叫(hold)」；scopesA/B 给数组时实算前缀重叠（优先于 sameFile 兼容位），块数≥3 或现役≥4 走 team、其余走 duo。判据齐也只报可以叫，开团须大人点名。返回 verdict/mode/fails/note。',
        parameters: {
          blocks: { type: 'integer', description: '能切出的互不依赖的块数。' },
          allWrite: { type: 'boolean', description: '每块都要动手改盘吗。' },
          serialSlower: { type: 'boolean', description: '一个人串行做是否明显更慢。' },
          sameFile: { type: 'boolean', description: '是否有两块要写同一个文件；仅在未给 scopesA/B 时作兼容兜底。' },
          scopesA: { type: 'array', items: { type: 'string' }, description: 'A 块写作用域前缀列表(与 scopesB 比重叠)。' },
          scopesB: { type: 'array', items: { type: 'string' }, description: 'B 块写作用域前缀列表。' },
          members: { type: 'integer', description: '现役人数(含长)：块数≥3 或现役≥4 走 team，其余走 duo。' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              verdict: { type: 'string', required: true },
              mode: { type: 'string', required: true },
              fails: { type: 'array', items: { type: 'string' }, required: true },
              note: { type: 'string', required: true },
            },
          },
          render: (_args, value) => [{ type: 'text', text: 'maid_split｜' + value.verdict + ' → ' + value.mode + (value.fails.length ? '｜' + value.fails.join('；') : '') }],
        },
        execute(args) {
          const scopes = (Array.isArray(args.scopesA) || Array.isArray(args.scopesB))
            ? { a: Array.isArray(args.scopesA) ? args.scopesA : [], b: Array.isArray(args.scopesB) ? args.scopesB : [] }
            : null;
          const r = division.judge({ ...args, scopes, members: args.members });
          return Promise.resolve({ verdict: r.verdict, mode: r.mode, fails: r.fails, note: r.fails.length ? 'hold：判据不齐，先自己动手（违 ' + r.fails.length + ' 条）' : '三条判据齐，仍须大人点名才开团' });
        },
      }));
      LOGGER.info('分工工具已注册：maid_mode／maid_split');
    }
  } catch (e) { LOGGER.warn('分工工具注册失败：' + String((e && e.message) || e)); }

  try {
    if (typeof ctx.tools?.register === 'function') {
      ctx.tools.register(defineTool({
        name: 'maid_review',
        description: '任务级裁决（PR Review）：approved|changes_requested|pending；退回 notes 至少 1 条且带「文件:行号」。落 <DATA_ROOT>/state/reviews-<task>.jsonl，一行一轮；reviewer 默认「女仆长」。返回 ok/taskId/verdict/round/file/note。',
        parameters: {
          task_id: { type: 'string', description: '任务 id（宿主任务板 id）' },
          verdict: { type: 'string', description: 'approved / changes_requested / pending' },
          notes: { type: 'array', items: { type: 'string' }, description: '退回理由与判据读数；changes_requested 时至少 1 条且带 文件:行号' },
          reviewer: { type: 'string', description: '裁决人（默认「女仆长」）' },
        },
        output: {
          schema: {
            type: 'object', additionalProperties: false,
            properties: { ok: { type: 'boolean', required: true }, taskId: { type: 'string', required: true }, verdict: { type: 'string', required: true }, round: { type: 'number', required: true }, file: { type: 'string', required: true }, note: { type: 'string', required: true } },
          },
          render: (_a, v) => [{ type: 'text', text: 'maid_review｜' + v.taskId + ' → ' + v.verdict + '（第 ' + v.round + ' 轮）｜' + v.note }],
        },
        execute(args) {
          try {
            const row = review.record(DATA_ROOT, { taskId: String(args.task_id || ''), verdict: String(args.verdict || ''), notes: Array.isArray(args.notes) ? args.notes : [], reviewer: String(args.reviewer || '女仆长') });
            return Promise.resolve({ ok: true, taskId: row.taskId, verdict: row.verdict, round: row.round, file: 'state/reviews-' + row.taskId + '.jsonl', note: review.completeAllowed(DATA_ROOT, row.taskId).why });
          } catch (e) { return Promise.resolve({ ok: false, taskId: String(args.task_id || ''), verdict: String(args.verdict || ''), round: 0, file: '', note: String((e && e.message) || e) }); }
        },
      }));
      ctx.tools.register(defineTool({
        name: 'maid_change_scope',
        description: '改动卡：git show --stat 摘要＋声明写作用域命中/越界计数＋commit 号。commit 缺省 HEAD，repo 缺省当前工作目录；scopes 传声明前缀（文件或目录）。返回 ok/commit/files/hit/outOfScope/text。',
        parameters: {
          task_id: { type: 'string', description: '任务 id' },
          commit: { type: 'string', description: 'commit 短号或全号' },
          scopes: { type: 'array', items: { type: 'string' }, description: '声明的写作用域前缀；未声明的改动计入 outOfScope' },
          repo: { type: 'string', description: '仓路径（默认当前工作目录）' },
        },
        output: {
          schema: {
            type: 'object', additionalProperties: false,
            properties: { ok: { type: 'boolean', required: true }, commit: { type: 'string', required: true }, files: { type: 'number', required: true }, hit: { type: 'number', required: true }, outOfScope: { type: 'array', items: { type: 'string' }, required: true }, text: { type: 'string', required: true } },
          },
          render: (_a, v) => [{ type: 'text', text: v.text }],
        },
        async execute(args) {
          try {
            const cp = await import('node:child_process');
            const repo = String(args.repo || process.cwd());
            const commit = String(args.commit || 'HEAD');
            if (commit.startsWith('-') || !/^[0-9A-Za-z._/~^-]+$/.test(commit)) {
              return Promise.resolve({ ok: false, commit, files: 0, hit: 0, outOfScope: [], text: '改动卡失败：commit 只接受单个提交名' });
            }
            const stat = await new Promise((resolve, reject) => {
              cp.execFile('git', ['-C', repo, 'show', '--stat', '--oneline', '--no-renames', '--end-of-options', commit],
                { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 15000 },
                (err, out) => (err ? reject(err) : resolve(out)));
            });
            return Promise.resolve(review.changeCard({ taskId: String(args.task_id || ''), commit, statLines: stat.split('\n'), scopes: Array.isArray(args.scopes) ? args.scopes : [] }));
          } catch (e) { return Promise.resolve({ ok: false, commit: String(args.commit || ''), files: 0, hit: 0, outOfScope: [], text: '改动卡失败：' + String((e && e.message) || e) }); }
        },
      }));
      LOGGER.info('Review 工具已注册：maid_review／maid_change_scope');
    }
  } catch (e) { LOGGER.warn('Review 工具注册失败：' + String((e && e.message) || e)); }

  await registerToolFace(ctx, { LOGGER, DATA_ROOT, config });
  try {
    const offBridge = registerSessionBridge(ctx, { LOGGER });
    if (typeof ctx.effect === 'function' && typeof offBridge === 'function') ctx.effect(() => offBridge);
    LOGGER.info('会话互通已注册：session_list／session_send／session_read');
  } catch (e) { LOGGER.warn('会话互通挂载失败：' + String((e && e.message) || e)); }
  await _flow.apply(ctx);

  LOGGER.info('载入完成：组件 ' + COMPONENT_NAMES.length + ' 件｜辅助 ' + AUXILIARY_MODULES.length + ' 件｜模式 ' + divisionMode + '｜技能 ' + soloSkills + ' 件｜审计=' + RECORDER.file);
  RECORDER.note('载入完成 mode=' + divisionMode + ' 组件=' + COMPONENT_NAMES.join('/'));
}
