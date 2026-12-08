/**
 * 做什么:人设面——桌面单套人设、名号色层与BMPT段(2026-11-23由sister-mode-dsh并入本包)
 * 入口:resolveSister、resolvePost、assignName、formatLabel、resolveRole、PERSONA_RULES、name、inject、apply
 * (`PERSONA_RULES`是 2026-10-29 补进本行的：代码里 :497 一直有`export { PERSONA_RULES }`，头部漏写。)
 * 判据:node --check本文件；红＝node --check失败或注册导出缺项
 * 变更:2026-10-28 样式梳理(task-28):补五段头与「可吞:」注释；行为未改
 * 变更:2026-11-23并入maid-agent-team-dsh;人设真源迁到本包`docs/persona/sisters-persona.md`,生成件persona.js/bmpt-rules.js
 * 2026-11-28(Gemini 4 Neon): 消除systemPrompt.assemble双跑与卸载泄漏,push后按order排序(判据:check-surface.mjs)
 * 2026-12-01(Gemini 4 Neon): bmpt-rules order调为PERSONA_ORDER+3，避开solo(1)与maid-division(2)双撞号
 * 2026-12-07(Gemini 4 Neon): currentModel按sessionId隔离限容Map,syncSisterSections命中即透传保KV缓存,清全角句号
 * ⚠ 踩过:见文内带 ⚠ 的段落(逐条都在注释里)
 */
/**
 * sister-mode-dsh — 姐妹人设插件(服务端)
 *
 * 人设单一来源:本包`docs/persona/sisters-persona.md`；运行时副本是生成件`lib/persona/persona.js`与`bmpt-rules.js`
 * 改人设先改文档，再跑`scripts/gen-persona.mjs --write`，随后`--check`与`scripts/verify-sister-persona.mjs`
 * 【变更注·2026-09-29(停用令)】E/F两卡**停用并归档**(原文照录原在
 * `人设-E姐F姐卡-停用-20260928.md`——**已归档·现址不明**：2026-10-07 实测该件名全工作区查无，
 * 归档根＝`E:\移动端软件工作区\90-归档\`)⇒ DSH层注入文本＝
 * 「女仆(DSH层注入版)」；**段名`sister-persona`/order 0 与注入机制不变**
 * 历史E/F表述(双档口径、转正、模型收敛细目、auto=E/F)已于本次**删净**，仅留本注
 *
 * 手动锁定(优先级:环境变量 > 文件 > auto):
 * - 环境变量DSH_TUI_SISTER=auto|s(`e`已停用：代码按`s`处理并记一条弃用日志，见resolveSister)
 * - 文件 ~/.dsh/sister-mode.json：{ "mode": "auto" | "s" }(写`e`同样按s处理)
 *
 * 除姐妹语气外，Persona还内置:共通原则、模式协同(梁神峰谷让位)、
 * 简体中文回复要求。Code Maid代码准则由独立的code-maid-dsh插件注入，
 * 本插件不重复内嵌(避免同一规则进两份system prompt)
 */
import { readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
// ⚠ 折叠兜底(2026-10-07 · 块4 批 · 女仆1):本件仍保留**自写wrapper**(语义＝persona段同步
// `syncSisterSections`，非"补一段指路")⇒ **本次未并入公共helper** `_shared/fold-fallback.mjs`：
// ① 语义不同(自定义兜底vs hint push)；② 同日他格正在改本文件(并发写冲突)⇒ 留待其收口后统一
// 幂等标记沿用本件既有属性名(见下方wrapper)，勿与helper的`__dshFoldFallback`混用
import { PERSONA_RULES, MODE_SYNERGY, CHAIN_RULES, SCENE_ENGINEERING, NAME_COLOR_RULES, MAID_PERSONA, VOICE_LAYER, LANGUAGE_LINE } from './persona.js'
import { BMPT_RULES } from './bmpt-rules.js'
// 2026-10-29(task-31 收口重复):DSH_HOME与北京时间戳原来本件各写一份(naming.js:15 还抄了同一推导、
// logLine里的 _p/_ts与 _shared/core/obs-writer.mjs的bjTimestamp逐字同口径)⇒ 改引共享件
import { DSH_HOME } from '../../../_shared/core/dsh-paths.mjs'
import { bjTimestamp } from '../../../_shared/core/obs-writer.mjs'

const STATE_FILE = join(DSH_HOME, 'sister-mode.json')
// 诊断日志:默认关闭，设DSH_TUI_SISTER_DEBUG=1才写 ~/.dsh/sister-mode.log
const LOG_FILE = join(DSH_HOME, 'sister-mode.log')

// ── 魔法数收口(2026-10-29 task-31):取值一字未改，只是给名字与单位 ──
const PERSONA_ORDER = 0            // order：sister-persona 段的 section order(与部署档 deployment:persona-prefix 同档)
const DEFAULT_MODEL = 'deepseek-flash'   // model id：assemble 事件到达前的初值(仅用于选姐妹)
// 2026-10-31 大人令:BMPT(Bash·Minimal·PTC·Ops-Tool)预设专用的规矩段
// ⚠ 为什么不挂在预设的persona行里:本件syncSisterSections会按名单清掉所有persona段，
// 写进去也会被顶掉；而本件注入的段不受该名单约束，故在此追加一段独立段
const BMPT_PRESET_ID = 'bmpt'
const BMPT_SECTION_NAME = 'bmpt-rules'
// 2026-12-07(Gemini 4 Neon): 清除注入提示词里的全角句号
const DEEPSEEK_THINKING_LINE = '推理(DeepSeek模型补丁):内部思考用英文电报体短语(中间工具步≤3行,禁成段展开与复述),正文仍用简体中文'
function logLine(line) {
  if (process.env.DSH_TUI_SISTER_DEBUG !== '1') return
  try {
    // 2026-10-07(大人令)：**时间戳一律北京时间**——原`toISOString()`是UTC(差 8 小时)
    // 2026-10-29(task-31):格式与 _shared/core/obs-writer.mjs的bjTimestamp逐字相同 ⇒ 直接用共享件
    appendFileSync(LOG_FILE, `${bjTimestamp()} ${line}\n`, 'utf8')
  } catch { // 可吞：诊断日志失败不阻塞
  }
}


/** 工程纪律(2026-10-03 自COMMON_RULES剥出·**不注入persona**·落dev-workflow技能件)。 */


/**
 * 链路纪律(2026-10-01 · 大人令):三层双向——女仆→助理→长(上报)/长→助理→女仆(下发)，
 * 相邻层直连、不越级；**对用户的开口只有女仆长一格**
 * 放置说明:不进核心段(核心段 197 汉字、门禁区间 150–200、余量仅 3)，故拼在【模式协同】之后；
 * 且每行不以`- `开头——否则会被verify-sister-persona的bullets() 采进「模式协同」比对
 */

// 名号色层(2026-10-01 · 大人令 · E1):**非核心段**——与CHAIN_RULES同款放置(拼在【模式协同】
// 之后、不进核心段；核心段 197 汉字、门禁区间 150–200、余量仅 3)，且**每行不以`- `开头**
// ——否则会被verify-sister-persona的bullets() 采进「模式协同」比对

function buildPersona(modelId = '') {
  // 2026-11-26 P1:桌面单套注入——原full/min分档与TUI职分追加已退役。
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
    ...(String(modelId || '').toLowerCase().includes('deepseek') ? ['', DEEPSEEK_THINKING_LINE] : []),
  ].join('\n')
}

function loadOverride() {
  try {
    const data = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
    return data.mode === 'e' || data.mode === 's' ? data.mode : 'auto'
  } catch (e) {
    // 2026-10-28(复核O4)：原来静默回 'auto' ⇒ 状态文件写坏时档位被重置、日志零行。ENOENT＝首次运行(正常)
    if (!e || e.code !== 'ENOENT') console.warn('[sister-mode] 档位状态读取失败，回 auto：', e && e.message);
    return 'auto'
  }
}

