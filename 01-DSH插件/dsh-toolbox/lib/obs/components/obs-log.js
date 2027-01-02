/**
 * 做什么:components/obs-log.js —— 观测日志组件(原dsh-obs-log，2026-10-27 并入dsh-obs)。
 * 入口:mountObsLog
 * 判据:片名 obs-YYYYMMDD.jsonl、键序 ts/pid/tag/ev 及北京时间戳;`memoFile:true` 仍按日换片(写入器按 filedDay+filedDir 校验);仅 plugin 字段为 dsh-obs 属预期
 * 变更:2027-01-02(女仆1 霓·群青): tool-call/tool-done 补 argsHash(键序归一稳定JSON sha256 前16位, 不记明文值)与 callId/turnKey; 不加 durationMs(tool-done 已有 ms); 不改现有字段语义
 * 变更:2026-12-16(Gemini 4 Neon): 写入器改复用 _shared/core/obs-writer.mjs;自调用抑制改 AsyncLocalStorage 并发安全;卸载置 disposed 标志并统一回收 ctx.on/reg.get/register/定时器;error 字段凭据脱敏与限长;wrap 补同步异常 skill-result 补记;支持 read-cache 旁路 Symbol 元数据避免污染 res.value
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
import { hashStableJson } from '../../../../_shared/core/stable-json.mjs'

// === 常量与日志目录 ===
/** 包名(自识别用):旧件与自身那条plugin-load都不用重复记。 */
const SELF_NAME = 'dsh-obs'
const TAG = SELF_NAME
/** read-cache 短路旁路元数据符号(避免向 res.value 注入未声明字段触发 INVALID_TOOL_OUTPUT) */
const READ_CACHE_META = Symbol.for('dsh.readCache.meta')

const HERE = dirname(fileURLToPath(import.meta.url))
let VERSION = '0.0.0'
try { VERSION = JSON.parse(readFileSync(join(HERE, '..', '..', '..', 'package.json'), 'utf8')).version } catch { /* 可吞:版本读不到不影响观测 */ }

const LOG_DIR = process.env.DSH_OBS_LOG_DIR || join(HERE, '..', '..', '..', '..', '_logs')
const SELF_STORE = new AsyncLocalStorage()
const isSelf = () => SELF_STORE.getStore() === true
const SKILLS_POLL_MS = 50
const SKILLS_POLL_MAX = 100 // 合计约 5 s
const MAX_ERROR_CHARS = 400

// === 脱敏与摘要工具函数 ===
const SECRET_KEY_RE_SRC = 'authorization|set-cookie|cookie|x-api-key|client[_-]?secret|private[_-]?key|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|token|password|passwd|secret'
const RE_SECRET_JSON = new RegExp(`(["'])(${SECRET_KEY_RE_SRC})\\1\\s*:\\s*(["'])((?:\\\\.|(?!\\3).)*)\\3`, 'gi')
const RE_SECRET_KV = new RegExp(`\\b(${SECRET_KEY_RE_SRC})\\s*([=:])\\s*([^\\s,&;"']+)`, 'gi')

