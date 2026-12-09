/**
 * 做什么:components/dedupe.js —— 请求装配边界的上下文治理(system去重、DSML剥离、阶梯式整块折旧)
 * 入口:mountDedupe(ctx, config)(导出fpOf/stripLeakedDsml/compactHistory供探针直接测)
 * 判据:node --check本文件；node dsh-toolbox/test/ctx-compact.cases.mjs末行CASES PASS；红＝用例FAIL或rc≠0
 * 变更:2026-10-27 自ctx-dedupe-dsh合入dsh-stream(业务未改，判据＝旧用例读数不变)
 * 2026-11-30(Gemini 4 Neon): RE_PAIR改用标签名反向引用\1并优先剥最内层,防未闭合DSML开标签跨段吞正常正文
 * 2026-12-02(Gemini 4 Neon): 补阶梯式整块折旧compactHistory(跨user回合清旧思考链+锚点水位线冻结前缀折旧长工具结果,保Prefix Cache)
 * 2026-12-02(Gemini 4 Neon): 依实测反馈修四边角(空串/null纯思考补占位、锚点防宿主前裁错位、数组tool_result保块结构、首条user被裁不断链)
 * 2026-12-03(Gemini 4 Neon): 修空数组/纯空白text纯思考补占位、AI SDK非text对象型output保对象形态、配置Number.isFinite校验、热区首条tool配对assistant保护与跨回合清思考记账
 * 2026-12-07(Gemini 4 Neon): dedupeMessages改为正序保留首次出现防打穿KV Prefix Cache;sessionStates记lastStrippedUserIdx防同回合重复记账与写jsonl
 * 2026-12-09(Gemini 4 Neon): stepToolTurns温和调至120,并在水位线推进时折叠热区外assistant中超长run_code的code入参(>1200字)保留description
 * ⚠ 踩过:见文内带 ⚠ 的段落(逐条都在注释里)
 *
 * 依赖:../stream-hook.js(只此一份)
 * 被谁用:lib/stream/index.js的apply(mountDedupe)
 * 不许做:不动输出流文本；不改原会话存储；不删tool消息本体；占位符严禁带时间戳或随机数(防打穿KV缓存)
 * 挂点:`llm/stream` waterfall(宿主plane)，只改**本次请求**的`options.messages`
 * 关掉整件:config `enabled:false` / env `CTX_DEDUPE_DISABLED=1`；仅关折旧:config `compact:false` / env `CTX_COMPACT_DISABLED=1`
 * 观测:`%DSH_OBS_LOG_DIR%`(默认`~/.dsh/ctx-dedupe-logs/ctx-dedupe-<yyyymmdd>.jsonl`)
 */

import { installStreamHook, registerStream } from '../stream-hook.js'
import { makeJsonlWriter } from '../../obs/obs-writer.js'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 组件名只用于日志前缀(沿用旧件名，读数与旧件逐字可比) */
export const NAME = 'ctx-dedupe-dsh'

const DEFAULT_COMPACT = Object.freeze({
  hotToolTurns: 24,
  stepToolTurns: 120,
  runCodeFoldMinChars: 1200,
  minWatermarkStep: 120,
  watermarkChars: 1_800_000,
  foldMinChars: 1_200,
  maxSessions: 64,
})

const COMPACT_EXEMPT_EXACT = new Set([
  'ask_user_question',
  'exit_plan_mode',
  'skill',
  'skill_load',
])

function isCompactExemptTool(name) {
  const n = String(name || '').toLowerCase()
  if (!n) return false
  if (COMPACT_EXEMPT_EXACT.has(n)) return true
  return /^maid_/i.test(n) || /^todo_/i.test(n)
}

export function fpOf(msg) {
  if (!msg || typeof msg !== 'object') return null
  if (msg.role !== 'system') return null
  const c = msg.content
  let key
  try {
    key = typeof c === 'string' ? c : JSON.stringify(c)
  } catch {
    // 可吞:循环引用等无法序列化的入参只影响去重键，跳过该条即可(不计入去重，不影响主流程)
    return null
  }
  if (typeof key !== 'string') return null
  return key
}

/**
 * 2026-12-07(Gemini 4 Neon): 原地去重改为正序扫描,同指纹system消息保留首次出现、丢弃后续重复项,防删[0]打穿KV Prefix Cache
 * 返回被删除的条数(不改动非system、不同内容的消息，也不改顺序)
 */
