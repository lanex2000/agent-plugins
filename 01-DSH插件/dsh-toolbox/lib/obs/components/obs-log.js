/**
 * 做什么:components/obs-log.js —— 观测日志组件(原dsh-obs-log，2026-10-27 并入dsh-obs)。
 * 入口:mountObsLog
 * 判据:与旧dsh-obs-log逐字一致——片名obs-YYYYMMDD.jsonl、；红＝用例FAIL或rc≠0
 * 键序ts,pid,tag,ev(及plugin/version/profileFromArgv/profileFromEnv/pane/cwd)、北京时间戳；
 * ⚠ 2026-10-28 校：`memoFile:true` **仍会按日换片**(写入器按filedDay校验，见`_shared/core/obs-writer.mjs`)，旧文「跨零点不换片」已作废；
 * 仅plugin字段为dsh-obs属预期
 * 变更:2026-10-28 样式梳理(task-28):补五段头与「可吞:」注释；行为未改
 * 2026-11-28(Gemini 4 Neon): 修正package.json跳3层路径,将SELF改为引用计数消除并发竞态,挂ctx.effect对称还原reg.get/register与定时器(判据:node check.mjs)
 * 2026-11-29(deepseek):自调用抑制改AsyncLocalStorage(计数在并发下会串);两处ctx.on的解绑函数收进cleanups
 * ⚠ 踩过:见文内带 ⚠ 的段落(逐条都在注释里)
 *
 * 记什么(五类，写进单一JSONL:<dir>/obs-<yyyymmdd>.jsonl，默认E:\Dev\DSH-Plugins\_logs):
 * ① plugin-load全部插件何时载入(internal/plugin事件面 + registry快照兜底)
 * ② skill-catalog技能目录快照(name/provider/source/description/modelInvocable)
 * ③ skill-register技能注册逐条
 * ④ skill-call / skill-result技能取用
 * ⑤ tool-call / tool-done工具调用(只记argKeys，不记参数值)
 *
 * 与旧件的关系:逻辑逐段照搬，只把写入器换成 _shared/core/obs-writer.mjs(单一真源，原 lib/obs/obs-writer.js 已删)
 * ⚠ memoFile:true仍要保留(省一次stat/exists)，但它**不再等于**「跨零点不换文件」:写入器现在缓存日片名的同时记住它算自哪一天，
 * 日期一变就重算(2026-10-28 跨零点实测过:00:01 曾落进昨日片，已修)。
 *
 * 设计要点(都是踩过的坑换来的):
 * · 不声明inject:观测层「缺服务」恰恰是最该记的事
 * · 自调用抑制:快照自己会调list()/get()，必须打标，否则日志自噬。
 * · 任何写失败都不许影响宿主(共享writer内已吞，且**有意**)。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeJsonlWriter, resolveRootCallId, runWithRootCallId, sanitizeFixHint } from '../../../../_shared/core/obs-writer.mjs'

/** 包名(自识别用):旧件与自身那条plugin-load都不用重复记。 */
const SELF_NAME = 'dsh-obs'
/** 日志tag沿用旧件名，历史日志仍可按tag串起来(判据①:tag段可辨识)。 */
// 2026-10-27 改:tag必须等于插件名。原名dsh-obs-log是合成前的旧包名，
// 留着会让看日志的人以为旧包还在跑(本日的验收就被它骗了一轮)
const TAG = SELF_NAME

const HERE = dirname(fileURLToPath(import.meta.url))
let VERSION = '0.0.0'
try { VERSION = JSON.parse(readFileSync(join(HERE, '..', '..', '..', 'package.json'), 'utf8')).version } catch { /* 可吞:版本读不到不影响观测 */ }

const LOG_DIR = process.env.DSH_OBS_LOG_DIR || join(HERE, '..', '..', '..', '..', '_logs')
/** 观测自身的调用(快照引发的list/get)不计入日志，避免自噬。
 *  2026-11-29:改AsyncLocalStorage——模块级计数在并发快照下会串，一个请求把别的请求也算成自调用
 */