function saveOverride(mode) {
  try {
    mkdirSync(DSH_HOME, { recursive: true })
    writeFileSync(STATE_FILE, JSON.stringify({ mode }, null, 2))
  } catch (e) { // 可吞：持久化失败不阻塞本次切换；但必须留痕(2026-10-29 task-31：原来一字不留)
    console.warn("[Sister-Mode-DSH] 档位保存失败（本次切换仍生效，重启后会回 auto）：", e && e.message)
  }
}

  // model为历史标记(解析不使用)；模型切换走配置(V4.1 Flash/V4 Pro)，切档不改人设
  // @deprecated C9：e为已停用档名(E/F时代)，与s **同源同名** ⇒ 死分支已删；仅保留兼容读取＋弃用日志
  const SISTERS = {
    s: { id: 's', label: '女仆', model: 'flash' },
  }

/** 解析当前姐妹：手动锁定优先，否则按模型自动联动 */
export function resolveSister(modelId, override) {
  // B8：默认值惰性求值(旧写法`override = loadOverride()`在参数位即读盘，手动锁时白读一次)
  const ov = override === undefined ? loadOverride() : override
  const raw = String(process.env.DSH_TUI_SISTER || ov || 'auto').toLowerCase()
  if (raw === 'e') logLine('[Sister-Mode-DSH] DSH_TUI_SISTER=e 已弃用（与 s 同源·按 s 处理）')
  const mode = raw === 'e' ? 's' : raw
  if (!SISTERS[mode] && mode !== 'auto') logLine('[Sister-Mode-DSH] 未知档位 "' + mode + '" ⇒ 按 s（女仆）处理；合法值：auto|s')
  const s = SISTERS[mode] || SISTERS['s']
  return { ...s, persona: buildPersona(modelId) }
}

/* ===== 职分判定(命名规范v2 §六：新对话启动时定一次)===== */
// 2026-10-28 拆分注：**必须真import再export**——只写export {…} from不会在本地绑定，
// detectRole() 里那处resolveRole(...) 会在运行时抛ReferenceError(这类错node --check抓不到)
import { resolvePost, assignName, formatLabel, resolveRole, ROLE_VOICE_CARDS, voiceCardFor } from './naming.js'
export { resolvePost, assignName, formatLabel, resolveRole, ROLE_VOICE_CARDS, voiceCardFor }
let APPLY_COUNT = 0   // 2026-10-28 自命名块攥到本件(apply 里用)

function detectRole() {
  return resolveRole({ paneId: null, paneIds: [], override: process.env.DSH_MAID_ROLE || '' })
}
/* ===== 职分判定 结束 ===== */
/** Cordis插件名(loader诊断用) */
export const name = 'sister-mode-dsh'

/** 需要systemPrompt服务来替换persona段 */
export const inject = ['systemPrompt']