export function dedupeMessages(messages) {
  if (!Array.isArray(messages) || messages.length < 2) return 0
  const seen = new Set()
  const drop = []
  for (let i = 0; i < messages.length; i += 1) {
    const fp = fpOf(messages[i])
    if (fp === null) continue
    if (seen.has(fp)) drop.push(i)
    else seen.add(fp)
  }
  if (drop.length === 0) return 0
  // drop为升序，倒序splice不扰动前面的索引
  for (let k = drop.length - 1; k >= 0; k -= 1) messages.splice(drop[k], 1)
  return drop.length
}

const logDir = () => process.env.DSH_OBS_LOG_DIR ?? join(homedir(), '.dsh', 'ctx-dedupe-logs')

/** 一行JSONL:走lib/obs/obs-writer.js的单一真源(日片名＋北京时间戳)，IO失败由写入器吞掉 */
const record = makeJsonlWriter({ dir: logDir, prefix: 'ctx-dedupe' })

/** 2026-10-24(大人实测 + GitHub #1678讨论):模型会把原生工具调用标记
 * <｜｜DSML｜｜ calls>…</｜｜DSML｜｜ calls>当正文吐出来；它被记成普通assistant文本，
 * 下一轮又随历史重发 ⇒ 模型学自己的样子继续漏。这里在**装配边界**把这类块删掉。
 * @returns {{blocks:number, messages:number, next:any[]}}
 */
export function stripLeakedDsml(messages) {
  const stats = { blocks: 0, messages: 0, next: messages }
  if (!Array.isArray(messages) || messages.length === 0) return stats
  // 2026-11-30(Gemini 4 Neon): 改用标签名反向引用\1并跳过同名嵌套开标签,防止未闭合开标签跨段吞正常正文
  const RE_PAIR = /<[｜|]{1,2}DSML[｜|]{1,2}\s*([A-Za-z0-9_-]+)\b[^>]*>(?:(?!<[｜|]{1,2}DSML[｜|]{1,2}\s*\1\b)[\s\S])*?<\/[｜|]{1,2}DSML[｜|]{1,2}\s*\1\s*>/g
  const RE_TAG = /<\/?[｜|]{1,2}DSML[｜|]{1,2}[^>\n]{0,256}>/g
  const CODE_SPLIT = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/g
  const holder = (i) => '\uE000' + String(i) + '\uE001'

  function cleanDsmlText(raw) {
    const src = String(raw ?? '')
    const stash = []
    const masked = src.split(CODE_SPLIT).map((seg, i) => {
      if (i % 2 !== 1) return seg
      stash.push(seg)
      return holder(stash.length - 1)
    }).join('')
    let cur = masked
    let touched = false
    for (let pass = 0; pass < 4; pass += 1) {
      const next = cur.replace(RE_PAIR, () => { touched = true; return '' })
      if (next === cur) break
      cur = next
    }
    cur = cur.replace(RE_TAG, () => { touched = true; return '' })
    if (!touched) return { touched: false, text: src }
    const back = cur.replace(/\uE000(\d+)\uE001/g, (_m, n) => stash[Number(n)] ?? '')
    return { touched: true, text: back.trim() }
  }

  const out = []
  let changed = false
  for (const msg of messages) {
    if (msg?.role !== 'assistant') { out.push(msg); continue }
    const content = msg?.content
    if (typeof content === 'string') {
      if (!content.includes('DSML')) { out.push(msg); continue }
      const r = cleanDsmlText(content)
      if (!r.touched) { out.push(msg); continue }
      changed = true
      stats.blocks += 1
      if (r.text === '') {
        stats.messages += 1
        out.push({ ...msg, content: '〔工具调用标记被当正文发出，未执行〕' })
        continue
      }
      out.push({ ...msg, content: r.text })
      continue
    }
    if (!Array.isArray(content)) { out.push(msg); continue }
    let hit = 0
    const nextContent = []
    for (const block of content) {
      if (!block || typeof block !== 'object') { nextContent.push(block); continue }
      if (block.type !== 'text' || typeof block.text !== 'string' || !block.text.includes('DSML')) { nextContent.push(block); continue }
      const r = cleanDsmlText(block.text)
      if (!r.touched) { nextContent.push(block); continue }
      hit += 1
      if (r.text === '') continue
      nextContent.push({ ...block, text: r.text })
    }
    if (hit === 0) { out.push(msg); continue }
    changed = true
    stats.blocks += hit
    const visible = nextContent.some((b) => b?.type === 'tool-call' || b?.type === 'tool_use' || (b?.type === 'text' && String(b.text || '').trim() !== ''))
    if (!visible) {
      stats.messages += 1
      out.push({ ...msg, content: [{ type: 'text', text: '〔工具调用标记被当正文发出，未执行〕' }] })
      continue
    }
    out.push({ ...msg, content: nextContent })
  }
  if (changed) stats.next = out
  return stats
}

