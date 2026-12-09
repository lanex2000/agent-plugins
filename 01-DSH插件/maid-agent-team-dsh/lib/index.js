/**
 * 做什么:maid-agent-team-dsh —— 桌面端入口(DSH单会话:女仆长一格，拉人走智能体团队)
 * 入口:COMPONENTS、COMPONENT_NAMES、AUXILIARY_MODULES、TOOLS_DIR、GATE_DIR、name、inject、apply
 * 判据:node --check；桩ctx载入无抛且工具面逐名不变(scratch里的load.mjs比对)；maid-lint满分
 * 变更:2026-11-04大人令「长不执行」:maid_mode/maid_split文案同步hold口径；
 * 2026-11-24 名册与任务板owner改软取(ctx.get):直接读ctx.roster/ctx.teamTasks在受限代理上会抛,名册因此长期写不进去
 * 2026-11-03 桌面优先重构:TUI档整段下线(窗格投递/叫格死闸/回件线/maid_probe)，组件 5 → 2 件(audit/procedure)；
 * 2026-11-27(C组):前置自检改由core/readiness.js从真实import闭包与RULE_SECTIONS派生，且先于日志/注册/注入。
 * 2026-11-28(Gemini 4 Neon): maid_mode切模式与人数闸改为运行期动态读取生效(判据:check-surface.mjs与check-section-owners.mjs)
 * 2026-12-01(Gemini 4 Neon): 对齐maid_mode动态刷新与maid_split分档阈值描述(判据:check-surface.mjs)
 * 2026-12-02(Gemini 4 Neon): 接入一次性拉人票(maid_mode confirm=true发slots张票,wireDesktopStrips与call-gate双向守门,起满自动回摘)
 * 2026-12-07(Gemini 4 Neon): spawnGate.reserve 复核 <=6 硬上限并从 division.json 回填 usedSlugs
 * 2026-12-08(Gemini 4 Neon): maid_mode 接入 standby 待命只读锁与无损解锁;同步修正 session-bridge 注释与注册日志
 * 2026-12-09(Gemini 4 Neon): P0 越权物理硬闸——挂 llm/stream 记用户消息指纹,硬拒 solo->duo/team 同次 standby=false 与 spawn 被拦同回合自助补票解锁
 * 工具面数量不在此写死，以check-surface的输出为准(2026-11-26 D-2)。
 * ⚠ 踩过:v0.3.0→0.3.1 不写ctx属性(曾致装配中止、legacy四工具未注册 ⇒ maid_report报unknown tool)；
 * 日志不许先于事实说「已注册」，否则注册抛错时会谎报
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SOLO_HEAD } from './core/text-blocks.js';
import { makeLogger, makeCallLogger } from './core/log.js';
import { touchedPath } from './core/call-gate.js';
import { defineTool } from './core/define-tool.js';
import { checkReadiness } from './core/readiness.js';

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
// 2026-11-26(D-1):budget/kernel/persona三条静态import会把兄弟_shared拉进模块图，
//   缺件时在apply之前就整条entry不激活、连ERROR都打不出；改为apply内dynamic import＋自检降级。
import * as _flow from './flow/index.js';
export { TOOLS_DIR, GATE_DIR };


/** 组件表:桌面档只剩两件——载入/门禁留痕(audit)与工序闸(procedure) */
export const COMPONENTS = [audit, procedure];
export const COMPONENT_NAMES = COMPONENTS.map((m) => m.NAME);

/** 生产路径上的辅助件:二者都真在链上，却都没有NAME导出，故与组件分列 */
export const AUXILIARY_MODULES = ['anchors', 'budget'];

/** 改件留痕台账目录。默认插件自身logs\；可用config.ledgerDir改道 */
let LEDGER_ROOT = null;

export const name = 'maid-agent-team-dsh';
export const inject = ['systemPrompt', 'tools'];

/** 组件注册表(模块级:宿主ctx是受限代理，赋未知属性会抛，故一律不写ctx属性) */
const REGISTRY = { components: null, log: null, calls: null, recorder: null };