/** argsHash: 键序归一后的参数哈希(sha256 前16位, 不含明文值); 走共享 stable-json, 不吞异常 */
function argsHashOf(args) {
  return hashStableJson(args ?? {}, 16)
}
/** callId: 工具调用 id(照 repeat-guard keyOf 口径: exec.callId ?? exec.id ?? exec._callId); 暂不抽共享, 仅 obs-log 这里一份 */
function callIdOf(exec) {
  return String(exec?.callId ?? exec?.id ?? exec?._callId ?? '').trim()
}
/** turnKey: 用户轮标识(照 normalizeExec: _turnId||turnId||agent.turnId||(inner?rootCallId:'')); 暂不抽共享 */
function turnKeyOf(exec, rootCallId) {
  const isInner = exec?.parent !== undefined && exec?.parent !== null
  return String(exec?._turnId || exec?.turnId || exec?.agent?.turnId || (isInner ? rootCallId : '') || '').trim()
}
/** 脱敏并截断错误文本，防止 Bearer/API Key/超长 stdout 写入明文 JSONL */
function sanitizeError(e, maxLen = MAX_ERROR_CHARS) {
  const raw = String(e?.message ?? e ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(RE_SECRET_JSON, '$1$2$1:$3[REDACTED]$3')
    .replace(RE_SECRET_KV, '$1$2[REDACTED]')
    .replace(/([?&](?:key|api_key|apikey|token|access_token|secret)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/\b(?:sk-|ghp_|AIza)[A-Za-z0-9._~-]+/g, '[REDACTED]')
    .trim()
  if (raw.length <= maxLen) return raw
  return raw.slice(0, maxLen) + '…'
}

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

// === 观测挂载与钩子埋点 ===
/**
 * 挂观测日志组件
 * @param {any} ctx cordis上下文
 * @param {{dir?: string, enabled?: boolean}} [config]
 */
export function mountObsLog(ctx, config = {}) {
  if (config.enabled === false) return
  let disposed = false
  const isDisposed = () => disposed
  const cleanups = []
  const runCleanups = () => {
    disposed = true
    try { pluginSeen.clear() } catch { /* 可吞 */ }
    while (cleanups.length) {
      const fn = cleanups.pop()
      try { fn() } catch { /* 可吞:卸载清理失败不阻断退出 */ }
    }
  }
  if (typeof ctx?.effect === 'function') ctx.effect(() => runCleanups)
  const writer = makeJsonlWriter({ dir: config.dir || LOG_DIR, prefix: 'obs', memoFile: true })
  // 键序与旧件逐字一致:ts, pid, tag, ev, ...
  const write = (obj) => {
    if (disposed) return
    writer({ pid: process.pid, tag: TAG, ...obj })
  }

  write({
    ev: 'plugin-load',
    plugin: SELF_NAME,
    version: VERSION,
    profileFromArgv: profileOfArgv(process.argv),
    profileFromEnv: process.env.DSH_PROFILE ?? null,
    pane: process.env.WEZTERM_PANE ?? null,
    cwd: process.cwd(),
  })

  // ── 技能面 ────────────────────────────────────────────────────────────────
  const wireSkills = (reg, attempt) => {
    if (disposed) return
    write({ ev: 'skills-service-ready', attempt, waitedMs: attempt * SKILLS_POLL_MS, hasRegister: typeof reg.register === 'function', hasList: typeof reg.list === 'function', hasGet: typeof reg.get === 'function' })
    const step = (name0, fn) => { try { return fn() } catch (e) { write({ ev: 'wire-failed', step: name0, error: sanitizeError(e) }); return undefined } }

    // ② 目录快照(最要紧，先做；不依赖任何包装)
    const snapshot = (why) => step('snapshot', () => SELF_STORE.run(true, () =>
      Promise.resolve()
        .then(() => (typeof reg.list === 'function' ? reg.list() : []))
        .then((items) => { write({ ev: 'skill-catalog', why, count: items.length, skills: items.map(brief) }) })
        .catch((e) => { write({ ev: 'skill-catalog-failed', why, error: sanitizeError(e) }) })))
    // ④ 取用:包get()(模型skill与人类命令都走它)
    step('wrap-get', () => { const restore = wrap(reg, 'get', write, (args) => ({ skill: args?.[0] ?? null }), (ret) => ({ found: ret !== undefined && ret !== null, description: typeof ret?.description === 'string' ? ret.description : null }), isDisposed); if (restore) cleanups.push(restore) })
    // ③ 注册:包register()(须早于provider；漏了也有快照兜底)
    step('wrap-register', () => {
      const rawRegister = reg.register
      if (typeof rawRegister !== 'function') return undefined
      const wrappedRegister = function wrappedRegister(skill) {
        if (!disposed && !isSelf()) write({ ev: 'skill-register', ...brief(skill), contentChars: typeof skill?.content === 'string' ? skill.content.length : null, path: skill?.path ?? null })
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
    soon(() => { try { void snapshot('after-compose') } catch (e) { write({ ev: 'snapshot-schedule-failed', error: sanitizeError(e) }) } })
  }

  let attempt = 0
  const probe = () => (typeof ctx.get === 'function' ? ctx.get('skills') : null)
  let first = null
  try { first = probe() } catch (e) { write({ ev: 'probe-failed', error: sanitizeError(e) }) }
  if (first) {
    wireSkills(first, 0)
  } else {
    write({ ev: 'skills-service-missing', attempt: 0, note: '尚未就绪；将按 ' + SKILLS_POLL_MS + 'ms 轮询等待（最多 ' + SKILLS_POLL_MAX + ' 次）' })
    const timer = setInterval(() => {
      try {
        if (disposed) { clearInterval(timer); return }
        attempt += 1
        const reg = probe()
        if (reg) { clearInterval(timer); wireSkills(reg, attempt); return }
        if (attempt >= SKILLS_POLL_MAX) {
          clearInterval(timer)
          write({ ev: 'skills-service-absent-final', attempts: attempt, waitedMs: attempt * SKILLS_POLL_MS, hint: '宿主始终未挂 skills 服务 ⇒ 本次没有任何技能可被观测' })
        }
      } catch (e) {
        clearInterval(timer)
        write({ ev: 'poll-failed', attempt, error: sanitizeError(e) })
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
      if (plugin === SELF_NAME) return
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
      write({ ev: 'plugin-load-failed', why, error: sanitizeError(e) })
    }
  }
  if (typeof ctx.on === 'function') {
    try {
      const offPlugin = ctx.on('internal/plugin', (fiber) => logPluginLoad(fiber, 'internal/plugin'))
      if (typeof offPlugin === 'function') cleanups.push(offPlugin)
    } catch (e) {
      write({ ev: 'wire-failed', step: 'plugin-load-hook', error: sanitizeError(e) })
    }
  }
  const snapshotPlugins = (why) => {
    try {
      const values = ctx?.registry?.values
      const rows = []
      if (typeof values === 'function') for (const fiber of values.call(ctx.registry)) rows.push(fiber)
      for (const fiber of rows) logPluginLoad(fiber, why)
      write({ ev: 'plugin-index', why, count: pluginSeen.size, plugins: [...pluginSeen].map((k) => k.replace(/#.*$/, '')) })
    } catch (e) {
      write({ ev: 'plugin-index-failed', why, error: sanitizeError(e) })
    }
  }
  for (const [delay, why] of [[300, 'snapshot-300ms'], [2000, 'snapshot-2s']]) {
    try {
      const t = setTimeout(() => snapshotPlugins(why), delay)
      if (t && typeof t.unref === 'function') t.unref()
      cleanups.push(() => clearTimeout(t))
    } catch (e) {
      write({ ev: 'plugin-index-failed', why, error: sanitizeError(e) })
    }
  }

  // ── 工具面(只记argKeys，不记值；串联 rootCallId、shortCircuit 与 fixHint) ──
  const detectShortCircuit = (res) => {
    try {
      if (!res || typeof res !== 'object') return false
      const meta = res[READ_CACHE_META]
      if (meta && meta.cached === true && meta.unchanged === true) return true
      if (res.cached === true && res.unchanged === true) return true
      if (res.value && typeof res.value === 'object' && res.value.cached === true && res.value.unchanged === true) return true
      if (Array.isArray(res.content)) {
        return res.content.some((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.includes('[read-cache重复读短路]'))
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
      const meta = res[READ_CACHE_META]
      if (meta && meta.cached === true && typeof meta.hint === 'string') return sanitizeFixHint(meta.hint)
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
        if (disposed || isSelf()) return next()
        const tool = exec?.name ?? exec?.tool?.name ?? 'unknown'
        const t0 = Date.now()
        const isSkillTool = /^skill/i.test(String(tool))
        const rootCallId = resolveRootCallId(exec)
        const isInner = exec?.parent !== undefined && exec?.parent !== null
        const argsHash = argsHashOf(exec?.arguments)
        const callId = callIdOf(exec)
        const turnKey = turnKeyOf(exec, rootCallId)
        write({
          ev: 'tool-call',
          tool,
          skillTool: isSkillTool,
          argKeys: Object.keys(exec?.arguments ?? {}).slice(0, 8),
          ...(argsHash ? { argsHash } : {}),
          ...(callId ? { callId } : {}),
          ...(turnKey ? { turnKey } : {}),
          ...(rootCallId ? { rootCallId } : {}),
          ...(isInner ? { inner: true } : {}),
        })
        try {
          const res = await runWithRootCallId(rootCallId, () => next())
          const shortCircuit = detectShortCircuit(res)
          const fixHint = extractFixHintTag(res, null)
          write({
            ev: 'tool-done',
            tool,
            skillTool: isSkillTool,
            ms: Date.now() - t0,
            ok: true,
            ...(argsHash ? { argsHash } : {}),
            ...(callId ? { callId } : {}),
            ...(turnKey ? { turnKey } : {}),
            ...(rootCallId ? { rootCallId } : {}),
            ...(shortCircuit ? { shortCircuit: true } : {}),
            ...(fixHint ? { fixHint } : {}),
          })
          return res
        } catch (e) {
          const fixHint = extractFixHintTag(null, e)
          write({
            ev: 'tool-done',
            tool,
            skillTool: isSkillTool,
            ms: Date.now() - t0,
            ok: false,
            error: sanitizeError(e),
            ...(argsHash ? { argsHash } : {}),
            ...(callId ? { callId } : {}),
            ...(turnKey ? { turnKey } : {}),
            ...(rootCallId ? { rootCallId } : {}),
            ...(fixHint ? { fixHint } : {}),
          })
          throw e
        }
      })
      if (typeof offTools === 'function') cleanups.push(offTools)
    } catch (e) {
      write({ ev: 'hook-failed', where: 'tools/execute', error: sanitizeError(e) })
    }
    try {
      const offPost = ctx.on('tools/post-execute', async (exec, result, next) => {
        const out = typeof next === 'function' ? await next() : { kind: 'accept' }
        if (disposed) return out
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
      write({ ev: 'hook-failed', where: 'tools/post-execute', error: sanitizeError(e) })
    }
  }
}

// === 方法包装辅助函数 ===
/** 包一个对象上的方法:入口记skill-call，出口记skill-result。
 * ⚠ 回调只返回载荷(不含ev)——ev一律由本函数设，避免展开覆盖。 */
function wrap(obj, method, write, onIn, onOut, isDisposed) {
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
    if ((typeof isDisposed === 'function' && isDisposed()) || isSelf()) return raw.apply(this, args)
    write({ ev: 'skill-call', method, ...safeMeta(onIn, args) })
    let ret
    try {
      ret = raw.apply(this, args)
    } catch (e) {
      write({ ev: 'skill-result', method, ok: false, error: sanitizeError(e) })
      throw e
    }
    if (ret && typeof ret.then === 'function') {
      return ret.then((v) => { write({ ev: 'skill-result', method, ...safeMeta(onOut, v) }); return v },
        (e) => { write({ ev: 'skill-result', method, ok: false, error: sanitizeError(e) }); throw e })
    }
    write({ ev: 'skill-result', method, ...safeMeta(onOut, ret) })
    return ret
  }
  obj[method] = wrapped
  return () => { if (obj[method] === wrapped) obj[method] = raw }
}