function estimateTextLen(val) {
  if (val == null) return 0
  if (typeof val === 'string') return val.length
  if (Array.isArray(val)) {
    let n = 0
    for (const item of val) n += estimateTextLen(item)
    return n
  }
  if (typeof val === 'object') {
    if (typeof val.text === 'string') return val.text.length
    if (typeof val.value === 'string') return val.value.length
    try { return JSON.stringify(val).length } catch { return 0 }
  }
  return String(val).length
}

function estimateMessageChars(messages) {
  let total = 0
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue
    total += estimateTextLen(m.content)
    if (typeof m.reasoning_content === 'string') total += m.reasoning_content.length
    if (typeof m.reasoning === 'string') total += m.reasoning.length
    if (Array.isArray(m.tool_calls)) total += estimateTextLen(m.tool_calls)
  }
  return total
}

function isPureToolResultUser(msg) {
  if (msg?.role !== 'user' || !Array.isArray(msg.content) || msg.content.length === 0) return false
  return msg.content.every((b) => b && typeof b === 'object' && (b.type === 'tool_result' || b.type === 'tool-result'))
}

function isToolResultMessage(msg) {
  if (!msg || typeof msg !== 'object') return false
  if (msg.role === 'tool') return true
  return isPureToolResultUser(msg)
}

/** 提取工具结果消息的稳定锚点键(优先tool_call_id/toolCallId/tool_use_id,防宿主前裁引起下标错位) */
function toolAnchorOf(msg) {
  if (!msg || typeof msg !== 'object') return ''
  if (msg.tool_call_id) return 'tc:' + String(msg.tool_call_id)
  if (Array.isArray(msg.content)) {
    for (const b of msg.content) {
      if (!b || typeof b !== 'object') continue
      const id = b.toolCallId || b.tool_use_id || b.tool_call_id
      if (id) return 'tc:' + String(id)
    }
  }
  const head = typeof msg.content === 'string'
    ? msg.content.slice(0, 64)
    : (() => { try { return JSON.stringify(msg.content).slice(0, 64) } catch { return '' } })()
  return 'fp:' + String(msg.role || '') + ':' + String(msg.name || '') + ':' + head
}

function findAnchorIndex(messages, anchor) {
  if (!anchor) return -1
  for (let i = 0; i < messages.length; i += 1) {
    if (isToolResultMessage(messages[i]) && toolAnchorOf(messages[i]) === anchor) return i
  }
  return -1
}

function buildToolNameMap(messages) {
  const map = new Map()
  for (const msg of messages) {
    if (msg?.role !== 'assistant') continue
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        const id = tc?.id
        const name = tc?.function?.name || tc?.name
        if (id && name) map.set(String(id), String(name))
      }
    }
    if (Array.isArray(msg.content)) {
      for (const b of msg.content) {
        if (!b || typeof b !== 'object') continue
        if (b.type === 'tool-call' || b.type === 'tool_use') {
          const id = b.toolCallId || b.id
          const name = b.toolName || b.name
          if (id && name) map.set(String(id), String(name))
        }
      }
    }
  }
  return map
}

function foldPlaceholder(toolName, origLen) {
  const label = toolName || 'tool'
  return `[ctx-compact已折旧|工具:${label}|原长:${origLen}字|需要时请重读]`
}

function hasAssistantToolCalls(msg) {
  if (Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0) return true
  if (Array.isArray(msg?.content)) {
    return msg.content.some((b) => b && typeof b === 'object' && (b.type === 'tool-call' || b.type === 'tool_use'))
  }
  return false
}

function hasVisibleBlock(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) return false
  return blocks.some((b) => {
    if (!b || typeof b !== 'object') return false
    if (b.type === 'text') return typeof b.text === 'string' && b.text.trim() !== ''
    if (b.type === 'reasoning' || b.type === 'thinking') return false
    return true
  })
}