let PKG_VERSION = '0.0.0';
try { PKG_VERSION = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8')).version ?? '0.0.0'; } catch { /* 可吞：读不到就用占位 */ }

/** 任务板owner集合:宿主不递roster时的名册兜底
 * 为什么用owner而不是自己猜:在办任务的归属方就是「现役格」，这是唯一可核的凭据 */
async function approvedOwners(ctx) {
  // 2026-11-24:宿主ctx是受限代理,未在inject声明的服务直接读会抛 ⇒ 一律软取(ctx.get)
  let tt = null;
  try { tt = typeof ctx.get === 'function' ? ctx.get('teamTasks') : ctx.teamTasks; } catch { tt = null; }
  const board = tt && typeof tt.list === 'function' ? tt.list : null;
  if (!board) return [];
  const rows = await board();
  // 2026-11-30(修):空任务板不再恒返 ['lead']——那会把members.json的人数历史冲成1人
  const set = new Set();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (r && typeof r.owner === 'string' && r.owner.trim()) set.add(r.owner.trim());
  }
  return [...set];
}

export async function apply(ctx, config = {}) {
  // 2026-11-27(C组):前置自检必须在建日志、注册工具、注入段之前——缺件时连load日志都不该出现，
  //   否则「半挂」会把缺件伪装成一次正常载入。依赖清单由lib真实import与RULE_SECTIONS现算，不硬编。
  const ready = await checkReadiness();
  if (!ready.ok) {
    const detail = ready.issues.map((i) => {
      if (i.kind === 'rule') return '规则段' + i.name + '缺' + i.path;
      return String(i.rel ?? i.path ?? '?') + ' ' + String(i.why ?? '缺件');
    });
    const msg = '[maid-agent-team-dsh] 前置依赖不全，整包不挂（技能/纪律/路由/工具均未注册）：'
      + detail.join('；') + '；修法见 README「前置依赖」';
    // 2026-11-27(C组):抛出让宿主把entry标成未激活;只return会让宿主认为装配成功、工具面却是空的(半挂)
    throw new Error(msg);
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

 // 审计行带仓库锚:只有「这次真动了某个件」才打锚，不拿cwd冒充
  const RECORDER = audit.makeRecorder(DATA_ROOT, () => { const p = touchedPath(); return p ? gitx.anchorOf(p) : null; });
  REGISTRY.recorder = RECORDER;
  LOGGER.info('载入：components=[' + COMPONENT_NAMES.join(', ') + ']（' + COMPONENT_NAMES.length + ' 件）｜辅助=[' + AUXILIARY_MODULES.join(', ') + ']（' + AUXILIARY_MODULES.length + ' 件）｜宿主=' + host.describe());
  RECORDER.load({ log: LOGGER.file });

  const components = { audit, procedure, log: LOGGER, recorder: RECORDER };
  REGISTRY.components = components;
  try { if (typeof ctx.provide === 'function') ctx.provide('maidComponents', components); } catch { /* 可吞：可选能力，不做依赖 */ }
  LOGGER.info('组件装配完成：注册表就绪（不写 ctx 属性）');

 // token水位测量(只测不调):挂llm/stream的sinkhole观察者，不改流、不拦工具
  const BUDGET = budget.mount(ctx, config?.budget || {});
  LOGGER.info('水位测量：' + (BUDGET.enabled ? '已挂（只记 usage）' : '未挂（' + BUDGET.reason + '）'));

  const ts = await import('./core/tool-strip.js');
  // 2026-12-07(Gemini 4 Neon): 抽出共享 countMembers 供 spawnGate.reserve 与装配闸统一复核 <=6 硬上限
  const countMembers = () => {
    try {
      const r = typeof ctx.get === 'function' ? ctx.get('roster') : ctx.roster;
      const live = r && typeof r.list === 'function' ? r.list() : null;
      if (Array.isArray(live) && live.length > 0) return live.length;
    } catch { /* 可吞:动态读roster失败回退文件 */ }
    return division.readMemberCount(DATA_ROOT);
  };
  // 2026-12-07(Gemini 4 Neon): 启动/加载时从持久化 division.json 回填 usedSlugs,防重启重名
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
    noteSession(sid) { this.sessionId = sid ? String(sid) : null },
    resetSlugs() {
      this.usedSlugs.length = 0;
      try { division.writeUsedSlugs(DATA_ROOT, []); } catch { /* 可吞:清空已占slug落盘失败不影响运行 */ }
    },
    reserve(toolName) {
      if (!ts.spawnGateEnabled()) {
        return { ok: true, consumed: false };
      }
      // 2026-12-07(Gemini 4 Neon): 即使 MAID_NEW_SLOT=1 或 MAID_GATE_REUSE=0,仍复核 countMembers() >= 6 硬上限
      const curMembers = countMembers();
      if (curMembers != null && Number(curMembers) >= division.MAX_MEMBERS) {
        return {
          ok: false,
          consumed: false,
          why: '已达硬上限(' + Number(curMembers) + '/' + division.MAX_MEMBERS + '人,含女仆长),即使 MAID_NEW_SLOT=1 或 MAID_GATE_REUSE=0 也不得超员新起',
        };
      }
      if (!ts.reuseGateEnabled() || ts.newSlotRequested()) {
        return { ok: true, consumed: false };
      }
      const res = division.consumeSpawnTicket(DATA_ROOT, this.sessionId);
      if (!res.consumed) {
        return { ok: false, consumed: false, why: '一次性拉人票已耗尽(剩余0张),严禁反复新起女仆;确需补格请先由大人点名并调maid_mode(confirm=true,slots=N)领票或置MAID_NEW_SLOT=1' };
      }
      try { LOGGER.info('拉人票扣减:tool=' + toolName + ' remaining=' + res.remaining + '/' + res.granted); } catch { /* 可吞:日志失败不影响扣票 */ }
      return { ok: true, consumed: true, remaining: res.remaining };
    },
    commit() {
      // 2026-12-07(Gemini 4 Neon): 落盘已占 slug 防重启撞名
      try { division.writeUsedSlugs(DATA_ROOT, this.usedSlugs); } catch { /* 可吞:回写已占slug失败不影响刷新 */ }
      try { ctx.emit?.('system-prompt/change'); } catch { /* 可吞:通知刷新失败不影响落盘 */ }
    },
    refund(toolName) {
      const next = division.refundSpawnTicket(DATA_ROOT, this.sessionId);
      try { LOGGER.info('拉人票退还(spawn失败):tool=' + toolName + ' remaining=' + next.remaining); } catch { /* 可吞:日志失败不影响退票 */ }
    },
  };

  wireSession(ctx, config, { LOGGER, RECORDER, CALLS, audit, procedure, DATA_ROOT,
    ledgerRoot: () => LEDGER_ROOT, spawnGate });

 // 常驻段(2026-11-26 D-1·长令):单格只注入solo、团队只注入分工段，两段互斥。
  //   先读mode再注入——旧顺序是solo无条件先落，读mode在后，互斥改不动。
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
        // 2026-12-06(Neon P1): 已经是对的形状就直接透传, 不做 splice/push/sort——
        // 无条件重排会打穿 Prefix Cache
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
    // 2026-12-09(Gemini 4 Neon): 只读透传观察 llm/stream 末条真实 user 消息指纹,不改 options 与 chunk,用于 P0 防同回合自助补票
    const offTurnAuth = ctx.on('llm/stream', (options, next) => {
      try {
        const msgs = options && Array.isArray(options.messages) ? options.messages : null;
        if (msgs && msgs.length > 0) {
          const sid = String(options?.sessionId || options?.session?.id || spawnGate.sessionId || 'global');
          const fp = division.extractLastUserFp(msgs);
          const utext = division.extractLastUserText(msgs);
          if (fp) division.noteUserTurn(sid, fp, utext);
        }
      } catch { /* 可吞:用户轮次指纹记录失败不拦流 */ }
      return typeof next === 'function' ? next() : undefined;
    });
    if (typeof ctx.effect === 'function' && typeof offTurnAuth === 'function') ctx.effect(() => offTurnAuth);
  }

 // 名册:写 <DATA_ROOT>/state/members.json，供人数闸与复用判定读取
 // 2026-11-20 大人令「复用优先」:名册是「现役还有谁」的唯一凭据，读不到就保留上次值
  let rosterWritten = '未写';
  try {
    let roster = null;
    try { roster = typeof ctx.get === 'function' ? ctx.get('roster') : ctx.roster; } catch { roster = null; }
    const names = roster && typeof roster.list === 'function' ? roster.list() : null;
    const count = Array.isArray(names) ? names.length : division.readMemberCount(DATA_ROOT);
    if (Array.isArray(names) && names.length > 0) {
      division.writeMembers(DATA_ROOT, names);
      rosterWritten = '已写 ' + names.length + ' 人';
    } else {
      // 宿主不递roster:按任务板owner集合补名册，否则人数闸永远读不到值、形同虚设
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

 // 装配闸:禁子代理 ＋ 一次性拉人票与人数闸(无票默认摘spawn,持票起满自动回摘,≥6硬封顶)
  try {
    if (typeof ts.wireDesktopStrips === 'function') {
      const gw = ts.wireDesktopStrips(ctx, {
        logger: LOGGER,
        record: (text) => { try { RECORDER.note(text); } catch { /* 可吞：打点失败不影响装配 */ } },
        // 2026-12-08: 装配闸读票也要带会话 id，否则绕开「票只认本会话」的限制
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

  // 2026-12-06(Neon P2): 原 agent/created 里摘搜索工具的钩子已删——该路在当前宿主必失败,
  // 每次建会话白跑一遍 try/catch;搜索工具面由 dsh-toolbox 的 search-guard 承担,不靠这里

  let soloSkills = 0;
  try { await _kernel.apply(ctx, config?.kernel ?? {}); soloSkills = _kernel.enumerateSkills().reduce((n, g) => n + g.names.length, 0); } catch (e) { LOGGER.warn('技能注册失败：' + String((e && e.message) || e)); }

 // 分工两件:切模式、判分工(失败见下段WARN，不在这里担保)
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
          const sid = String(context?.agent?.session?.id || context?.session?.id || context?.sessionId || spawnGate.sessionId || 'global');
          // 2026-12-09(Gemini 4 Neon): P0 越权硬闸(单一真源 division.checkMaidModeGate)——统一拦 spawn 被拦同回合自助授权与 solo->duo/team 同次 standby=false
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
            try { LOGGER.warn('maid_mode blocked ' + gateCheck.code + ' sid=' + sid + ' want=' + (want || '-') + ' standby=' + String(args.standby)); } catch { /* 可吞:日志失败不影响拦截 */ }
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
          if (!want) {
            // 2026-12-08(Gemini 4 Neon): 仅传 standby 时无损切换待命只读锁,不动拉人票也不清空 usedSlugs
            if (hasStandbyArg) {
              try {
                const st = division.setStandby(DATA_ROOT, args.standby);
                const tk = division.readSpawnTickets(DATA_ROOT);
                try { LOGGER.info('maid_mode standby=' + String(st.standby) + ' mode=' + st.mode); } catch { /* 可吞:日志失败不影响切换 */ }
                try { ctx.emit?.('system-prompt/change'); } catch { /* 可吞:通知刷新失败不影响落盘 */ }
                return Promise.resolve({
                  ok: true,
                  mode: st.mode,
                  standby: st.standby,
                  updatedAt: st.updatedAt || '',
                  reason: st.reason || '',
                  spawnTickets: tk.remaining,
                  note: (st.standby ? '已开启待命只读锁(standby=true,禁子格写盘)' : '已解锁开工(standby=false,子格可按写域写盘)') + '(保留拉人票=' + tk.remaining + '张与已占名册)',
                });
              } catch (e) {
                const cur = division.readMode(DATA_ROOT);
                const tk = division.readSpawnTickets(DATA_ROOT);
                return Promise.resolve({ ok: false, mode: cur.mode, standby: cur.standby, updatedAt: '', reason: '', spawnTickets: tk.remaining, note: String((e && e.message) || e) });
              }
            }
            const st = division.readMode(DATA_ROOT);
            const tk = division.readSpawnTickets(DATA_ROOT);
            return Promise.resolve({ ok: true, mode: st.mode, standby: st.standby, updatedAt: st.updatedAt || '', reason: st.reason || '', spawnTickets: tk.remaining, note: division.MODES[st.mode].label + '：' + division.MODES[st.mode].who + '（待命锁=' + (st.standby ? '开' : '关') + '，剩余拉人票 ' + tk.remaining + ' 张）' });
          }
          // 2026-11-29:开团须大人点名——只靠提示词不够，切duo/team必须带confirm
          if (want !== 'solo' && args.confirm !== true) {
            const cur = division.readMode(DATA_ROOT);
            const tk = division.readSpawnTickets(DATA_ROOT);
            return Promise.resolve({ ok: false, mode: want, standby: cur.standby, updatedAt: '', reason: '', spawnTickets: tk.remaining, note: '切到 ' + want + ' 须大人点名：带 confirm=true 才算授权，代码不替你开团' });
          }
          try {
            const cur = division.readMode(DATA_ROOT);
            // 2026-12-08(Gemini 4 Neon): 已在目标团队模式且仅解锁/切换 standby(未显式重发 slots)时,无损更新 standby,不消耗额外拉人票也不清空 usedSlugs
            if (cur.mode === want && want !== 'solo' && hasStandbyArg && args.slots == null) {
              const st = division.setStandby(DATA_ROOT, args.standby);
              const tk = division.readSpawnTickets(DATA_ROOT);
              try { LOGGER.info('maid_mode standby=' + String(st.standby) + ' mode=' + st.mode + ' keepSlots=' + tk.remaining); } catch { /* 可吞:日志失败不影响切换 */ }
              try { ctx.emit?.('system-prompt/change'); } catch { /* 可吞:通知刷新失败不影响落盘 */ }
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
            // 2026-11-29:工具面自己切的记by=model，注入段会标注「非大人点名」；日志同时留一行
            const nextStandby = want === 'solo' ? false : (cur.mode === 'solo' ? true : (hasStandbyArg ? args.standby : undefined));
            const st = division.writeMode(DATA_ROOT, want, args.reason || '', 'model', [], nextStandby);
            const wantSlots = want === 'solo'
              ? 0
              : (args.slots != null ? args.slots : (division.DEFAULT_SLOTS[want] ?? 0));
            spawnGate.resetSlugs();
            const tk = division.grantSpawnTickets(DATA_ROOT, wantSlots, args.reason || ('maid_mode ' + want), spawnGate.sessionId);
            try { LOGGER.info('maid_mode self-grant ' + want + ' confirm=' + String(args.confirm === true) + ' standby=' + String(st.standby) + ' slots=' + tk.remaining); } catch { /* 可吞:日志失败不影响切换 */ }
            try { ctx.emit?.('system-prompt/change'); } catch { /* 可吞:通知刷新失败不影响落盘 */ }
            return Promise.resolve({ ok: true, mode: st.mode, standby: st.standby, updatedAt: st.updatedAt, reason: st.reason, spawnTickets: tk.remaining, note: '已切到 ' + division.MODES[st.mode].label + '(已触发刷新;待命只读锁=' + (st.standby ? '开' : '关') + ';一次性拉人票=' + tk.remaining + '张)' });
          } catch (e) {
            const cur = division.readMode(DATA_ROOT);
            const tk = division.readSpawnTickets(DATA_ROOT);
            return Promise.resolve({ ok: false, mode: want, standby: cur.standby, updatedAt: '', reason: '', spawnTickets: tk.remaining, note: String((e && e.message) || e) });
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

 // Review落点 ＋ 改动卡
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
            // 2026-11-26:commit原样进argv，写--output=<路径>就能让git替它写盘，绕过执行守卫
            //   只收单个提交名，再用--end-of-options关掉选项解析
            if (commit.startsWith('-') || !/^[0-9A-Za-z._/~^-]+$/.test(commit)) {
              return Promise.resolve({ ok: false, commit, files: 0, hit: 0, outOfScope: [], text: '改动卡失败：commit 只接受单个提交名' });
            }
            // 2026-11-29:同步跑git会卡住宿主事件循环，换异步
            const stat = await new Promise((resolve, reject) => {
              cp.execFile('git', ['-C', repo, 'show', '--stat', '--oneline', '--no-renames', '--end-of-options', commit],
                { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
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
  // 2026-12-08(Gemini 4 Neon): 跨会话互通——走本机 dsh-inbox MCP,不走父子树那条
  try {
    const offBridge = registerSessionBridge(ctx, { LOGGER });
    // effect 会立刻执行回调并把返回值当卸载器;直接传卸载器等于当场注销三件工具
    if (typeof ctx.effect === 'function' && typeof offBridge === 'function') ctx.effect(() => offBridge);
    LOGGER.info('会话互通已注册：session_list／session_send／session_read');
  } catch (e) { LOGGER.warn('会话互通挂载失败：' + String((e && e.message) || e)); }
  await _flow.apply(ctx);

  LOGGER.info('载入完成：组件 ' + COMPONENT_NAMES.length + ' 件｜辅助 ' + AUXILIARY_MODULES.length + ' 件｜模式 ' + divisionMode + '｜技能 ' + soloSkills + ' 件｜审计=' + RECORDER.file);
  RECORDER.note('载入完成 mode=' + divisionMode + ' 组件=' + COMPONENT_NAMES.join('/'));
}
