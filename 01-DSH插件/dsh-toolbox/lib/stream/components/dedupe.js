/**
 * 做什么:components/dedupe.js —— 请求装配边界的上下文治理(system去重、DSML剥离、阶梯式整块折旧)
 * 入口:NAME、fpOf、dedupeMessages、stripLeakedDsml、compactHistory、mountDedupe
 * 判据:node --check 本文件;node dsh-toolbox/test/ctx-compact.cases.mjs 末行 CASES PASS
 * 变更:2026-12-20(Gemini 4 Neon): system 正序去重保 KV Prefix Cache;RE_PAIR 反向引用 \1 防未闭合 DSML 吞正文并保护 thinking/image/tool_calls;阶梯式整块折旧(stepToolTurns=120,锚点就近逆序防倒退,折叠热区外超长 run_code 入参,对象型折旧保留原 type);混合 tool_result+正文不推进 lastUserIdx;卸载清 sessionStates 并复用 getDshHome;compaction 摘要请求直接透传保住摘要前缀 KV-Cache
 * ⚠ 踩过:见文内带 ⚠ 的段落(逐条都在注释里)
 *
 * 依赖:../stream-hook.js(只此一份)
 * 被谁用:lib/stream/index.js的apply(mountDedupe)
 * 不许做:不动输出流文本；不改原会话存储；不删tool消息本体；占位符严禁带时间戳或随机数(防打穿KV缓存)
 * 挂点:`llm/stream` waterfall(宿主plane)，只改**本次请求**的`options.messages`
 * 关掉整件:config `enabled:false` / env `CTX_DEDUPE_DISABLED=1`；仅关折旧:config `compact:false` / env `CTX_COMPACT_DISABLED=1`
 * 观测:`%DSH_OBS_LOG_DIR%`(默认`<DSH_HOME>/ctx-dedupe-logs/ctx-dedupe-<yyyymmdd>.jsonl`)
 */

import { installStreamHook, registerStream } from '../stream-hook.js'
import { getDshHome } from '../../../../_shared/core/dsh-paths.mjs'
import { makeJsonlWriter } from '../../../../_shared/core/obs-writer.mjs'
import { resolveSessionId } from '../../../../_shared/core/session-id.mjs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

// === 常量与豁免表配置 ===
/** 组件名只用于日志前缀(沿用旧件名，读数与旧件逐字可比) */
export const NAME = 'ctx-dedupe-dsh'

const DEFAULT_COMPACT = Object.freeze({
  hotToolTurns: 24,
  stepToolTurns: 120,
  runCodeFoldMinChars: 1200,
  foldMinChars: 1_200,
  maxSessions: 64,
})

const COMPACT_EXEMPT_EXACT = new Set([
  'ask_user_question',
  'exit_plan_mode',
  'skill',
])

const AI_SDK_OUTPUT_TYPES = /^(?:text|json|error-text|error-json|content|execution-denied)$/

function isCompactExemptTool(name) {
  // Gemini 4 Neon: 剥离命名空间前缀(如 dsh/ask_user_question)防审批/计划工具结果被折旧误吞
  const raw = String(name || '').trim().toLowerCase()
  const n = raw.split(/[/:.]/).pop() || raw
  if (!n) return false
  if (COMPACT_EXEMPT_EXACT.has(n)) return true
  return /^maid_/i.test(n) || /^todo_/i.test(n)
}

// === 消息指纹与去重 ===
function fnv1a32(str) {
  let h = 2166136261
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return h.toString(36)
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
 * 正序原地去重:同指纹system消息保留首次出现、丢弃后续重复项,防删[0]打穿KV Prefix Cache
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
  for (let k = drop.length - 1; k >= 0; k -= 1) messages.splice(drop[k], 1)
  return drop.length
}

const logDir = () => process.env.DSH_OBS_LOG_DIR ?? join(getDshHome(), 'ctx-dedupe-logs')

/** 一行JSONL:走 _shared/core/obs-writer.mjs 的单一真源(日片名＋北京时间戳)，IO失败由写入器吞掉 */
const record = makeJsonlWriter({ dir: logDir, prefix: 'ctx-dedupe' })