function stripThinkingFromAssistant(msg) {
  let changed = false
  let savedChars = 0
  const next = { ...msg }

  if (typeof next.reasoning_content === 'string' && next.reasoning_content.length > 0) {
    savedChars += next.reasoning_content.length
    delete next.reasoning_content
    changed = true
  }
  if (typeof next.reasoning === 'string' && next.reasoning.length > 0) {
    savedChars += next.reasoning.length
    delete next.reasoning
    changed = true
  }
  if (Array.isArray(next.content)) {
    let removedBlock = false
    const kept = []
    for (const b of next.content) {
      if (b && typeof b === 'object' && (b.type === 'reasoning' || b.type === 'thinking')) {
        removedBlock = true
        savedChars += estimateTextLen(b.text ?? b.thinking ?? b.reasoning ?? b)
        continue
      }
      kept.push(b)
    }
    if (removedBlock) {
      changed = true
      next.content = kept
    }
  }
  // 2026-12-03(Gemini 4 Neon):字符串/null/空数组/纯空白text块剥离后若无可见内容或工具调用,统一补非空占位防上游400
  if (changed && !hasAssistantToolCalls(next)) {
    if (Array.isArray(next.content)) {
      if (!hasVisibleBlock(next.content)) {
        next.content = [{ type: 'text', text: '〔思考已折旧〕' }]
      }
    } else if (next.content == null || (typeof next.content === 'string' && next.content.trim() === '')) {
      next.content = '〔思考已折旧〕'
    }
  }
  return { changed, savedChars, msg: changed ? next : msg }
}

function foldToolPayload(val, toolName, minChars) {
  if (typeof val === 'string') {
    if (val.length <= minChars || val.startsWith('[ctx-compact已折旧|')) return { changed: false, savedChars: 0, value: val }
    const ph = foldPlaceholder(toolName, val.length)
    return { changed: true, savedChars: Math.max(0, val.length - ph.length), value: ph }
  }
  // 2026-12-02:数组形态(如Anthropic/MCP的tool_result.content块数组)折后保留块结构,不压成裸字符串
  if (Array.isArray(val)) {
    if (val.length === 1 && val[0]?.type === 'text' && typeof val[0].text === 'string' && val[0].text.startsWith('[ctx-compact已折旧|')) {
      return { changed: false, savedChars: 0, value: val }
    }
    const rawLen = estimateTextLen(val)
    if (rawLen <= minChars) return { changed: false, savedChars: 0, value: val }
    const ph = foldPlaceholder(toolName, rawLen)
    return { changed: true, savedChars: Math.max(0, rawLen - ph.length), value: [{ type: 'text', text: ph }] }
  }
  if (val && typeof val === 'object' && typeof val.type === 'string') {
    // 2026-12-03(Gemini 4 Neon):AI SDK对象型tool-result.output(text/json/error-text/content等)折旧后保留对象形态,不再压成裸字符串
    if ((val.type === 'text' || val.type === 'error-text') && typeof val.value === 'string') {
      if (val.value.length <= minChars || val.value.startsWith('[ctx-compact已折旧|')) return { changed: false, savedChars: 0, value: val }
      const ph = foldPlaceholder(toolName, val.value.length)
      return { changed: true, savedChars: Math.max(0, val.value.length - ph.length), value: { ...val, value: ph } }
    }
    if (typeof val.value === 'string' && val.value.startsWith('[ctx-compact已折旧|')) return { changed: false, savedChars: 0, value: val }
    const rawLen = estimateTextLen(val)
    if (rawLen <= minChars) return { changed: false, savedChars: 0, value: val }
    const ph = foldPlaceholder(toolName, rawLen)
    return {
      changed: true,
      savedChars: Math.max(0, rawLen - ph.length),
      value: { type: val.type === 'error-text' ? 'error-text' : 'text', value: ph },
    }
  }
  if (val && typeof val === 'object') {
    const rawLen = estimateTextLen(val)
    if (rawLen <= minChars) return { changed: false, savedChars: 0, value: val }
    const ph = foldPlaceholder(toolName, rawLen)
    return { changed: true, savedChars: Math.max(0, rawLen - ph.length), value: ph }
  }
  return { changed: false, savedChars: 0, value: val }
}

