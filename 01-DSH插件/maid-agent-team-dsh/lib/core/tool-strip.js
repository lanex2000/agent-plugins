/**
 * tool-strip.js —— 装配边界的工具摘除(2026-10-27 自legacy.js切出 · task-63 第 2 批)
 *
 * 做什么:纯函数——stripSubagentTools摘子代理类、stripSpawnTool摘spawn(人数闸)；提问不再摘，原生ask_user_question照常给模型
 * 入口:SUBAGENT_TOOL_NAMES/noSubagentGateEnabled/noSearchGateEnabled/spawnGateEnabled/reuseGateEnabled/newSlotRequested/stripSubagentTools/stripSearchTools/stripSpawnTool/wireDesktopStrips
 * 为什么单独成件:两者都是「吃assembly返回新assembly」的纯变换、零业务耦合，混在legacy里既难单独验，也容易被顺手改成「静默放行」
 * 判据:纯函数直测(命中给浅拷贝、未命中返回原对象引用)＋ node -e "import('./lib/index.js')"；红＝浅拷贝/原引用语义或index导入失败
 * 变更:2026-10-28 第二次全面更新:补齐五段头(行为未改)
 * 2026-11-28(Gemini 4 Neon): wireDesktopStrips接入stripAskTool消除双提问工具并挂ctx.effect清理(判据:node --check)
 * 变更:2026-12-01 大人令:复用优先落成真闸——现役>1且未置MAID_NEW_SLOT=1即摘spawn(判据:三样本n=1/n=2/n=2+flag)
 * 变更:2026-12-03(大人令): 撤掉「摘ask_user_question」这一刀，原生提问工具回到工具面(判据:node --check)
 * 变更:2026-12-03(大人令): 装配边界摘搜索类工具(glob/grep等),模型面只剩dsh_find;开关MAID_GATE_NOSEARCH=0(判据:node --check与装配桩测)
 * 变更:2026-12-02(Gemini 4 Neon): 接入一次性拉人票(spawnTickets>0才放行,归零自动回摘;保留MAID_NEW_SLOT=1应急逃生与n>=6硬封顶)
 * 变更:2026-12-14: 修P0-2死码——ensureSearchRestricted不再等after<before,每次装配无条件幂等调用,成功才记完成;restrict dispose仍入ctx.effect
 * 变更:2026-12-12(小Neon DSH-C): restrictSearchTools 幂等单次调用并挂 dispose 入 ctx.effect；root 平面同步摘除通用子代理工具
 * 变更:2026-12-17(Gemini 4 Neon): v10 P0-5 restrictSearchTools 摘除宿主 glob/grep 前先检查 t.definitions() 是否存在 dsh_find，缺失则暂不摘除并记告警防死锁
 * ⚠ 2026-10-27 实测:两个strip都是**未命中即原样返回**(零行为分叉)，别改成总是拷贝——
 * 宿主会拿引用比对新旧，恒拷贝等于「装配每次都被改过」
 * ⚠ 踩过:两个strip未命中必须原样返回；改成恒拷贝会让宿主认为「装配每次都被改过」(引用比对)
 */
/** 摘名工具集的唯一实现:未命中即原样返回(零行为分叉)，命中才返回浅拷贝 */
function stripByNames(assembly, names) {
  if (assembly === null || typeof assembly !== 'object' || !Array.isArray(assembly.tools)) return assembly;
  if (!assembly.tools.some((tool) => tool !== null && tool !== undefined && names.includes(tool.name))) return assembly;
  return Object.assign({}, assembly, {
    tools: assembly.tools.filter((tool) => !(tool !== null && tool !== undefined && names.includes(tool.name))),
  });
}

/**
 * 禁开子代理(**2026-10-07 · 大人令 · 硬 · 永久 · 全格**):与摘工具同一手法，在请求装配边界
 * 摘掉子代理类工具——`subagent`/`subagent_check`/`subagent_fork`/`workflow`/`ralph`
 * 缘起:女仆长绕开链路(长不直发女仆、下发经助理)私自起并行子代理去干女仆团的活
 * ⇒ 既另造编外通道，又在子代理侧重述一遍已有语境(＝重复产物)
 * **无逃生阀**:确需放开，改此处代码(不走config)
 */