// === DSML标记清洗 ===
/** 2026-10-24(大人实测 + GitHub #1678讨论):模型会把原生工具调用标记
 * <｜｜DSML｜｜ calls>…</｜｜DSML｜｜ calls>当正文吐出来；它被记成普通assistant文本，
 * 下一轮又随历史重发 ⇒ 模型学自己的样子继续漏。这里在**装配边界**把这类块删掉。
 * @returns {{blocks:number, messages:number, next:any[]}}
 */
export function stripLeakedDsml(messages) {
  const stats = { blocks: 0, messages: 0, next: messages }
  if (!Array.isArray(messages) || messages.length === 0) return stats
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
      if (r.text === '' && !hasAssistantToolCalls(msg)) {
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
    const hasTools = hasAssistantToolCalls({ ...msg, content: nextContent })
    const visible = hasTools || hasVisibleBlock(nextContent)
    if (!visible) {
      stats.messages += 1
      // 保留原有 thinking/reasoning 等非可见块，追加占位文本而非整块覆写
      out.push({ ...msg, content: [...nextContent, { type: 'text', text: '〔工具调用标记被当正文发出，未执行〕' }] })
      continue
    }
    if (nextContent.length === 0 && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      out.push({ ...msg, content: '' })
      continue
    }
    out.push({ ...msg, content: nextContent })
  }
  if (changed) stats.next = out
  return stats
}

// === 回合识别与锚点定位 ===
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

function hasToolResultBlock(msg) {
  if (msg?.role !== 'user' || !Array.isArray(msg.content) || msg.content.length === 0) return false
  return msg.content.some((b) => b && typeof b === 'object' && (b.type === 'tool_result' || b.type === 'tool-result'))
}