function foldToolMessage(msg, nameMap, minChars) {
  let changed = false
  let savedChars = 0
  const fallbackName = msg.name || nameMap.get(String(msg.tool_call_id || '')) || ''

  if (typeof msg.content === 'string') {
    if (isCompactExemptTool(fallbackName)) return { changed: false, savedChars: 0, msg }
    const r = foldToolPayload(msg.content, fallbackName, minChars)
    if (!r.changed) return { changed: false, savedChars: 0, msg }
    return { changed: true, savedChars: r.savedChars, msg: { ...msg, content: r.value } }
  }

  if (!Array.isArray(msg.content)) return { changed: false, savedChars: 0, msg }
  const nextContent = []
  for (const b of msg.content) {
    if (!b || typeof b !== 'object') { nextContent.push(b); continue }
    if (b.type === 'tool-result' || b.type === 'tool_result') {
      const id = b.toolCallId || b.tool_use_id || msg.tool_call_id || ''
      const tName = b.toolName || nameMap.get(String(id)) || fallbackName
      if (isCompactExemptTool(tName)) { nextContent.push(b); continue }
      const field = 'output' in b ? 'output' : ('result' in b ? 'result' : ('content' in b ? 'content' : null))
      if (!field) { nextContent.push(b); continue }
      const r = foldToolPayload(b[field], tName, minChars)
      if (!r.changed) { nextContent.push(b); continue }
      changed = true
      savedChars += r.savedChars
      nextContent.push({ ...b, [field]: r.value })
      continue
    }
    if (b.type === 'text' && typeof b.text === 'string') {
      if (isCompactExemptTool(fallbackName)) { nextContent.push(b); continue }
      const r = foldToolPayload(b.text, fallbackName, minChars)
      if (!r.changed) { nextContent.push(b); continue }
      changed = true
      savedChars += r.savedChars
      nextContent.push({ ...b, text: r.value })
      continue
    }
    nextContent.push(b)
  }
  return { changed, savedChars, msg: changed ? { ...msg, content: nextContent } : msg }
}

/**
 * 阶梯式整块折旧(纯函数,不修改原messages与元素对象):
 * 1.跨user回合:最后一条真实user消息之前的assistant思考链整块清空
 * 2.单回合连调:仅当未折旧工具数>=stepToolTurns或总字符>=watermarkChars(且步长>=minWatermarkStep)时,
 *   一次性把水位线锚点推进到热区(最近hotToolTurns次工具调用)首条消息之前,折旧早期思考链与长工具结果
 * 3.锚点定位:优先按热区首条tool的tool_call_id定位边界,宿主前裁历史时不发生下标漂移或多折
 * @param {any[]} messages
 * @param {{foldedBefore:number, foldedAnchor?:string, epochs:number}} [state]
 * @param {Partial<typeof DEFAULT_COMPACT>} [cfg]
 */
function cfgNum(val, fallback, min) {
  if (val === undefined || val === null || val === '') return Math.max(min, fallback)
  const n = Number(val)
  return Math.max(min, Number.isFinite(n) ? n : fallback)
}

function toolIdsOf(msg) {
  const ids = []
  if (!msg || typeof msg !== 'object') return ids
  if (msg.tool_call_id) ids.push(String(msg.tool_call_id))
  if (Array.isArray(msg.content)) {
    for (const b of msg.content) {
      if (!b || typeof b !== 'object') continue
      const id = b.toolCallId || b.tool_use_id || b.tool_call_id
      if (id) ids.push(String(id))
    }
  }
  return ids
}

function assistantHasAnyToolId(msg, idSet) {
  if (msg?.role !== 'assistant') return false
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (tc?.id && idSet.has(String(tc.id))) return true
    }
  }
  if (Array.isArray(msg.content)) {
    for (const b of msg.content) {
      if (!b || typeof b !== 'object') continue
      if (b.type === 'tool-call' || b.type === 'tool_use') {
        const id = b.toolCallId || b.id
        if (id && idSet.has(String(id))) return true
      }
    }
  }
  return false
}

/** 2026-12-03(Gemini 4 Neon):定位热区首条tool所配对的assistant下标,保护其思考链不被提前剥离 */
function pairedAssistantIndex(messages, toolIdx) {
  if (toolIdx <= 0 || toolIdx >= messages.length) return toolIdx
  const ids = toolIdsOf(messages[toolIdx])
  if (ids.length > 0) {
    const idSet = new Set(ids)
    for (let i = toolIdx - 1; i >= 0; i -= 1) {
      if (assistantHasAnyToolId(messages[i], idSet)) return i
    }
  }
  if (messages[toolIdx - 1]?.role === 'assistant') return toolIdx - 1
  return toolIdx
}


