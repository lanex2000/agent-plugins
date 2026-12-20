/**
 * 做什么:人设面——桌面单套人设、名号色层与BMPT段(2026-11-23由sister-mode-dsh并入本包)
 * 入口:resolveSister、resolvePost、assignName、formatLabel、resolveRole、PERSONA_RULES、name、inject、apply
 * (`PERSONA_RULES`是 2026-10-29 补进本行的:代码里一直有`export { PERSONA_RULES }`,头部漏写)
 * 判据:node --check本文件；红＝node --check失败或注册导出缺项
 * 变更:2026-10-28 样式梳理(task-28):补五段头与「可吞:」注释；行为未改
 * 变更:2026-11-23并入maid-agent-team-dsh;人设真源迁到本包`docs/persona/sisters-persona.md`,生成件persona.js/bmpt-rules.js
 * 2026-11-28(Gemini 4 Neon): 消除systemPrompt.assemble双跑与卸载泄漏,push后按order排序(判据:check-surface.mjs)
 * 2026-12-01(Gemini 4 Neon): bmpt-rules order调为PERSONA_ORDER+3，避开solo(1)与maid-division(2)双撞号
 * 2026-12-07(Gemini 4 Neon): currentModel按sessionId隔离限容Map,syncSisterSections命中即透传保KV缓存,清全角句号
 * 2026-12-12: __sisterModePatched 改为记录包装实例状态(卸载必清自身标记、失活可重包);仅在明确观测到 deepseek 模型时追加 DEEPSEEK_THINKING_LINE
 * 2026-12-14: 修桌面端子格语态卡漂移——按context.agent经subagents.namesOf动态识别slug,子格取各自voiceCardFor与本窗名册标签;主格solo/team及识别不出一律回落原head/headSolo逻辑(判据:scripts/persona-role-stub.cases.mjs)
 * 2026-12-17(Gemini 4 Neon): v10 兼容 context.scope 对象形态;移除顶层 detectRole() 全进程冻结并按会话/parentSessionId 统一固化 nameSetIndex 传给主/子格;Cordis 钩子改 { prepend: true } 并加事件防重入标记
 * ⚠ 踩过:见文内带 ⚠ 的段落(逐条都在注释里)
 */
/**
 * sister-mode-dsh — 姐妹人设插件(服务端)
 *
 * 人设单一来源:本包`docs/persona/sisters-persona.md`；运行时副本是生成件`lib/persona/persona.js`与`bmpt-rules.js`
 * 改人设先改文档，再跑`scripts/gen-persona.mjs --write`，随后`--check`与`scripts/verify-sister-persona.mjs`
 * 手动锁定(优先级:环境变量 > 文件 > auto):
 * - 环境变量DSH_TUI_SISTER=auto|s(`e`已停用：代码按`s`处理并记一条弃用日志，见resolveSister)
 * - 文件 ~/.dsh/sister-mode.json：{ "mode": "auto" | "s" }(写`e`同样按s处理)
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { PERSONA_RULES, MODE_SYNERGY, CHAIN_RULES, SCENE_ENGINEERING, NAME_COLOR_RULES, MAID_PERSONA, VOICE_LAYER, LANGUAGE_LINE } from './persona.js'
import { BMPT_RULES } from './bmpt-rules.js'
import { DSH_HOME } from '../../../_shared/core/dsh-paths.mjs'
import { bjTimestamp } from '../../../_shared/core/obs-writer.mjs'
import { resolveSessionId, resolveParentSessionId } from '../../../_shared/core/session-id.mjs'
import { DATA_ROOT } from '../core/paths.js'
import * as division from '../modules/division.js'
import { resolvePost, assignName, formatLabel, resolveRole, ROLE_VOICE_CARDS, voiceCardFor, rosterForWindow } from './naming.js'

const STATE_FILE = join(DSH_HOME, 'sister-mode.json')
// 诊断日志:默认关闭，设DSH_TUI_SISTER_DEBUG=1才写 ~/.dsh/sister-mode.log
const LOG_FILE = join(DSH_HOME, 'sister-mode.log')

const PERSONA_ORDER = 0
const BMPT_PRESET_ID = 'bmpt'
const BMPT_SECTION_NAME = 'bmpt-rules'
const DEEPSEEK_THINKING_LINE = '推理(DeepSeek模型补丁):内部思考用英文电报体短语(中间工具步≤3行,禁成段展开与复述),正文仍用简体中文'
/** 按 ctx 维度记录事件监听防重入/防重复注册状态 */
const CTX_EVENT_STATE = new WeakMap()
/** 2026-12-17(Gemini 4 Neon): 按异步上下文隔离 system-prompt/assemble 防重入，避免主/子格并发装配互相吞人设 */
const IN_EVENT = new AsyncLocalStorage()