export const SUBAGENT_TOOL_NAMES = ['subagent', 'subagent_check', 'subagent_fork', 'workflow', 'ralph'];

/**
 * 搜索类工具(2026-12-03 大人令「各种禁用的搜索方式连工具一起禁」):装配边界直接摘掉,
 * 模型连名字都看不到,只剩dsh_find与宿主read/write
 * 与dsh-toolbox的search-guard分工:那边拦调用并给替代写法,这边让它根本不出现在工具面
 */
const SEARCH_TOOL_NAMES = ['glob', 'grep', 'ops_glob', 'ops_grep', 'search_files', 'find_files', 'grep_search', 'file_search'];

/** 开关:桌面档摘搜索类工具(默认开；MAID_GATE_NOSEARCH=0 关) */
export function noSearchGateEnabled() {
  return String(process.env.MAID_GATE_NOSEARCH ?? '') !== '0';
}

/** 摘掉搜索类工具(glob/grep等),留dsh_find */
export function stripSearchTools(assembly) {
  return stripByNames(assembly, SEARCH_TOOL_NAMES);
}

/** 人数闸要摘的那件(2026-10-29 task-32:全体 ≤6 的机制落点) */
const SPAWN_TOOL_NAME = 'spawn_teammate';

/** 开关:桌面档禁子代理(默认开；MAID_GATE_NOSUBAGENT=0 关) */
export function noSubagentGateEnabled() {
  return String(process.env.MAID_GATE_NOSUBAGENT ?? '') !== '0';
}

/** 开关:桌面档人数闸(默认开；MAID_GATE_MAX6=0 关) */
export function spawnGateEnabled() {
  return String(process.env.MAID_GATE_MAX6 ?? '') !== '0';
}

/**
 * 复用优先闸(2026-12-01 大人令「复用优先只写在注释里，直接修」)：现役>1人时摘掉spawn
 * 为什么:2026-12-01 实测一次拉四格,旧闸只看人数≥6,四块未触上限 ⇒ 零拦截
 * 逃生口:确要新起置MAID_NEW_SLOT=1;整闸关闭置MAID_GATE_REUSE=0
 */
export function reuseGateEnabled() {
  return String(process.env.MAID_GATE_REUSE ?? '') !== '0';
}

/** 是否显式要求新起一格 */
export function newSlotRequested() {
  return String(process.env.MAID_NEW_SLOT ?? '') === '1';
}
/**
 * 用宿主`tools.restrict`把搜索类全局工具从本方工具面摘掉(2026-12-03 大人令;2026-12-02 Gemini 4 Neon清spaceCJK)
 * 为什么不用装配钩子:实测`system-prompt/assemble`的`assembly.tools`不含宿主工具,
 * 钩子日志「无改动」而`glob`/`grep`仍在工具表 ⇒ 只有`tools.restrict`真改可见面
 * 只提交真实存在的名字:`restrict`遇未知名字会整体失败
 * 2026-12-17(Gemini 4 Neon): 摘除前先确认 t.definitions() 中真实存在 dsh_find，缺失时暂不摘除并告警，防无搜索工具死锁
 */