// 2026-12-09(Gemini 4 Neon): 折叠热区外 assistant 中超长 run_code 的 code 入参,保留 description 与 tool_use 配对结构
function foldRunCodeArgs(msg, minChars = 1200) {
  if (!msg || msg.role !== 'assistant') return { changed: false, savedChars: 0, msg }
  let changed = false
  let savedChars = 0
  let next = msg

  const foldArgObj = (obj) => {
    if (!obj || typeof obj !== 'object' || typeof obj.code !== 'string') return null
    if (obj.code.length <= minChars || obj.code.startsWith('/* [ctx-compact已折旧|run_code|')) return null
    const desc = String(obj.description || '').replace(/\s+/g, ' ').slice(0, 80)
    const ph = '/* [ctx-compact已折旧|run_code|原' + obj.code.length + '字]' + (desc ? ' ' + desc : '') + ' */'
    const saved = Math.max(0, obj.code.length - ph.length)
    return { nextObj: { ...obj, code: ph }, saved }
  }

  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
    const nextCalls = msg.tool_calls.map((tc) => {
      const fnName = String(tc?.function?.name || tc?.name || '')
      if (fnName !== 'run_code') return tc
      const rawArgs = tc?.function?.arguments
      if (typeof rawArgs === 'string' && rawArgs.length > minChars) {
        try {
          const parsed = JSON.parse(rawArgs)
          const r = foldArgObj(parsed)
          if (r) {
            changed = true
            savedChars += r.saved
            return { ...tc, function: { ...tc.function, arguments: JSON.stringify(r.nextObj) } }
          }
        } catch { /* 可吞:非合法JSON参数原样保留 */ }
      }
      return tc
    })
    if (changed) next = { ...next, tool_calls: nextCalls }
  }

  if (Array.isArray(next.content)) {
    let blockChanged = false
    const nextContent = next.content.map((b) => {
      if (!b || typeof b !== 'object') return b
      if ((b.type === 'tool-call' || b.type === 'tool_use') && (b.toolName === 'run_code' || b.name === 'run_code')) {
        const key = 'input' in b ? 'input' : ('args' in b ? 'args' : null)
        if (!key) return b
        const r = foldArgObj(b[key])
        if (r) {
          blockChanged = true
          changed = true
          savedChars += r.saved
          return { ...b, [key]: r.nextObj }
        }
      }
      return b
    })
    if (blockChanged) next = { ...next, content: nextContent }
  }

  return { changed, savedChars, msg: changed ? next : msg }
}