export function apply(ctx, config) {
  // 职分判定：**只在会话启动时定一次**；此后加减窗格不改身份(免得漂移)
  APPLY_COUNT += 1
  const applyNo = APPLY_COUNT
  const sessionRole = detectRole()
  const sessionVoiceCard = voiceCardFor(sessionRole.role)
  // 2026-12-01(Gemini 4 Neon):桌面端窗格数为0时不输出无意义的「启动时窗格数0」
  const paneMeta = sessionRole.count > 0 ? ('｜启动时窗格数' + sessionRole.count) : ''
  const sessionRoleLine = '【本格职分】' + sessionRole.label + '(' + sessionRole.role + paneMeta + ')\n【职分语态卡】' + sessionVoiceCard
  logLine(`[Sister-Mode-DSH] apply#` + String(applyNo) + ` pane=` + String(sessionRole.paneId) + ` role=` + sessionRole.role + ` label=` + sessionRole.label + ` panes=` + String(sessionRole.count))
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

  // 2026-12-07(Gemini 4 Neon): 按 sessionId 隔离当前会话模型(限容 Map + 默认 fallback),防 deepseek-flash 摘要调用串扰非 DeepSeek 主会话
  const MAX_SESSION_MODELS = 200
  const DEFAULT_SESSION_KEY = '__default__'
  const sessionModels = new Map()
  function resolveSessionKey(context) {
    const raw = context?.sessionId
      ?? context?.agent?.sessionId
      ?? (typeof context?.agent?.session === 'string' ? context.agent.session : context?.agent?.session?.id ?? context?.agent?.session?.sessionId)
      ?? (typeof context?.session === 'string' ? context.session : context?.session?.id ?? context?.session?.sessionId)
      ?? (typeof context?.scope === 'string' ? context.scope : null)
    return (typeof raw === 'string' && raw.length > 0) ? raw : DEFAULT_SESSION_KEY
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

  // persona段白名单(2026-09-30 收窄；2026-10-01 补 0.1.7 宿主段名)：只清已知persona段，
  // 避免误清他插件同名段。0.1.7 宿主把persona段**定名并集中在registry拥有**——
  // `deployment:persona-prefix`(order 0)/`deployment:persona-suffix`(order 10200)；
  // 漏清二者会被宿主waterfall恢复complete section ⇒ 本人设注入被宿主段覆盖
  // 段名在此**字符串硬编码**(插件是独立包、不宜依赖宿主导出)
  const PERSONA_SECTION_NAMES = new Set([
    'persona',
    'sister-persona',
    'deployment:persona-prefix',
    'deployment:persona-suffix',
    // 2026-10-31：本件自己注入的BMPT段也先清后加，防装配多次叠出多份
    BMPT_SECTION_NAME,
  ])

  // 读会话当前预设：agentPreset是预设注册表登记的会话投影
  // ⚠ 可吞：非web/desktop档没装预设注册表、或会话尚未就绪时读不到，此时不追加本段即可
  function readAgentPreset(context) {
    try {
      const session = context?.agent?.session
      if (session === undefined || session === null) return undefined
      const projections = ctx.get('sessionProjections')
      if (projections === null || projections === undefined) return undefined
      if (typeof projections.stateOf !== 'function') return undefined
      return projections.stateOf(session, 'agentPreset')
    } catch {
      return undefined
    }
  }

  // 原地把assembly.sections里的persona换成当前姐妹(与chinese-mode同款)
  function syncSisterSections(assembly, context) {
    if (assembly === null || typeof assembly !== 'object' || !Array.isArray(assembly.sections)) {
      // 2026-10-29(task-31 杀死静默)：原来这里直接return ⇒ 宿主assembly形状一变，人设整段静默消失、零日志
      logLine('[Sister-Mode-DSH] assemble 形状异常（无 sections 数组）⇒ 本次不改写，人设段可能缺失：' + (assembly === null ? 'null' : typeof assembly))
      return assembly
    }
    const agent = context?.agent
    const sessionKey = resolveSessionKey(context)
    const modelId = agent?.options?.model ?? assembly?.model
    if (typeof modelId === 'string' && modelId.length > 0) rememberSessionModel(sessionKey, modelId)
    const activeModel = sessionModels.get(sessionKey) ?? DEFAULT_MODEL
    const sister = service.resolve(activeModel)
    // 2026-12-01(Gemini 4 Neon):单格保留精简女仆长语态卡(headSolo)；话题硬边界已在MAID_PERSONA真源写清，不再重复拼接topicLine
    const isSolo = assembly.sections.some((x) => x?.name === 'maid-agent-team:solo')
    const soloCard = sessionRole.role === 'head' ? voiceCardFor('headSolo') : sessionVoiceCard
    const roleLine = isSolo
      ? '【本格职分】' + sessionRole.label + '(' + sessionRole.role + ')\n【职分语态卡】' + soloCard
      : sessionRoleLine
    const wantPersonaText = sister.persona + (roleLine ? ('\n' + roleLine) : '')
    const wantBmpt = readAgentPreset(context) === BMPT_PRESET_ID
    const wantBmptOrder = PERSONA_ORDER + 3

    // 2026-12-07(Gemini 4 Neon): sister-persona/bmpt-rules 已在目标位置且内容完全一致时直接原样透传,避免每轮 splice/push/sort 打穿 KV Prefix Cache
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
      && (assembly.sections[personaIdx]?.order ?? 0) === PERSONA_ORDER
      && inOrderAt(assembly.sections, personaIdx)
    const bmptReady = wantBmpt
      ? (bmptCount === 1
        && assembly.sections[bmptIdx]?.text === BMPT_RULES
        && (assembly.sections[bmptIdx]?.order ?? 0) === wantBmptOrder
        && inOrderAt(assembly.sections, bmptIdx))
      : bmptCount === 0
    if (!hasStale && personaReady && bmptReady) {
      logLine(`assemble(noop): session=${sessionKey} model=${activeModel} → ${sister.label} | personaChars=${sister.persona.length}`)
      return assembly
    }

    for (let i = assembly.sections.length - 1; i >= 0; i--) {
      const name = assembly.sections[i]?.name
      if (PERSONA_SECTION_NAMES.has(name)) {
        assembly.sections.splice(i, 1)
      }
    }
    assembly.sections.push({ name: 'sister-persona', text: wantPersonaText, order: PERSONA_ORDER })
    // 2026-12-01(Gemini 4 Neon):BMPT档额外追加规矩段(order=3,同时避开solo段order=1与maid-division段order=2撞号)
    if (wantBmpt) {
      assembly.sections.push({ name: BMPT_SECTION_NAME, text: BMPT_RULES, order: wantBmptOrder })
    }
    assembly.sections.sort((a, b) => (a?.order ?? 0) - (b?.order ?? 0))
    logLine(`assemble: session=${sessionKey} model=${activeModel} → ${sister.label} | personaChars=${sister.persona.length}`)
    return assembly
  }

  // 单一钩子:优先包装systemPrompt.assemble,仅在不可用时回退事件监听,避免双跑与卸载泄漏
  const systemPrompt = ctx.get('systemPrompt')
  if (systemPrompt !== null && systemPrompt !== undefined && typeof systemPrompt.assemble === 'function') {
    // C10幂等保护：同一宿主对象只包一层；清理时一并清标记(多次apply不再叠加包装)
    if (systemPrompt.__sisterModePatched === true) {
      logLine('[Sister-Mode-DSH] already patched')
    } else {
      logLine('[Sister-Mode-DSH] patching')
      const originalAssemble = systemPrompt.assemble
      // 2026-11-30(修):实例级失活开关。persona与fold-fallback双层包装时FIFO卸载会让
      //   引用相等检查失败、还原不了,不置失活就是每次热重载多跑一层旧闭包
      let active = true
      const patchedAssemble = async function (...args) {
        const assembly = await Reflect.apply(originalAssemble, this, args)
        return active ? syncSisterSections(assembly, args[0]) : assembly
      }
      systemPrompt.assemble = patchedAssemble
      systemPrompt.__sisterModePatched = true
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => {
          active = false
          // 2026-11-30(修):只有宿主上还是本次这层包装才还原并清标记,
          //   否则会把新一代实例的包装一并抹掉(旧实现无条件delete幂等标记)
          if (systemPrompt.assemble === patchedAssemble) {
            systemPrompt.assemble = originalAssemble
            delete systemPrompt.__sisterModePatched
          }
        }, 'sister-mode-dsh: systemPrompt.assemble wrapper')
      } else {
        console.warn('[Sister-Mode-DSH] ctx.effect 不可用 ⇒ assemble wrapper 清理未登记（宿主 API 变更？）')
      }
    }
  } else if (typeof ctx.on === 'function') {
    const offAssemble = ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
      const result = await next()
      return syncSisterSections(result, context)
    }, 1000)
    if (typeof ctx.effect === 'function' && typeof offAssemble === 'function') {
      ctx.effect(() => offAssemble, 'sister-mode-dsh: system-prompt/assemble fallback')
    }
  } else {
    console.warn('[Sister-Mode-DSH] systemPrompt.assemble不可用')
  }

  // 只读观测已移除：最终system是否含人设已实测确认；需要复查时设
  // DSH_TUI_SISTER_DEBUG=1(assemble日志会落盘，但不会每次写system全文)
  // 加载横幅已改为诊断日志(默认不输出终端；2026-09-10按用户要求清理)

  logLine(`[Sister-Mode-DSH] Loaded — auto=${service.resolve(DEFAULT_MODEL).label}（V4.1 Flash；档位锁走DSH_TUI_SISTER）`)
}

// 2026-10-07(块4 件二 #4)：ENGINEERING_RULES已删(死码＋双真源，真源＝dev-workflow §工程纪律)
export { PERSONA_RULES }