function logLine(line) {
  if (process.env.DSH_TUI_SISTER_DEBUG !== '1') return
  try {
    appendFileSync(LOG_FILE, `${bjTimestamp()} ${line}\n`, 'utf8')
  } catch { /* 可吞：诊断日志失败不阻塞 */ }
}

function buildPersona(modelId = '') {
  const isDeepSeek = typeof modelId === 'string' && modelId.toLowerCase().includes('deepseek')
  return [
    MAID_PERSONA,
    '',
    PERSONA_RULES,
    '',
    MODE_SYNERGY,
    '',
    CHAIN_RULES,
    '',
    SCENE_ENGINEERING,
    '',
    VOICE_LAYER,
    '',
    NAME_COLOR_RULES,
    '',
    LANGUAGE_LINE,
    ...(isDeepSeek ? ['', DEEPSEEK_THINKING_LINE] : []),
  ].join('\n')
}

function loadOverride() {
  try {
    const data = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
    return data.mode === 'e' || data.mode === 's' ? data.mode : 'auto'
  } catch (e) {
    if (!e || e.code !== 'ENOENT') console.warn('[sister-mode] 档位状态读取失败，回 auto：', e && e.message)
    return 'auto'
  }
}

function saveOverride(mode) {
  try {
    mkdirSync(DSH_HOME, { recursive: true })
    writeFileSync(STATE_FILE, JSON.stringify({ mode }, null, 2))
  } catch (e) { // 可吞：持久化失败不阻塞本次切换；但必须留痕
    console.warn('[Sister-Mode-DSH] 档位保存失败（本次切换仍生效，重启后会回 auto）：', e && e.message)
  }
}

const SISTERS = {
  s: { id: 's', label: '女仆', model: 'flash' },
}

/** 解析当前姐妹：手动锁定优先，否则按模型自动联动 */
export function resolveSister(modelId, override) {
  const ov = override === undefined ? loadOverride() : override
  const raw = String(process.env.DSH_TUI_SISTER || ov || 'auto').toLowerCase()
  if (raw === 'e') logLine('[Sister-Mode-DSH] DSH_TUI_SISTER=e 已弃用（与 s 同源·按 s 处理）')
  const mode = raw === 'e' ? 's' : raw
  if (!SISTERS[mode] && mode !== 'auto') logLine('[Sister-Mode-DSH] 未知档位 "' + mode + '" ⇒ 按 s（女仆）处理；合法值：auto|s')
  const s = SISTERS[mode] || SISTERS.s
  return { ...s, persona: buildPersona(modelId) }
}

export { resolvePost, assignName, formatLabel, resolveRole, ROLE_VOICE_CARDS, voiceCardFor }
let APPLY_COUNT = 0

const TEAMMATE_SLUG_RE = /^(?:assistant|support|maid[1-9]\d*)$/

/** 统一提取当前活跃 Agent 对象(兼容 context.agent 与宿主对象形态 context.scope) */
function resolveAgent(context) {
  return context?.agent ?? (context?.scope && typeof context.scope === 'object' ? context.scope : null)
}

/** 归一化子格slug:namesOf可能给嵌套路径,只认末段;主格lead/head与陌生名返null,回落原head逻辑 */
function normalizeTeammateSlug(value) {
  if (typeof value !== 'string') return null
  let raw = value.trim().toLowerCase()
  if (!raw) return null
  const cut = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf(':'))
  if (cut >= 0) raw = raw.slice(cut + 1)
  return TEAMMATE_SLUG_RE.test(raw) ? raw : null
}

/** 桌面端context.agent/context.scope是活跃Agent,其名册名在subagents.namesOf(agent).self;字段兜底供离线桩/旧宿主 */
function detectTeammateSlug(context, subagents) {
  const agent = resolveAgent(context)
  if (agent && subagents && typeof subagents.namesOf === 'function') {
    try {
      const names = subagents.namesOf(agent)
      const self = names && typeof names.self === 'string' ? names.self : ''
      const slug = normalizeTeammateSlug(self)
      if (slug) return slug
      if (self === 'lead') return null
    } catch { /* 可吞:非活跃Agent或离线桩取不到名册名时,退回上下文字段识别 */ }
  }
  for (const holder of [context, context?.scope, agent, agent?.options]) {
    if (!holder || typeof holder !== 'object') continue
    for (const key of ['slug', 'agentSlug', 'role', 'agentRole', 'name', 'agentName']) {
      const slug = normalizeTeammateSlug(holder[key])
      if (slug) return slug
    }
  }
  return null
}