export function compactHistory(messages, state = { foldedBefore: 0, foldedAnchor: '', epochs: 0 }, cfg = {}) {
  const stats = {
    thinkingStripped: 0,
    toolsFolded: 0,
    savedChars: 0,
    foldedBefore: state.foldedBefore || 0,
    lastUserIdx: -1,
    epochAdvanced: false,
    next: messages,
  }
  if (!Array.isArray(messages) || messages.length === 0) return stats

  const hot = cfgNum(cfg.hotToolTurns, DEFAULT_COMPACT.hotToolTurns, 1)
  const step = cfgNum(cfg.stepToolTurns, DEFAULT_COMPACT.stepToolTurns, 1)
  const minStep = cfgNum(cfg.minWatermarkStep, DEFAULT_COMPACT.minWatermarkStep, 1)
  const watermarkChars = cfgNum(cfg.watermarkChars, DEFAULT_COMPACT.watermarkChars, 10_000)
  const foldMinChars = cfgNum(cfg.foldMinChars, DEFAULT_COMPACT.foldMinChars, 100)

  // 优先用锚点反查当前下标(防宿主滑动前裁造成裸下标错位)
  if (state.foldedAnchor) {
    const anchored = findAnchorIndex(messages, state.foldedAnchor)
    if (anchored >= 0) {
      state.foldedBefore = anchored
    } else {
      // 锚点已被宿主裁掉或会话重置:历史前段已不存在,安全归零等待下次推进
      state.foldedBefore = 0
      state.foldedAnchor = ''
    }
  } else if (state.foldedBefore > messages.length) {
    state.foldedBefore = 0
  }

  let lastUserIdx = -1
  const toolIdxs = []
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]
    if (m?.role === 'user' && !isPureToolResultUser(m)) lastUserIdx = i
    if (isToolResultMessage(m)) toolIdxs.push(i)
  }
  stats.lastUserIdx = lastUserIdx

  // 推进水位线(只在越过步长或字符水位时整块跳步,平时保持前缀冻结)
  if (toolIdxs.length > hot) {
    const candidate = toolIdxs[toolIdxs.length - hot]
    let uncompacted = 0
    for (const idx of toolIdxs) {
      if (idx >= state.foldedBefore && idx < candidate) uncompacted += 1
    }
    if (uncompacted >= step || (uncompacted >= minStep && estimateMessageChars(messages) >= watermarkChars)) {
      if (candidate > state.foldedBefore) {
        state.foldedBefore = candidate
        state.foldedAnchor = toolAnchorOf(messages[candidate])
        state.epochs = (state.epochs || 0) + 1
        stats.epochAdvanced = true
      }
    }
  }
  stats.foldedBefore = state.foldedBefore

  const cut = state.foldedBefore
  const hotThinkStart = cut > 0 ? pairedAssistantIndex(messages, cut) : 0
  const thinkCut = Math.max(hotThinkStart, lastUserIdx)
  if (thinkCut <= 0 && cut <= 0) return stats

  const nameMap = cut > 0 ? buildToolNameMap(messages) : new Map()
  const out = new Array(messages.length)
  let changed = false

  const runCodeMinChars = cfgNum(cfg.runCodeFoldMinChars, DEFAULT_COMPACT.runCodeFoldMinChars, 200)
  for (let i = 0; i < messages.length; i += 1) {
    let m = messages[i]
    if (m?.role === 'assistant' && (i < thinkCut || i < cut)) {
      let localChanged = false
      if (i < thinkCut) {
        const r = stripThinkingFromAssistant(m)
        if (r.changed) {
          localChanged = true
          stats.thinkingStripped += 1
          stats.savedChars += r.savedChars
          m = r.msg
        }
      }
      if (i < cut) {
        const rf = foldRunCodeArgs(m, runCodeMinChars)
        if (rf.changed) {
          localChanged = true
          stats.toolsFolded += 1
          stats.savedChars += rf.savedChars
          m = rf.msg
        }
      }
      if (localChanged) {
        changed = true
        out[i] = m
        continue
      }
    }
    if (i < cut && isToolResultMessage(m)) {
      const r = foldToolMessage(m, nameMap, foldMinChars)
      if (r.changed) {
        changed = true
        stats.toolsFolded += 1
        stats.savedChars += r.savedChars
        out[i] = r.msg
        continue
      }
    }
    out[i] = m
  }

  if (changed) stats.next = out
  return stats
}

function sessionKeyOf(options, msgs) {
  const direct = options?.sessionId || options?.conversationId || options?.threadId
  if (direct) return String(direct)
  for (const m of msgs) {
    if (m?.role === 'user' && !isPureToolResultUser(m)) {
      let raw = ''
      if (typeof m.content === 'string') {
        raw = m.content
      } else {
        try { raw = JSON.stringify(m.content || '') || '' } catch { raw = '' }
      }
      if (raw) return 'u:' + raw.slice(0, 120)
    }
  }
  return 'default'
}