export function restrictSearchTools(ctx, logger = console) {
  if (!noSearchGateEnabled()) return { ok: false, why: 'MAID_GATE_NOSEARCH=0' };
  let t = null;
  try { t = typeof ctx?.get === 'function' ? (ctx.get('tools') || ctx?.tools) : ctx?.tools; } catch { t = ctx?.tools; }
  if (!t || typeof t.restrict !== 'function') return { ok: false, why: 'tools.restrict 不可用' };
  let present = [];
  try {
    if (typeof t.definitions !== 'function') {
      logger?.warn?.('[maid-agent-team-dsh] restrictSearchTools: tools.definitions 不可用，无法确认 dsh_find 存在，暂不摘除宿主 glob/grep');
      return { ok: false, why: 'no-dsh-find' };
    }
    const defs = t.definitions();
    const hasDshFind = Array.isArray(defs) && defs.some((d) => d?.name === 'dsh_find');
    if (!hasDshFind) {
      logger?.warn?.('[maid-agent-team-dsh] restrictSearchTools: 工具面未见 dsh_find，暂不摘除宿主 glob/grep 防搜索死锁');
      return { ok: false, why: 'no-dsh-find' };
    }
    const names = new Set(SEARCH_TOOL_NAMES);
    present = defs.map((d) => d?.name).filter((n) => names.has(n));
  } catch (e) {
    logger?.warn?.('[maid-agent-team-dsh] restrictSearchTools: 读取 tools.definitions 失败，暂不摘除宿主搜索工具：' + String((e && e.message) || e));
    return { ok: false, why: 'no-dsh-find' };
  }
  if (present.length === 0) present = SEARCH_TOOL_NAMES.filter((n) => n === 'glob' || n === 'grep');
  try {
    const dispose = t.restrict({ deny: present });
    return { ok: true, deny: present, dispose };
  } catch (e) {
    return { ok: false, why: String((e && e.message) || e) };
  }
}

/** 摘掉子代理类工具 */
export function stripSubagentTools(assembly) {
  return stripByNames(assembly, SUBAGENT_TOOL_NAMES);
}

/**
 * 人数闸(2026-10-29 task-32)：现役 ≥6 时把`spawn_teammate`从工具面摘掉
 * 为什么摘工具而不是「拒调用」:插件拿不到宿主spawn的调用权(deskassist同款约束)，
 * 但装配边界能改工具面——模型看不到该工具就不会起人，与禁子代理同一手法
 * 判据要能桩测:count由调用方注入(provider)，未知(null)⇒ 摘不动、不误拦
 */
export function stripSpawnTool(assembly) {
  return stripByNames(assembly, [SPAWN_TOOL_NAME]);
}

/**
 * 桌面档装配闸(2026-10-29 task-32 · 大人令「让女仆遵守对应纪律」)
 * 背景：上面两个strip一直只在TUI分支挂(index.js里`if (IS_TUI) legacy.apply(...)`)，
 * 桌面档压根没经过装配钩子 ⇒ 「禁子代理」在桌面只是纸面纪律(TUI的toolface也不挂这里)
 * 做法：在**桌面档**单独挂一条`system-prompt/assemble`钩子，只做纯变换：
 * ①禁子代理(剥subagent、subagent_* 系、workflow、ralph，root 与 agent 平面均生效)；
 * ②禁搜索类(glob/grep等)并幂等单次调用 tools.restrict；
 * ③人数闸/拉人票(root 与 agent 平面均按拉人票与现役 ≥6 剥 spawn_teammate)
 * @param {object} ctx宿主ctx(要ctx.on)
 * @param {{logger?:object, record?:Function, countMembers?:Function}} opts
 * countMembers:返回现役人数(含lead)；返null/undefined/抛错 ⇒ 视为未知，不摘spawn
 * @returns {{wired:boolean, why?:string}}
 */