/** 子格roleLine=本窗名册标签+该slug专属语态卡;maid5+/support走支援线 */
function buildTeammateRoleLine(slug, rosterInput = {}) {
  let label = ''
  for (const row of rosterForWindow(rosterInput)) {
    if (row && row.slug === slug) { label = row.label; break }
  }
  if (!label) {
    const m = /^maid([1-9]\d*)$/.exec(slug)
    if (slug === 'support') label = '支援'
    else if (m && Number(m[1]) > 4) label = '支援' + String(Number(m[1]) - 4)
  }
  if (!label) return ''
  return '【本格职分】' + label + '(' + slug + ')\n【职分语态卡】' + voiceCardFor(slug)
}

/** Cordis插件名(loader诊断用) */
export const name = 'sister-mode-dsh'

/** 需要systemPrompt服务来替换persona段 */
export const inject = ['systemPrompt']

export function apply(ctx, config = {}) {
  APPLY_COUNT += 1
  const applyNo = APPLY_COUNT
  const dataRoot = config?.dataRoot || DATA_ROOT
  logLine('[Sister-Mode-DSH] apply#' + String(applyNo))

  const service = {
    resolve: resolveSister,
    set(mode) {
      const next = mode === 'e' || mode === 's' ? mode : 'auto'
      saveOverride(next)
      ctx.emit('system-prompt/change')
      return resolveSister(undefined, next)
    },
    getState() {
      return { override: loadOverride() }
    },
  }
  ctx.provide('sisterMode', service)

  // 按 sessionId 隔离已观测到的会话模型(限容 Map),防 deepseek-flash 摘要调用串扰非 DeepSeek 主会话
  const MAX_SESSION_MODELS = 200
  const DEFAULT_SESSION_KEY = '__default__'
  const sessionModels = new Map()
  function resolveSessionKey(context) {
    const scopeFallback = (typeof context?.scope === 'string' && context.scope.length > 0)
      ? context.scope
      : DEFAULT_SESSION_KEY
    return resolveSessionId(context, { fallback: scopeFallback })
  }
  function rememberSessionModel(sessionKey, modelId) {
    if (sessionModels.has(sessionKey)) sessionModels.delete(sessionKey)
    sessionModels.set(sessionKey, modelId)
    while (sessionModels.size > MAX_SESSION_MODELS) {
      const oldest = sessionModels.keys().next().value
      if (oldest === undefined) break
      sessionModels.delete(oldest)
    }
  }
  function inOrderAt(sections, idx) {
    const cur = sections[idx]?.order ?? 0
    const prevOk = idx === 0 || (sections[idx - 1]?.order ?? 0) <= cur
    const nextOk = idx === sections.length - 1 || cur <= (sections[idx + 1]?.order ?? 0)
    return prevOk && nextOk
  }

  // persona段白名单:只清已知persona段及本件BMPT段,避免误清其他插件段
  const PERSONA_SECTION_NAMES = new Set([
    'persona',
    'sister-persona',
    'deployment:persona-prefix',
    'deployment:persona-suffix',
    BMPT_SECTION_NAME,
  ])

  function readAgentPreset(context) {
    try {
      const agent = resolveAgent(context)
      const session = agent?.session ?? context?.session
      if (session == null) return undefined
      const projections = ctx.get('sessionProjections')
      if (typeof projections?.stateOf !== 'function') return undefined
      return projections.stateOf(session, 'agentPreset')
    } catch {
      return undefined
    }
  }

  // 原地把assembly.sections里的persona换成当前姐妹
  function syncSisterSections(assembly, context) {
    if (assembly === null || typeof assembly !== 'object' || !Array.isArray(assembly.sections)) {
      logLine('[Sister-Mode-DSH] assemble 形状异常（无 sections 数组）⇒ 本次不改写，人设段可能缺失：' + (assembly === null ? 'null' : typeof assembly))
      return assembly
    }
    const agent = resolveAgent(context)
    const sessionKey = resolveSessionKey(context)
    const modelId = agent?.options?.model ?? assembly?.model
    if (typeof modelId === 'string' && modelId.length > 0) rememberSessionModel(sessionKey, modelId)
    // 仅在明确观测到 deepseek 模型时才追加 DEEPSEEK_THINKING_LINE,避免未知模型首轮误拼后次轮前缀翻转
    const observedModel = sessionModels.get(sessionKey) ?? ''
    const sister = service.resolve(observedModel)
    let subagents = null
    try { subagents = typeof ctx.get === 'function' ? ctx.get('subagents') : ctx.subagents } catch { subagents = null /* 可吞:子格名册服务不可用就按主格原逻辑 */ }
    const teammateSlug = detectTeammateSlug(context, subagents)
    const parentSid = resolveParentSessionId(context)
    let modeSid = sessionKey
    if (parentSid) {
      if (teammateSlug) {
        modeSid = parentSid
      } else {
        try {
          const parentSt = division.readMode(dataRoot, parentSid)
          if (parentSt && parentSt.mode !== 'solo') modeSid = parentSid
        } catch { /* 可吞:父会话读取失败沿用本会话 */ }
      }
    }
    let setIndex
    try {
      let modeSt = division.readMode(dataRoot, modeSid)
      if (modeSt && modeSt.mode !== 'solo' && modeSt.nameSetIndex == null) {
        modeSt = division.ensureNameSetIndex(dataRoot, modeSid)
      }
      if (modeSt && Number.isInteger(modeSt.nameSetIndex) && modeSt.nameSetIndex >= 0) {
        setIndex = modeSt.nameSetIndex
      }
    } catch { /* 可吞:division状态读取失败时按 sessionId 稳定派生 */ }
    const nameInput = { setIndex, sessionId: modeSid }
    const sessionRole = resolveRole({ paneId: null, paneIds: [], override: process.env.DSH_MAID_ROLE || '', ...nameInput })
    const sessionVoiceCard = voiceCardFor(sessionRole.role)
    const paneMeta = sessionRole.count > 0 ? ('｜启动时窗格数' + sessionRole.count) : ''
    const sessionRoleLine = '【本格职分】' + sessionRole.label + '(' + sessionRole.role + paneMeta + ')\n【职分语态卡】' + sessionVoiceCard
    const teammateLine = teammateSlug ? buildTeammateRoleLine(teammateSlug, nameInput) : ''
    const isSolo = assembly.sections.some((x) => x?.name === 'maid-agent-team:solo')
    const soloCard = sessionRole.role === 'head' ? voiceCardFor('headSolo') : sessionVoiceCard
    const roleLine = teammateLine || (isSolo
      ? '【本格职分】' + sessionRole.label + '(' + sessionRole.role + ')\n【职分语态卡】' + soloCard
      : sessionRoleLine)
    const wantPersonaText = sister.persona + (roleLine ? ('\n' + roleLine) : '')
    const wantBmpt = readAgentPreset(context) === BMPT_PRESET_ID
    // 2026-12-20: P2-0.3 静态 bmpt-rules 排到动态段(maid-agent-team:solo order1 / maid-division order2)之前, 消除每轮前缀抖动; persona 紧随其后
    const wantBmptOrder = PERSONA_ORDER - 0.5
    const wantPersonaOrder = PERSONA_ORDER + 0.25
    // 注意: 原来 persona 在 order0 且 bmpt 在 order3

    // sister-persona/bmpt-rules 已在目标位置且内容一致时直接原样透传,保 KV Prefix Cache
    let personaCount = 0
    let personaIdx = -1
    let bmptCount = 0
    let bmptIdx = -1
    let hasStale = false
    for (let i = 0; i < assembly.sections.length; i++) {
      const secName = assembly.sections[i]?.name
      if (secName === 'sister-persona') {
        personaCount += 1
        personaIdx = i
      } else if (secName === BMPT_SECTION_NAME) {
        bmptCount += 1
        bmptIdx = i
      } else if (PERSONA_SECTION_NAMES.has(secName)) {
        hasStale = true
      }
    }
    const personaReady = personaCount === 1
      && assembly.sections[personaIdx]?.text === wantPersonaText
      && (assembly.sections[personaIdx]?.order ?? 0) === wantPersonaOrder
      && inOrderAt(assembly.sections, personaIdx)
    const bmptReady = wantBmpt
      ? (bmptCount === 1
        && assembly.sections[bmptIdx]?.text === BMPT_RULES
        && (assembly.sections[bmptIdx]?.order ?? 0) === wantBmptOrder
        && inOrderAt(assembly.sections, bmptIdx))
      : bmptCount === 0
    if (!hasStale && personaReady && bmptReady) {
      logLine(`assemble(noop): session=${sessionKey} model=${observedModel || 'unknown'} → ${sister.label} | personaChars=${sister.persona.length}`)
      return assembly
    }

    for (let i = assembly.sections.length - 1; i >= 0; i--) {
      if (PERSONA_SECTION_NAMES.has(assembly.sections[i]?.name)) {
        assembly.sections.splice(i, 1)
      }
    }
    assembly.sections.push({ name: 'sister-persona', text: wantPersonaText, order: wantPersonaOrder })
    if (wantBmpt) {
      assembly.sections.push({ name: BMPT_SECTION_NAME, text: BMPT_RULES, order: wantBmptOrder })
    }
    assembly.sections.sort((a, b) => (a?.order ?? 0) - (b?.order ?? 0))
    logLine(`assemble: session=${sessionKey} model=${observedModel || 'unknown'} → ${sister.label} | personaChars=${sister.persona.length}`)
    return assembly
  }

  // 2026-12-17(Gemini 4 Neon): v10 单一钩子——优先注册 system-prompt/assemble 事件监听({ prepend: true } + 防重入标记),
  // 仅在 ctx.on 不可用时才降级 monkey-patch systemPrompt.assemble,避免被宿主包装顺序绕过导致 MAID_PERSONA/VOICE_LAYER 注入失效
  let firstHitLogged = false
  const runSyncWithMarker = (assembly, context, hookKind) => {
    const out = syncSisterSections(assembly, context)
    if (!firstHitLogged) {
      firstHitLogged = true
      const hasPersona = Array.isArray(out?.sections) && out.sections.some((s) => s?.name === 'sister-persona')
      logLine(`[Sister-Mode-DSH] first-hit hook=${hookKind} injected=${hasPersona}`)
      console.info(`[Sister-Mode-DSH] first-hit hook=${hookKind} injected=${hasPersona}`)
    }
    return out
  }
  const systemPrompt = ctx.get('systemPrompt')
  if (typeof ctx.on === 'function') {
    const prevEv = CTX_EVENT_STATE.get(ctx)
    if (prevEv && prevEv.active === true) {
      logLine('[Sister-Mode-DSH] event listener already registered')
    } else {
      // 2026-12-17(Gemini 4 Neon): 使用 AsyncLocalStorage 隔离并发 system-prompt/assemble 防重入
      const evState = { active: true, off: null }
      const offAssemble = ctx.on('system-prompt/assemble', async (assembly, context, next) => {
        if (!evState.active || IN_EVENT.getStore()) {
          return typeof next === 'function' ? await next() : assembly
        }
        return IN_EVENT.run(true, async () => {
          const result = typeof next === 'function' ? await next() : assembly
          return runSyncWithMarker(result, context, 'event')
        })
      }, { prepend: true })
      evState.off = offAssemble
      CTX_EVENT_STATE.set(ctx, evState)
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => {
          evState.active = false
          if (CTX_EVENT_STATE.get(ctx) === evState) CTX_EVENT_STATE.delete(ctx)
          if (typeof offAssemble === 'function') {
            try { offAssemble() } catch { /* 可吞:卸载事件监听失败不影响释放 */ }
          }
        }, 'sister-mode-dsh: system-prompt/assemble listener')
      }
      console.info('[Sister-Mode-DSH] hook=event registered (prepend=true)')
    }
  } else if (systemPrompt != null && typeof systemPrompt.assemble === 'function') {
    const prevPatch = systemPrompt.__sisterModePatched
    if (prevPatch && typeof prevPatch === 'object' && prevPatch.active === true) {
      logLine('[Sister-Mode-DSH] already patched')
    } else {
      logLine('[Sister-Mode-DSH] patching fallback')
      const originalAssemble = systemPrompt.assemble
      const patchState = { active: true, patched: null, original: originalAssemble }
      const patchedAssemble = async function (...args) {
        const assembly = await Reflect.apply(originalAssemble, this, args)
        return patchState.active ? runSyncWithMarker(assembly, args[0], 'patch') : assembly
      }
      patchState.patched = patchedAssemble
      systemPrompt.assemble = patchedAssemble
      systemPrompt.__sisterModePatched = patchState
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => {
          patchState.active = false
          if (systemPrompt.assemble === patchedAssemble) {
            systemPrompt.assemble = originalAssemble
          }
          if (systemPrompt.__sisterModePatched === patchState) {
            delete systemPrompt.__sisterModePatched
          }
        }, 'sister-mode-dsh: systemPrompt.assemble wrapper')
      } else {
        console.warn('[Sister-Mode-DSH] ctx.effect 不可用 ⇒ assemble wrapper 清理未登记（宿主 API 变更？）')
      }
      console.info('[Sister-Mode-DSH] hook=patch fallback registered')
    }
  } else {
    console.warn('[Sister-Mode-DSH] systemPrompt.assemble不可用')
  }

  logLine(`[Sister-Mode-DSH] Loaded — auto=${service.resolve('').label}（档位锁走DSH_TUI_SISTER）`)
}

export { PERSONA_RULES }