export function mountDedupe(ctx, config = {}) {
  const hook = installStreamHook(ctx, { name: NAME, switchEnv: 'CTX_DEDUPE_DISABLED', config })
  const logger = hook.logger
  if (!hook.enabled) {
    return hook.reason ? { enabled: false, reason: hook.reason } : { enabled: false }
  }

  const compactOff = config?.compact === false || config?.compact?.enabled === false || process.env.CTX_COMPACT_DISABLED === '1'
  const compactCfg = typeof config?.compact === 'object' && config.compact !== null ? config.compact : {}
  const maxSessions = cfgNum(compactCfg.maxSessions, DEFAULT_COMPACT.maxSessions, 4)
  const sessionStates = new Map()
  const stats = {
    calls: 0,
    removed: 0,
    dsmlBlocks: 0,
    dsmlMessages: 0,
    compactThinking: 0,
    compactTools: 0,
    compactSavedChars: 0,
    compactEpochs: 0,
  }

  function getSessionState(options, msgs) {
    const key = sessionKeyOf(options, msgs)
    let st = sessionStates.get(key)
    if (st) {
      sessionStates.delete(key)
      sessionStates.set(key, st)
      return st
    }
    // 无显式sessionId且首条user被宿主裁掉时,按存活锚点续接原会话状态,防整段解冻
    if (key.startsWith('u:')) {
      for (const [oldKey, candidate] of sessionStates.entries()) {
        if (candidate.foldedAnchor && findAnchorIndex(msgs, candidate.foldedAnchor) >= 0) {
          sessionStates.delete(oldKey)
          sessionStates.set(key, candidate)
          return candidate
        }
      }
    }
    st = { foldedBefore: 0, foldedAnchor: '', epochs: 0, lastStrippedUserIdx: -1 }
    sessionStates.set(key, st)
    while (sessionStates.size > maxSessions) {
      const oldest = sessionStates.keys().next().value
      sessionStates.delete(oldest)
    }
    return st
  }

  /** 只改options.messages，随后原样放行(不改流)。 */
  const wrap = (options, next) => {
    try {
      const msgs = options?.messages
      if (Array.isArray(msgs)) {
        stats.calls += 1
        const removed = dedupeMessages(msgs)
        if (removed > 0) {
          stats.removed += removed
          logger.info?.('[ctx-dedupe-dsh] 去掉' + removed + '条重复system消息（累计' + stats.removed + '条）')
        }
        const dsml = stripLeakedDsml(msgs)
        if (dsml.blocks > 0) {
          msgs.length = 0
          msgs.push(...dsml.next)
          stats.dsmlBlocks += dsml.blocks
          stats.dsmlMessages += dsml.messages
          logger.info?.('[ctx-dedupe-dsh] 清掉泄漏的工具调用标记' + dsml.blocks + '块（整条替换' + dsml.messages + '条，累计' + stats.dsmlBlocks + '块）')
        }
        let compact = null
        let compactEpochs = 0
        if (!compactOff) {
          const st = getSessionState(options, msgs)
          compact = compactHistory(msgs, st, compactCfg)
          compactEpochs = st.epochs
          if (compact.next !== msgs) {
            msgs.length = 0
            msgs.push(...compact.next)
          }
          let crossTurnThinkAccounted = false
          if (compact.epochAdvanced) {
            if (compact.thinkingStripped > 0) st.lastStrippedUserIdx = compact.lastUserIdx
            stats.compactEpochs += 1
            stats.compactThinking += compact.thinkingStripped
            stats.compactTools += compact.toolsFolded
            stats.compactSavedChars += compact.savedChars
            logger.info?.('[ctx-dedupe-dsh] 阶梯折旧推进至#' + compact.foldedBefore + '（清思考' + compact.thinkingStripped + '条、折工具' + compact.toolsFolded + '条、省约' + compact.savedChars + '字）')
          } else if (compact.thinkingStripped > 0 && compact.lastUserIdx !== (st.lastStrippedUserIdx ?? -1)) {
            // 2026-12-07(Gemini 4 Neon): 按lastStrippedUserIdx去重记账,避免同一user回合内每次请求重复打日志、累加stats与狂写jsonl
            st.lastStrippedUserIdx = compact.lastUserIdx
            crossTurnThinkAccounted = true
            stats.compactThinking += compact.thinkingStripped
            stats.compactSavedChars += compact.savedChars
            logger.info?.('[ctx-dedupe-dsh] 跨回合清思考' + compact.thinkingStripped + '条（省约' + compact.savedChars + '字）')
          }
          compact._crossTurnThinkAccounted = crossTurnThinkAccounted
        }
        if (removed > 0 || dsml.blocks > 0 || compact?.epochAdvanced || compact?._crossTurnThinkAccounted) {
          const provider = options?.provider ?? ''
          const model = options?.model ?? ''
          record({
            call: stats.calls,
            provider,
            model,
            dedupedSystem: removed,
            cumDedupedSystem: stats.removed,
            dsmlBlocks: dsml.blocks,
            compactEpoch: compact?.epochAdvanced ? compactEpochs : 0,
            compactThinking: compact?.thinkingStripped ?? 0,
            compactTools: compact?.toolsFolded ?? 0,
            compactSavedChars: compact?.savedChars ?? 0,
          })
        }
      }
    } catch (err) {
      // 任何失败都绝不影响请求
      logger.warn?.('[ctx-dedupe-dsh] 跳过：' + (err instanceof Error ? err.message : String(err)))
    }
    return typeof next === 'function' ? next() : null
  }

  const offStream = registerStream(ctx, wrap)
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => { if (typeof offStream === 'function') offStream() })
  }
  logger.info?.(
    '[ctx-dedupe-dsh] 已挂：system去重＋装配边界清泄漏标记＋阶梯折旧(' + (compactOff ? 'off' : 'on') + ')',
  )
  return { enabled: true, stats }
}