function isAmbientUserMessage(msg) {
  if (!msg || msg.role !== 'user') return false
  const kind = msg?.source?.kind
  if (typeof kind === 'string' && kind && kind !== 'user') return true
  if (Array.isArray(msg.content) && msg.content.some((b) => b && typeof b === 'object' && b.type && b.type !== 'text')) return false
  const raw = typeof msg.content === 'string'
    ? msg.content
    : (Array.isArray(msg.content)
      ? msg.content.map((b) => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('\n')
      : '')
  const stripped = raw
    .replace(/<time-context>[\s\S]*?<\/time-context>/gi, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .trim()
  return raw.trim() !== '' && stripped === ''
}

function isRealUserTurn(msg) {
  if (!msg || msg.role !== 'user') return false
  if (hasToolResultBlock(msg)) return false
  if (isAmbientUserMessage(msg)) return false
  return true
}

function isToolResultMessage(msg) {
  if (!msg || typeof msg !== 'object') return false
  if (msg.role === 'tool') return true
  return hasToolResultBlock(msg)
}

/** 统一提取单块工具结果ID(toolCallId/tool_use_id/tool_call_id) */
function blockToolId(block) {
  const id = block?.toolCallId || block?.tool_use_id || block?.tool_call_id
  return id ? String(id) : ''
}

/** 统一提取工具结果消息携带的全部tool_call_id */
function toolIdsOf(msg) {
  const ids = []
  if (!msg || typeof msg !== 'object') return ids
  if (msg.tool_call_id) ids.push(String(msg.tool_call_id))
  if (Array.isArray(msg.content)) {
    for (const b of msg.content) {
      if (!b || typeof b !== 'object') continue
      const id = blockToolId(b)
      if (id) ids.push(id)
    }
  }
  return ids
}

/** 统一遍历assistant消息中的工具调用块(兼容OpenAI tool_calls与Anthropic/AI SDK content块) */
function* iterAssistantToolCalls(msg) {
  if (msg?.role !== 'assistant') return
  if (Array.isArray(msg.tool_calls)) {
    for (let idx = 0; idx < msg.tool_calls.length; idx += 1) {
      const tc = msg.tool_calls[idx]
      if (!tc || typeof tc !== 'object') continue
      yield {
        source: 'tool_calls',
        idx,
        item: tc,
        id: tc.id ? String(tc.id) : '',
        name: String(tc.function?.name || tc.name || ''),
      }
    }
  }
  if (Array.isArray(msg.content)) {
    for (let idx = 0; idx < msg.content.length; idx += 1) {
      const b = msg.content[idx]
      if (!b || typeof b !== 'object') continue
      if (b.type === 'tool-call' || b.type === 'tool_use') {
        const id = b.toolCallId || b.id
        yield {
          source: 'content',
          idx,
          item: b,
          id: id ? String(id) : '',
          name: String(b.toolName || b.name || ''),
        }
      }
    }
  }
}

/** 提取工具结果消息的稳定锚点键(优先tool_call_id,防宿主前裁引起下标错位) */
function toolAnchorOf(msg, cache = null) {
  if (!msg || typeof msg !== 'object') return ''
  if (cache && cache.has(msg)) return cache.get(msg)
  const ids = toolIdsOf(msg)
  if (ids.length > 0) {
    const val = 'tc:' + ids[0]
    if (cache) cache.set(msg, val)
    return val
  }
  const raw = typeof msg.content === 'string'
    ? msg.content
    : (() => { try { return JSON.stringify(msg.content) ?? '' } catch { return '' } })()
  const digest = createHash('sha1').update(raw).digest('hex').slice(0, 8)
  const val = 'fp:' + String(msg.role || '') + ':' + String(msg.name || '') + ':' + raw.length + ':' + digest + ':' + raw.slice(0, 64)
  if (cache) cache.set(msg, val)
  return val
}

function findAnchorIndex(messages, anchor, hintIdx = -1, cache = null) {
  if (!anchor) return -1
  const fpCache = cache || new WeakMap()
  // 对 fp: 无 ID 锚点，从旧水位线附近逆序就近查找，防早期相同前缀把水位线倒退
  if (anchor.startsWith('fp:') && Number.isInteger(hintIdx) && hintIdx >= 0 && messages.length > 0) {
    const start = Math.min(hintIdx, messages.length - 1)
    for (let i = start; i >= 0; i -= 1) {
      if (isToolResultMessage(messages[i]) && toolAnchorOf(messages[i], fpCache) === anchor) return i
    }
    for (let i = start + 1; i < messages.length; i += 1) {
      if (isToolResultMessage(messages[i]) && toolAnchorOf(messages[i], fpCache) === anchor) return i
    }
    return -1
  }
  for (let i = 0; i < messages.length; i += 1) {
    if (isToolResultMessage(messages[i]) && toolAnchorOf(messages[i], fpCache) === anchor) return i
  }
  return -1
}

function buildToolNameMap(messages) {
  const map = new Map()
  for (const msg of messages) {
    for (const tc of iterAssistantToolCalls(msg)) {
      if (tc.id && tc.name) map.set(tc.id, tc.name)
    }
  }
  return map
}

function foldPlaceholder(toolName, origLen) {
  const label = toolName || 'tool'
  return `[ctx-compact已折旧|工具:${label}|原长:${origLen}字|需要时请重读]`
}

function hasAssistantToolCalls(msg) {
  for (const _ of iterAssistantToolCalls(msg)) return true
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

// === 思考链剥离与折旧 ===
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
    // 剔除与其他可见块/工具调用并存的空字符串 text 块，防 Anthropic 等接口报 400
    const hasOtherVisible = hasAssistantToolCalls({ ...next, content: kept }) || hasVisibleBlock(kept)
    const filtered = hasOtherVisible
      ? kept.filter((b) => !(b && typeof b === 'object' && b.type === 'text' && b.text === ''))
      : kept
    if (removedBlock || filtered.length !== next.content.length) {
      changed = true
      next.content = filtered
    }
  }
  if (changed) {
    const hasTools = hasAssistantToolCalls(next)
    if (!hasTools) {
      // 字符串/null/空数组/纯空白text块剥离后若无可见内容或工具调用,统一补非空占位防上游400
      if (Array.isArray(next.content)) {
        if (!hasVisibleBlock(next.content)) {
          next.content = [{ type: 'text', text: '〔思考已折旧〕' }]
        }
      } else if (next.content == null || (typeof next.content === 'string' && next.content.trim() === '')) {
        next.content = '〔思考已折旧〕'
      }
    } else if (Array.isArray(next.content) && next.content.length === 0) {
      // OpenAI 形态 tool_calls 伴随空 content 数组会触发 400，归一为空串
      next.content = ''
    }
  }
  return { changed, savedChars, msg: changed ? next : msg }
}

function foldErrorPlaceholder(toolName, rawText, origLen) {
  const label = toolName || 'tool'
  const text = String(rawText ?? '')
  const MAX_ERR_EXCERPT = 360
  let excerpt = text
  if (text.length > MAX_ERR_EXCERPT) {
    excerpt = text.slice(0, 220) + '\n…\n' + text.slice(-120)
  }
  return `[ctx-compact已折旧|工具:${label}|原长:${origLen}字|错误摘录]\n${excerpt}`
}

function foldToolPayload(val, toolName, minChars, isError = false) {
  if (typeof val === 'string') {
    if (val.length <= minChars || val.startsWith('[ctx-compact已折旧|')) return { changed: false, savedChars: 0, value: val }
    const ph = isError ? foldErrorPlaceholder(toolName, val, val.length) : foldPlaceholder(toolName, val.length)
    return { changed: true, savedChars: Math.max(0, val.length - ph.length), value: ph }
  }
  // 数组形态(如Anthropic/MCP的tool_result.content块数组)折后保留块结构,同时保留 image 等非文本块
  if (Array.isArray(val)) {
    const nonText = val.filter((x) => !(x && x.type === 'text' && typeof x.text === 'string'))
    const textBlocks = val.filter((x) => x && x.type === 'text' && typeof x.text === 'string')
    if (textBlocks.length === 1 && textBlocks[0].text.startsWith('[ctx-compact已折旧|')) {
      return { changed: false, savedChars: 0, value: val }
    }
    if (nonText.length > 0) {
      if (!textBlocks.length) return { changed: false, savedChars: 0, value: val }
      const textLen = textBlocks.reduce((s, b) => s + b.text.length, 0)
      if (textLen <= minChars) return { changed: false, savedChars: 0, value: val }
      const rawText = isError ? textBlocks.map((b) => b.text).join('\n') : ''
      const ph = isError ? foldErrorPlaceholder(toolName, rawText, textLen) : foldPlaceholder(toolName, textLen)
      return { changed: true, savedChars: Math.max(0, textLen - ph.length), value: [{ type: 'text', text: ph }, ...nonText] }
    }
    const rawLen = estimateTextLen(val)
    if (rawLen <= minChars) return { changed: false, savedChars: 0, value: val }
    const rawText = isError ? (() => { try { return val.map((x) => (typeof x?.text === 'string' ? x.text : JSON.stringify(x))).join('\n') } catch { return '' } })() : ''
    const ph = isError ? foldErrorPlaceholder(toolName, rawText, rawLen) : foldPlaceholder(toolName, rawLen)
    return { changed: true, savedChars: Math.max(0, rawLen - ph.length), value: [{ type: 'text', text: ph }] }
  }
  // 单块 { type: 'text', text: '...' } 保留 .text 结构而非改写为 .value
  if (val && typeof val === 'object' && val.type === 'text' && typeof val.text === 'string' && !('value' in val)) {
    if (val.text.length <= minChars || val.text.startsWith('[ctx-compact已折旧|')) return { changed: false, savedChars: 0, value: val }
    const ph = isError ? foldErrorPlaceholder(toolName, val.text, val.text.length) : foldPlaceholder(toolName, val.text.length)
    return { changed: true, savedChars: Math.max(0, val.text.length - ph.length), value: { ...val, text: ph } }
  }
  if (val && typeof val === 'object' && typeof val.type === 'string' && 'value' in val && AI_SDK_OUTPUT_TYPES.test(val.type)) {
    const isErrType = isError || val.type === 'error-text' || val.type === 'error-json'
    // AI SDK对象型tool-result.output(text/json/error-text/content等)折旧后保留对象形态,不再压成裸字符串
    if ((val.type === 'text' || val.type === 'error-text') && typeof val.value === 'string') {
      if (val.value.length <= minChars || val.value.startsWith('[ctx-compact已折旧|')) return { changed: false, savedChars: 0, value: val }
      const ph = isErrType ? foldErrorPlaceholder(toolName, val.value, val.value.length) : foldPlaceholder(toolName, val.value.length)
      return { changed: true, savedChars: Math.max(0, val.value.length - ph.length), value: { ...val, value: ph } }
    }
    if (typeof val.value === 'string' && val.value.startsWith('[ctx-compact已折旧|')) return { changed: false, savedChars: 0, value: val }
    const rawLen = estimateTextLen(val)
    if (rawLen <= minChars) return { changed: false, savedChars: 0, value: val }
    const rawText = isErrType ? (() => { try { return typeof val.value === 'string' ? val.value : JSON.stringify(val.value) } catch { return '' } })() : ''
    const ph = isErrType ? foldErrorPlaceholder(toolName, rawText, rawLen) : foldPlaceholder(toolName, rawLen)
    return {
      changed: true,
      savedChars: Math.max(0, rawLen - ph.length),
      value: { type: isErrType ? 'error-text' : 'text', value: ph },
    }
  }
  if (val && typeof val === 'object') {
    const rawLen = estimateTextLen(val)
    if (rawLen <= minChars) return { changed: false, savedChars: 0, value: val }
    const rawText = isError ? (() => { try { return JSON.stringify(val) } catch { return '' } })() : ''
    const ph = isError ? foldErrorPlaceholder(toolName, rawText, rawLen) : foldPlaceholder(toolName, rawLen)
    return { changed: true, savedChars: Math.max(0, rawLen - ph.length), value: ph }
  }
  return { changed: false, savedChars: 0, value: val }
}

function foldToolMessage(msg, nameMap, minChars) {
  let changed = false
  let savedChars = 0
  const fallbackName = msg.name || nameMap.get(String(msg.tool_call_id || '')) || ''
  const msgIsError = Boolean(msg.isError || msg.is_error)

  if (typeof msg.content === 'string') {
    if (isCompactExemptTool(fallbackName)) return { changed: false, savedChars: 0, msg }
    const r = foldToolPayload(msg.content, fallbackName, minChars, msgIsError)
    if (!r.changed) return { changed: false, savedChars: 0, msg }
    return { changed: true, savedChars: r.savedChars, msg: { ...msg, content: r.value } }
  }

  if (!Array.isArray(msg.content)) return { changed: false, savedChars: 0, msg }
  const isMixedUser = msg.role === 'user'
  const nextContent = []
  for (const b of msg.content) {
    if (!b || typeof b !== 'object') { nextContent.push(b); continue }
    if (b.type === 'tool-result' || b.type === 'tool_result') {
      const id = blockToolId(b) || String(msg.tool_call_id || '')
      const tName = b.toolName || nameMap.get(id) || fallbackName
      if (isCompactExemptTool(tName)) { nextContent.push(b); continue }
      const field = b.output !== undefined ? 'output' : (b.result !== undefined ? 'result' : (b.content !== undefined ? 'content' : null))
      if (!field) { nextContent.push(b); continue }
      const blkIsError = msgIsError || Boolean(b.isError || b.is_error)
      const r = foldToolPayload(b[field], tName, minChars, blkIsError)
      if (!r.changed) { nextContent.push(b); continue }
      changed = true
      savedChars += r.savedChars
      nextContent.push({ ...b, [field]: r.value })
      continue
    }
    // 混合 user 消息中的正文 text 块原样保留，仅对 role==='tool' 的 text 块折旧
    if (!isMixedUser && b.type === 'text' && typeof b.text === 'string') {
      if (isCompactExemptTool(fallbackName)) { nextContent.push(b); continue }
      const r = foldToolPayload(b.text, fallbackName, minChars, msgIsError)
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

function cfgNum(val, fallback, min) {
  if (val === undefined || val === null || val === '') return Math.max(min, fallback)
  const n = Number(val)
  return Math.max(min, Number.isFinite(n) ? n : fallback)
}

function assistantHasAnyToolId(msg, idSet) {
  for (const tc of iterAssistantToolCalls(msg)) {
    if (tc.id && idSet.has(tc.id)) return true
  }
  return false
}

/** 定位热区首条tool所配对的assistant下标,保护其思考链与run_code入参不被提前折旧 */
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

function foldRunCodeValue(raw, minChars) {
  const foldObj = (obj) => {
    if (!obj || typeof obj !== 'object' || typeof obj.code !== 'string') return null
    if (obj.code.length <= minChars || obj.code.startsWith('/* [ctx-compact已折旧|run_code|')) return null
    const desc = String(obj.description || '').replace(/\s+/g, ' ').slice(0, 80)
    const ph = '/* [ctx-compact已折旧|run_code|原' + obj.code.length + '字]' + (desc ? ' ' + desc : '') + ' */'
    return { nextObj: { ...obj, code: ph }, saved: Math.max(0, obj.code.length - ph.length) }
  }
  if (typeof raw === 'string') {
    if (raw.length <= minChars) return null
    try {
      const r = foldObj(JSON.parse(raw))
      return r ? { value: JSON.stringify(r.nextObj), saved: r.saved } : null
    } catch {
      // 可吞:非合法JSON参数原样保留
      return null
    }
  }
  if (raw && typeof raw === 'object') {
    const r = foldObj(raw)
    return r ? { value: r.nextObj, saved: r.saved } : null
  }
  return null
}

/** 折叠热区外assistant中超长run_code的code入参,统一兼容字符串与对象型arguments/input/args */
function foldRunCodeArgs(msg, minChars = 1200) {
  if (!msg || msg.role !== 'assistant') return { changed: false, savedChars: 0, msg }
  let savedChars = 0
  let nextCalls = null
  let nextContent = null

  for (const tc of iterAssistantToolCalls(msg)) {
    if (tc.name !== 'run_code') continue
    if (tc.source === 'tool_calls') {
      if (tc.item.function && typeof tc.item.function === 'object' && 'arguments' in tc.item.function) {
        const r = foldRunCodeValue(tc.item.function.arguments, minChars)
        if (r) {
          if (!nextCalls) nextCalls = msg.tool_calls.slice()
          nextCalls[tc.idx] = { ...tc.item, function: { ...tc.item.function, arguments: r.value } }
          savedChars += r.saved
        }
        continue
      }
      const key = ['arguments', 'input', 'args'].find((k) => k in tc.item)
      if (!key) continue
      const r = foldRunCodeValue(tc.item[key], minChars)
      if (r) {
        if (!nextCalls) nextCalls = msg.tool_calls.slice()
        nextCalls[tc.idx] = { ...tc.item, [key]: r.value }
        savedChars += r.saved
      }
      continue
    }
    const key = ['input', 'args', 'arguments'].find((k) => k in tc.item)
    if (!key) continue
    const r = foldRunCodeValue(tc.item[key], minChars)
    if (r) {
      if (!nextContent) nextContent = msg.content.slice()
      nextContent[tc.idx] = { ...tc.item, [key]: r.value }
      savedChars += r.saved
    }
  }

  if (!nextCalls && !nextContent) return { changed: false, savedChars: 0, msg }
  return {
    changed: true,
    savedChars,
    msg: { ...msg, ...(nextCalls ? { tool_calls: nextCalls } : {}), ...(nextContent ? { content: nextContent } : {}) },
  }
}

function userTurnFp(msg) {
  if (!msg || typeof msg !== 'object') return ''
  const id = String(msg.id ?? msg.messageId ?? msg.uuid ?? '').trim()
  if (id) return 'id:' + id
  let raw = ''
  try { raw = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '') } catch { raw = '' }
  return 'h:' + raw.length.toString(36) + ':' + fnv1a32(raw)
}

// === 历史压缩与插件挂载 ===
/**
 * 阶梯式整块折旧(纯函数,不修改原messages与元素对象)
 */
export function compactHistory(messages, state = { foldedBefore: 0, foldedAnchor: '', epochs: 0 }, cfg = {}) {
  const stats = {
    thinkingStripped: 0,
    toolsFolded: 0,
    savedChars: 0,
    foldedBefore: state.foldedBefore || 0,
    lastUserIdx: -1,
    lastUserFp: '',
    epochAdvanced: false,
    next: messages,
  }
  if (!Array.isArray(messages) || messages.length === 0) return stats

  const hot = cfgNum(cfg.hotToolTurns, DEFAULT_COMPACT.hotToolTurns, 1)
  const step = cfgNum(cfg.stepToolTurns, DEFAULT_COMPACT.stepToolTurns, 1)
  const foldMinChars = cfgNum(cfg.foldMinChars, DEFAULT_COMPACT.foldMinChars, 100)
  const runCodeMinChars = cfgNum(cfg.runCodeFoldMinChars, DEFAULT_COMPACT.runCodeFoldMinChars, 200)

  let lastUserIdx = -1
  const toolIdxs = []
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]
    if (isRealUserTurn(m)) lastUserIdx = i
    if (isToolResultMessage(m)) toolIdxs.push(i)
  }
  const lastUserFp = lastUserIdx >= 0 ? userTurnFp(messages[lastUserIdx]) : ''
  stats.lastUserIdx = lastUserIdx
  stats.lastUserFp = lastUserFp

  // 计算安全热窗边界(保留最近 hot 条 tool_result,并对齐同一 assistant 并行批次起点)
  let safeCandidate = 0
  if (toolIdxs.length > hot) {
    safeCandidate = toolIdxs[toolIdxs.length - hot]
    const grpAstIdx = pairedAssistantIndex(messages, safeCandidate)
    if (grpAstIdx >= 0) {
      const firstInBatch = toolIdxs.find((idx) => idx > grpAstIdx)
      if (firstInBatch !== undefined) safeCandidate = firstInBatch
    }
  }

  // 优先用锚点反查当前下标(防宿主滑动前裁造成裸下标错位)
  if (state.foldedAnchor) {
    const anchored = findAnchorIndex(messages, state.foldedAnchor, state.foldedBefore)
    if (anchored >= 0) {
      state.foldedBefore = anchored
    } else if (safeCandidate > 0) {
      // 锚点因前裁丢失时按安全热窗边界重锚,绝不复用过期裸下标吞掉热窗结果
      state.foldedBefore = safeCandidate
      state.foldedAnchor = toolAnchorOf(messages[safeCandidate])
      state.epochs = (state.epochs || 0) + 1
      stats.epochAdvanced = true
    } else {
      state.foldedBefore = 0
      state.foldedAnchor = ''
    }
  } else if (state.foldedBefore > messages.length) {
    state.foldedBefore = safeCandidate
    state.foldedAnchor = safeCandidate > 0 ? toolAnchorOf(messages[safeCandidate]) : ''
  }

  // 推进水位线(只在越过stepToolTurns时整块跳步,平时保持前缀冻结)
  if (toolIdxs.length > hot && safeCandidate > state.foldedBefore) {
    let uncompacted = 0
    for (const idx of toolIdxs) {
      if (idx >= state.foldedBefore && idx < safeCandidate) uncompacted += 1
    }
    if (uncompacted >= step) {
      state.foldedBefore = safeCandidate
      state.foldedAnchor = toolAnchorOf(messages[safeCandidate])
      state.epochs = (state.epochs || 0) + 1
      stats.epochAdvanced = true
    }
  }
  stats.foldedBefore = state.foldedBefore

  const cut = state.foldedBefore
  const hotThinkStart = cut > 0 ? pairedAssistantIndex(messages, cut) : 0
  // 严格随 hotThinkStart 阶梯推进,不再每轮新 user 消息剥离上一轮 thinking 击穿 KV Prefix Cache
  const thinkCut = hotThinkStart
  if (thinkCut <= 0 && cut <= 0) return stats

  const nameMap = cut > 0 ? buildToolNameMap(messages) : new Map()
  const out = new Array(messages.length)
  let changed = false

  for (let i = 0; i < messages.length; i += 1) {
    let m = messages[i]
    if (m?.role === 'assistant' && i < thinkCut) {
      let localChanged = false
      const r = stripThinkingFromAssistant(m)
      if (r.changed) {
        localChanged = true
        stats.thinkingStripped += 1
        stats.savedChars += r.savedChars
        m = r.msg
      }
      if (i < hotThinkStart) {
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
  const direct = resolveSessionId(options, { fallback: '' }) || options?.conversationId || options?.threadId
  if (direct) return String(direct)
  let sysTag = ''
  for (const m of msgs) {
    if (!sysTag && m?.role === 'system') {
      const fp = fpOf(m)
      if (fp) sysTag = fp.length.toString(36) + ':' + fnv1a32(fp)
    }
    if (isRealUserTurn(m)) {
      let raw = ''
      if (typeof m.content === 'string') {
        raw = m.content
      } else {
        try { raw = JSON.stringify(m.content || '') || '' } catch { raw = '' }
      }
      if (raw) return 'u:' + raw.length.toString(36) + ':' + fnv1a32(raw) + (sysTag ? '|' + sysTag : '')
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
    // 无任何身份与首条用户消息的兜底键不跨请求持久化，防跨会话串态
    if (key === 'default') {
      return { foldedBefore: 0, foldedAnchor: '', epochs: 0, lastStrippedUserFp: '' }
    }
    let st = sessionStates.get(key)
    if (st) {
      sessionStates.delete(key)
      sessionStates.set(key, st)
      return st
    }
    // 无显式sessionId且首条user被宿主裁掉时,按存活锚点浅拷贝续接原会话状态,防劫持原会话
    if (key.startsWith('u:')) {
      const fpCache = new WeakMap()
      for (const [, candidate] of sessionStates.entries()) {
        if (candidate.foldedAnchor && findAnchorIndex(msgs, candidate.foldedAnchor, candidate.foldedBefore, fpCache) >= 0) {
          const cloned = { ...candidate }
          sessionStates.set(key, cloned)
          while (sessionStates.size > maxSessions) {
            const oldest = sessionStates.keys().next().value
            sessionStates.delete(oldest)
          }
          return cloned
        }
      }
    }
    st = { foldedBefore: 0, foldedAnchor: '', epochs: 0, lastStrippedUserFp: '' }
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
      // compaction 摘要请求直接透传, 不推进状态也不剥跨轮 thinking, 保住摘要前缀的 KV-Cache
      if (options?.purpose === 'compaction') return typeof next === 'function' ? next(options) : null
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
            if (compact.thinkingStripped > 0) st.lastStrippedUserFp = compact.lastUserFp
            stats.compactEpochs += 1
            stats.compactThinking += compact.thinkingStripped
            stats.compactTools += compact.toolsFolded
            stats.compactSavedChars += compact.savedChars
            logger.info?.('[ctx-dedupe-dsh] 阶梯折旧推进至#' + compact.foldedBefore + '（清思考' + compact.thinkingStripped + '条、折工具' + compact.toolsFolded + '条、省约' + compact.savedChars + '字）')
          } else if (compact.thinkingStripped > 0 && compact.lastUserFp && compact.lastUserFp !== (st.lastStrippedUserFp ?? '')) {
            st.lastStrippedUserFp = compact.lastUserFp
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
    ctx.effect(() => () => {
      sessionStates.clear()
      if (typeof offStream === 'function') offStream()
    })
  }
  logger.info?.(
    '[ctx-dedupe-dsh] 已挂：system去重＋装配边界清泄漏标记＋阶梯折旧(' + (compactOff ? 'off' : 'on') + ')',
  )
  return { enabled: true, stats }
}