export function wireDesktopStrips(ctx, opts = {}) {
  const logger = opts.logger || console;
  const record = typeof opts.record === 'function' ? opts.record : () => {};
  const countMembers = typeof opts.countMembers === 'function' ? opts.countMembers : () => null;
  const spawnTickets = typeof opts.spawnTickets === 'function' ? opts.spawnTickets : () => 0;
  if (!ctx || typeof ctx.on !== 'function') return { wired: false, why: 'ctx.on 不可用' };
  const seen = new Set();
  const note = (text) => {
    if (seen.has(text)) return;
    seen.add(text);
    logger.info?.('[maid-agent-team-dsh] 装配闸：' + text);
    try { record('装配闸：' + text); } catch { /* 可吞：打点失败不挡装配 */ }
  };
  let searchRestricted = false;
  let restrictDispose = null;
  let warnedNoDshFind = false;
  const ensureSearchRestricted = () => {
    if (searchRestricted || !noSearchGateEnabled()) return;
    try {
      const r = restrictSearchTools(ctx, warnedNoDshFind ? null : logger);
      // 仅在restrict真成功后才记单次完成;失败留待下次装配重试(否则tools尚未就绪会永久静默失效)
      if (r && r.ok) {
        searchRestricted = true;
        if (typeof r.dispose === 'function') restrictDispose = r.dispose;
      } else if (r && r.why === 'no-dsh-find') {
        warnedNoDshFind = true;
      }
    } catch { /* 可吞:宿主restrict不可用时不阻断装配 */ }
  };
  const dispose = ctx.on('system-prompt/assemble', async function (assembly, context, next) {
    const assembled = typeof next === 'function' ? await next() : assembly;
    // 2026-12-14: 宿主工具不在assembly.tools内(实测无glob/grep),不能等after<before才restrict;无条件幂等调用一次
    ensureSearchRestricted();
    const scope = context !== null && typeof context === 'object' ? context.scope : undefined;
    let out = assembled;
    const steps = [];
    const isRootScope = (scope === undefined || scope === null);
    if (noSubagentGateEnabled()) {
      const before = Array.isArray(out && out.tools) ? out.tools.length : 0;
      out = stripSubagentTools(out);
      const after = Array.isArray(out && out.tools) ? out.tools.length : 0;
      if (after < before) steps.push('摘子代理 ' + (before - after) + ' 件');
    }
    // 2026-12-17(Gemini 4 Neon): 仅在 searchRestricted 确认 dsh_find 存在且已 restrict 后才摘 assembly.tools 搜索工具，防无 dsh_find 死锁
    if (noSearchGateEnabled() && searchRestricted) {
      const before = Array.isArray(out && out.tools) ? out.tools.length : 0;
      out = stripSearchTools(out);
      const after = Array.isArray(out && out.tools) ? out.tools.length : 0;
      if (after < before) {
        steps.push('摘搜索工具 ' + (before - after) + ' 件(只留dsh_find)');
      }
    }
    if (spawnGateEnabled()) {
      let n = null;
      try { n = countMembers(); } catch { n = null; }
      let tickets = 0;
      try { tickets = Math.max(0, Number(spawnTickets(context) || 0)); } catch { tickets = 0; }
      const allowByTicket = tickets > 0;
      const allowByEnv = newSlotRequested();
      // 2026-12-02(Gemini 4 Neon):默认全摘spawn_teammate(不信任滞后名册);仅持一次性拉人票(tickets>0)或显式置MAID_NEW_SLOT=1放行,仍受n>=6硬封顶
      if (reuseGateEnabled() && !allowByEnv && !allowByTicket) {
        const before = Array.isArray(out && out.tools) ? out.tools.length : 0;
        out = stripSpawnTool(out);
        const after = Array.isArray(out && out.tools) ? out.tools.length : 0;
        if (after < before) steps.push('默认禁新起(拉人票0) ⇒ 摘 spawn_teammate(现役名册' + (n == null ? '未知' : Number(n) + '人') + ';开团走maid_mode confirm=true领票或置MAID_NEW_SLOT=1)');
      } else if (n != null && Number(n) >= 6) {
        const before = Array.isArray(out && out.tools) ? out.tools.length : 0;
        out = stripSpawnTool(out);
        const after = Array.isArray(out && out.tools) ? out.tools.length : 0;
        if (after < before) steps.push('现役' + Number(n) + '人 ⇒ 摘 spawn_teammate(已达上限)');
      } else if (allowByTicket) {
        steps.push('持一次性拉人票' + tickets + '张(spawn放行,起满自动回摘)');
      } else if (allowByEnv) {
        steps.push('MAID_NEW_SLOT=1(spawn应急放行)');
      } else if (n != null) {
        steps.push('现役' + Number(n) + '人(<6,spawn保留)');
      } else {
        steps.push('人数未知(spawn保留,不误拦)');
      }
    }
    note('已挂 scope=' + (isRootScope ? 'root' : 'agent') + '｜' + (steps.join('；') || '无改动'));
    return out;
  });
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      if (typeof dispose === 'function') { try { dispose(); } catch { /* 可吞 */ } }
      if (typeof restrictDispose === 'function') {
        try { restrictDispose(); } catch { /* 可吞 */ }
        restrictDispose = null;
      }
    });
  }
  note('已挂(桌面档:禁子代理/人数闸)');
  return { wired: true };
}