const SELF_STORE = new AsyncLocalStorage()
const isSelf = () => SELF_STORE.getStore() === true
/** 等skills服务就绪的轮询参数(首次真实运行实测:服务晚于本插件apply)。 */
const SKILLS_POLL_MS = 50
const SKILLS_POLL_MAX = 100 // 合计约 5 s

/** 从argv取真正被引导的profile(DSH_PROFILE会被父shell污染，不可独用)。 */
function profileOfArgv(argv) {
  const i = Array.isArray(argv) ? argv.indexOf('--profile') : -1
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null
}

/** 技能摘要 → 可读的一行(用途＝description) */
function brief(s) {
  try {
    return {
      name: s?.name ?? null,
      provider: s?.provider ?? null,
      source: s?.source ?? null,
      description: typeof s?.description === 'string' ? s.description : null,
      modelInvocable: s?.invocation?.modelInvocable ?? null,
    }
  } catch {
    return { name: null, provider: null, source: null, description: null, modelInvocable: null }
  }
}

/**
 * 挂观测日志组件
 * @param {any} ctx cordis上下文
 * @param {{dir?: string, enabled?: boolean}} [config]
 */
export function mountObsLog(ctx, config = {}) {
  if (config.enabled === false) return
  const cleanups = []
  const runCleanups = () => { while (cleanups.length) { const fn = cleanups.pop(); try { fn() } catch { /* 可吞:卸载清理失败不阻断退出 */ } } }
  if (typeof ctx?.effect === 'function') ctx.effect(() => runCleanups)
  const writer = makeJsonlWriter({ dir: config.dir || LOG_DIR, prefix: 'obs', memoFile: true })
  // 键序与旧件逐字一致:ts, pid, tag, ev, ...
  const write = (obj) => writer({ pid: process.pid, tag: TAG, ...obj })

  write({
    ev: 'plugin-load',
    plugin: SELF_NAME,
    version: VERSION,
    // ⚠ 别直接用DSH_PROFILE:它会被父shell的环境变量污染(实测:跑 --profile headless却打出desktop)
    profileFromArgv: profileOfArgv(process.argv),
    profileFromEnv: process.env.DSH_PROFILE ?? null,
    pane: process.env.WEZTERM_PANE ?? null,
    cwd: process.cwd(),
  })

  // ── 技能面 ────────────────────────────────────────────────────────────────
  // ⚠ 时序坑:本组件不声明inject ⇒ apply可能跑在skills服务就绪之前，
  // 此时ctx.get('skills') 为null。对策:先记一笔，再轮询等就绪(就绪即挂)
  const wireSkills = (reg, attempt) => {
    write({ ev: 'skills-service-ready', attempt, waitedMs: attempt * SKILLS_POLL_MS, hasRegister: typeof reg.register === 'function', hasList: typeof reg.list === 'function', hasGet: typeof reg.get === 'function' })
    const step = (name0, fn) => { try { return fn() } catch (e) { write({ ev: 'wire-failed', step: name0, error: String(e?.message ?? e) }); return undefined } }

    // ② 目录快照(最要紧，先做；不依赖任何包装)
    const snapshot = (why) => step('snapshot', () => SELF_STORE.run(true, () =>
      Promise.resolve()
        .then(() => (typeof reg.list === 'function' ? reg.list() : []))
        .then((items) => { write({ ev: 'skill-catalog', why, count: items.length, skills: items.map(brief) }) })
        .catch((e) => { write({ ev: 'skill-catalog-failed', why, error: String(e?.message ?? e) }) })))
    // ④ 取用:包get()(模型skill与人类命令都走它)
    step('wrap-get', () => { const restore = wrap(reg, 'get', write, (args) => ({ skill: args?.[0] ?? null }), (ret) => ({ found: ret !== undefined && ret !== null, description: typeof ret?.description === 'string' ? ret.description : null })); if (restore) cleanups.push(restore) })
    // ③ 注册:包register()(须早于provider；漏了也有快照兜底)
    step('wrap-register', () => {
      const rawRegister = reg.register
      if (typeof rawRegister !== 'function') return undefined
      const wrappedRegister = function wrappedRegister(skill) {
        if (!isSelf()) write({ ev: 'skill-register', ...brief(skill), contentChars: typeof skill?.content === 'string' ? skill.content.length : null, path: skill?.path ?? null })
        return rawRegister.apply(this, arguments)
      }
      reg.register = wrappedRegister
      cleanups.push(() => { if (reg.register === wrappedRegister) reg.register = rawRegister })
      return undefined
    })
    step('provide', () => { if (typeof ctx.provide === 'function') ctx.provide('dshObsLog', { snapshot }) })

    // 可吞:观测层旁路(快照/服务获取)失败不阻断主流程，由内层写事件兜底
    const soon = (fn) => {
      try {
        if (typeof ctx.setTimeout === 'function') {
          const h = ctx.setTimeout(fn, 0)
          if (typeof h === 'function') cleanups.push(h)
          else if (h) { if (typeof h.unref === 'function') h.unref(); cleanups.push(() => clearTimeout(h)) }
          return
        }
      } catch { /* 可吞:退回原生setTimeout */ }
      const t = setTimeout(fn, 0)
      if (t && typeof t.unref === 'function') t.unref()
      cleanups.push(() => clearTimeout(t))
    }
    soon(() => { try { void snapshot('after-compose') } catch (e) { write({ ev: 'snapshot-schedule-failed', error: String(e?.message ?? e) }) } })
  }

  let attempt = 0
  const probe = () => (typeof ctx.get === 'function' ? ctx.get('skills') : null)
  let first = null
  try { first = probe() } catch (e) { write({ ev: 'probe-failed', error: String(e?.message ?? e) }) }
  if (first) {
    wireSkills(first, 0)
  } else {
    write({ ev: 'skills-service-missing', attempt: 0, note: '尚未就绪；将按 ' + SKILLS_POLL_MS + 'ms 轮询等待（最多 ' + SKILLS_POLL_MAX + ' 次）' })
    const timer = setInterval(() => {
      // ⚠ 回调整体包住:这里任何异常都会变成未捕获异常、杀掉宿主进程
      try {
        attempt += 1
        const reg = probe()
        if (reg) { clearInterval(timer); wireSkills(reg, attempt); return }
        if (attempt >= SKILLS_POLL_MAX) {
          // 2026-10-28(P1):观测层定时器清理失败不得静默(数据会继续按旧节拍写)
          clearInterval(timer)
          write({ ev: 'skills-service-absent-final', attempts: attempt, waitedMs: attempt * SKILLS_POLL_MS, hint: '宿主始终未挂 skills 服务 ⇒ 本次没有任何技能可被观测' })
        }
      // 可吞:观测层旁路(快照/服务获取)失败不阻断主流程，由内层写事件兜底
      } catch (e) {
        clearInterval(timer)
        write({ ev: 'poll-failed', attempt, error: String(e?.message ?? e) })
      }
    }, SKILLS_POLL_MS)
    if (timer && typeof timer.unref === 'function') timer.unref()
    cleanups.push(() => clearInterval(timer))
  }

  // ── 插件面:internal/plugin事件面 + registry快照兜底 ──────────────────────
  const pluginSeen = new Set()
  const pluginNameOf = (fiber) => {
    try { if (typeof fiber?.name === 'string' && fiber.name) return fiber.name } catch { /* 可吞：getter 抛错按未知处理 */ }
    try { const cb = fiber?.callback; if (typeof cb?.name === 'string' && cb.name) return cb.name } catch { /* 可吞：同上 */ }
    return 'unknown'
  }
  const logPluginLoad = (fiber, why) => {
    try {
      const plugin = pluginNameOf(fiber)
      const uid = fiber?.uid ?? null
      const key = plugin + '#' + String(uid)
      if (pluginSeen.has(key)) return
      pluginSeen.add(key)
      if (plugin === SELF_NAME) return // 自己那条已在上面记过(避免重复)
      write({
        ev: 'plugin-load',
        plugin,
        why,
        uid,
        state: fiber?.state ?? null,
        hasConfig: fiber?.config !== undefined && fiber?.config !== null,
        profileFromArgv: profileOfArgv(process.argv),
        pane: process.env.WEZTERM_PANE ?? null,
      })
    } catch (e) {
      write({ ev: 'plugin-load-failed', why, error: String(e?.message ?? e) })
    }
  }
  if (typeof ctx.on === 'function') {
    try {
      const offPlugin = ctx.on('internal/plugin', (fiber) => logPluginLoad(fiber, 'internal/plugin'))
      if (typeof offPlugin === 'function') cleanups.push(offPlugin)
    } catch (e) {
      write({ ev: 'wire-failed', step: 'plugin-load-hook', error: String(e?.message ?? e) })
    }
  }
  const snapshotPlugins = (why) => {
    try {
      const values = ctx?.registry?.values
      const rows = []
      if (typeof values === 'function') for (const fiber of values.call(ctx.registry)) rows.push(fiber)
      for (const fiber of rows) logPluginLoad(fiber, why)
      // ⚠ 2026-10-28 实测:原写法 /#.*\$/ 里的 \$ 是「字面美元符」⇒ 永不匹配，索引字段永远带 #uid尾巴(3/3 输入全红)
      write({ ev: 'plugin-index', why, count: pluginSeen.size, plugins: [...pluginSeen].map((k) => k.replace(/#.*$/, '')) })
    } catch (e) {
      write({ ev: 'plugin-index-failed', why, error: String(e?.message ?? e) })
    }
  }
  for (const [delay, why] of [[300, 'snapshot-300ms'], [2000, 'snapshot-2s']]) {
    try {
      const t = setTimeout(() => snapshotPlugins(why), delay)
      if (t && typeof t.unref === 'function') t.unref()
      cleanups.push(() => clearTimeout(t))
    } catch (e) {
      write({ ev: 'plugin-index-failed', why, error: String(e?.message ?? e) })
    }
  }

  // ── 工具面(只记argKeys，不记值；串联 rootCallId、shortCircuit 与 fixHint) ──
  const detectShortCircuit = (res) => {
    try {
      if (!res || typeof res !== 'object') return false
      if (res.cached === true && res.unchanged === true) return true
      if (res.value && typeof res.value === 'object' && res.value.cached === true && res.value.unchanged === true) return true
      if (Array.isArray(res.content)) {
        return res.content.some((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.includes('[read-cache 重复读短路]'))
      }
      return false
    } catch { return false }
  }
  const extractFixHintTag = (res, err) => {
    try {
      if (err && typeof err === 'object' && err.fixHint) return sanitizeFixHint(err.fixHint)
      if (err && typeof err?.message === 'string') {
        const m = /\[fixHint\]\s*([^\r\n]+)/.exec(err.message)
        if (m && m[1]) return sanitizeFixHint(m[1])
      }
      if (!res || typeof res !== 'object') return null
      if (typeof res.fixHint === 'string') return sanitizeFixHint(res.fixHint)
      if (res.value && typeof res.value === 'object' && res.value.cached === true && typeof res.value.hint === 'string') {
        return sanitizeFixHint(res.value.hint)
      }
      if (Array.isArray(res.content)) {
        for (const b of res.content) {
          if (b && b.type === 'text' && typeof b.text === 'string') {
            const m = /\[fixHint\]\s*([^\r\n]+)/.exec(b.text)
            if (m && m[1]) return sanitizeFixHint(m[1])
          }
        }
      }
      return null
    } catch { return null }
  }

  if (typeof ctx.on === 'function') {
    try {
      const offTools = ctx.on('tools/execute', async (exec, next) => {
        if (isSelf()) return next()
        const tool = exec?.name ?? exec?.tool?.name ?? 'unknown'
        const t0 = Date.now()
        const isSkillTool = /^skill/i.test(String(tool))
        const rootCallId = resolveRootCallId(exec)
        const isInner = exec?.parent !== undefined && exec?.parent !== null
        write({
          ev: 'tool-call',
          tool,
          skillTool: isSkillTool,
          argKeys: Object.keys(exec?.arguments ?? {}).slice(0, 8),
          ...(rootCallId ? { rootCallId } : {}),
          ...(isInner ? { inner: true } : {}),
        })
        try {
          const res = await runWithRootCallId(rootCallId, () => next())
          const shortCircuit = detectShortCircuit(res)
          const fixHint = extractFixHintTag(res, null)
          // 可吞:此处catch内已write一条tool-done(含ok=false语义)，本身即留痕
          write({
            ev: 'tool-done',
            tool,
            skillTool: isSkillTool,
            ms: Date.now() - t0,
            ok: true,
            ...(rootCallId ? { rootCallId } : {}),
            ...(shortCircuit ? { shortCircuit: true } : {}),
            ...(fixHint ? { fixHint } : {}),
          })
          return res
        // 可吞:观测层旁路(快照/服务获取)失败不阻断主流程，由内层写事件兜底
        } catch (e) {
          const fixHint = extractFixHintTag(null, e)
          write({
            ev: 'tool-done',
            tool,
            skillTool: isSkillTool,
            ms: Date.now() - t0,
            ok: false,
            error: String(e?.message ?? e),
            ...(rootCallId ? { rootCallId } : {}),
            ...(fixHint ? { fixHint } : {}),
          })
          throw e
        }
      })
      if (typeof offTools === 'function') cleanups.push(offTools)
    } catch (e) {
      write({ ev: 'hook-failed', where: 'tools/execute', error: String(e?.message ?? e) })
    }
    try {
      const offPost = ctx.on('tools/post-execute', async (exec, result, next) => {
        const out = typeof next === 'function' ? await next() : { kind: 'accept' }
        try {
          const shortCircuit = detectShortCircuit(out)
          const fixHint = extractFixHintTag(out, null)
          if (shortCircuit || fixHint) {
            const tool = exec?.name ?? exec?.tool?.name ?? 'unknown'
            const rootCallId = resolveRootCallId(exec)
            write({
              ev: 'tool-post',
              tool,
              ...(rootCallId ? { rootCallId } : {}),
              ...(shortCircuit ? { shortCircuit: true } : {}),
              ...(fixHint ? { fixHint } : {}),
            })
          }
        } catch { /* 可吞:观测层post-execute提取失败不阻断返回 */ }
        return out
      })
      if (typeof offPost === 'function') cleanups.push(offPost)
    } catch (e) {
      write({ ev: 'hook-failed', where: 'tools/post-execute', error: String(e?.message ?? e) })
    }
  }
}

/** 包一个对象上的方法:入口记skill-call，出口记skill-result。
 * ⚠ 回调只返回载荷(不含ev)——ev一律由本函数设，避免展开覆盖。 */
function wrap(obj, method, write, onIn, onOut) {
  const raw = obj?.[method]
  if (typeof raw !== 'function') return
  const safeMeta = (fn, arg) => {
    try {
      const r = fn(arg)
      return r && typeof r === 'object' ? r : {}
    } catch {
      return {}
    }
  }
  const wrapped = function wrapped(...args) {
    if (isSelf()) return raw.apply(this, args)
    write({ ev: 'skill-call', method, ...safeMeta(onIn, args) })
    const ret = raw.apply(this, args)
    if (ret && typeof ret.then === 'function') {
      return ret.then((v) => { write({ ev: 'skill-result', method, ...safeMeta(onOut, v) }); return v },
        (e) => { write({ ev: 'skill-result', method, ok: false, error: String(e?.message ?? e) }); throw e })
    }
    write({ ev: 'skill-result', method, ...safeMeta(onOut, ret) })
    return ret
  }
  obj[method] = wrapped
  return () => { if (obj[method] === wrapped) obj[method] = raw }
}
