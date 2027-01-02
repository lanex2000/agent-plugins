/**
 * 做什么:dsh-toolbox/maid-lore —— 女仆宅 L2 设定按需尾部注入(挂 llm/stream 末条真实 user 消息，纯工程零开销、保 Prefix Cache)
 * 入口:name、inject、apply、default、detectLoreIntent、isEngineeringText、resolveTargetRole、loadLoreSections、injectLoreIntoMessages
 * 判据:node --check 本文件；纯工程文本及「女仆长，开工」等纯工程短口令零注入；闲聊/工装仅浅改末条 user 消息并按格切片；重复流经幂等；disabled/卸载立即停用
 * 变更:2026-12-16(Gemini 4 Neon): 自 maid-agent-team-dsh 解耦独立按需注入件,含工程防误触过滤与角色路由;兼容 tool-result 与非 user source.kind 过滤;修正 loadLoreSections mtimeMs 竞态并限制 cacheByDir 上限且卸载清理;冻结 options 时回退原地替换
 * ⚠ 踩过:绝不可在 system-prompt/assemble 里按会话文本动态插拔前缀段(会打穿 DSH 99.6%+ KV Prefix Cache)；必须走 llm/stream 末条真实 user 消息尾部注入
 */
import { readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installStreamHook, registerStream } from '../stream/stream-hook.js'

export const name = 'dsh-maid-lore'
/** 不声明 inject: 拿不到宿主能力时静默不挂，绝不拖垮启动。 */
export const inject = []

// === 常量与意图正则 ===
const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_DOCS_DIR = join(HERE, '..', '..', '..', 'maid-agent-team-dsh', 'docs')
const LORE_START_MARK = '[女仆宅 L2 设定 · 按需注入]'
const LORE_END_MARK = '[/女仆宅 L2 设定]'

const LORE_RE = /外貌|身形|长相|发型|疤|痣|声音|私服|日常|作息|宿舍|值班|夜班|天台|茶水间|女仆宅|[ADad]\s*栋|隔壁|早安|晚安|累了|陪我|抱|亲|吻|腰|耳后|后颈|锁骨|腿|惩罚|挨罚|调教|规矩|戏里|工装|制服|围裙|丝袜|裙|衬衫|扣子|发夹|发绳|更衣|换衣|穿搭|穿什么/
const OUTFIT_RE = /工装|制服|围裙|丝袜|裙|衬衫|领口|扣|带|鞋|私服|穿什么|穿搭|换衣|更衣|脱/
const CODE_PATH_RE = /[A-Za-z]:[\\/]|file:\/\/|\.(js|mjs|cjs|ts|py|json|yml|yaml|md|db|asar)\b/i
const STACK_CMD_RE = /\b(?:TypeError|ReferenceError|SyntaxError)\b|\bError:\s|\b(?:git|node|python|npm|pnpm|SELECT)\s+/

const ROLE_HEADINGS = {
  team: '## 〇、团级设定',
  head: '## 一、女仆长',
  assistant: '## 二、女仆助理',
  maid1: '## 三、女仆1',
  maid2: '## 四、女仆2',
  maid3: '## 五、女仆3',
  maid4: '## 六、女仆4',
  support: '## 七、支援线',
}

const MAX_CACHE_DIRS = 32
const cacheByDir = new Map()

// === 设定文档切片与缓存 ===
function splitH2Sections(markdown) {
  const sections = []
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n')
  let cur = null
  for (const line of lines) {
    if (line.startsWith('## ')) {
      if (cur) sections.push(cur)
      cur = { heading: line.trim(), body: [line] }
    } else if (cur) {
      cur.body.push(line)
    }
  }
  if (cur) sections.push(cur)
  return sections.map((s) => ({ heading: s.heading, text: s.body.join('\n').trim() }))
}

function findSection(sections, prefix) {
  const hit = sections.find((s) => s.heading.startsWith(prefix))
  return hit ? hit.text : ''
}

function readFileWithStat(filePath) {
  const st = statSync(filePath)
  const text = readFileSync(filePath, 'utf8')
  return { mtimeMs: st.mtimeMs, text }
}

/**
 * 按 docsDir 读取并切片成员与工装文档，带 mtimeMs 缓存；任一缺失时严格 fail-open 返回可用部分。
 * @param {string} [docsDir]
 */
export function loadLoreSections(docsDir = DEFAULT_DOCS_DIR) {
  const dir = docsDir || DEFAULT_DOCS_DIR
  const membersPath = join(dir, '设定-女仆团成员.md')
  const outfitPath = join(dir, '设定-女仆工装.md')
  const prev = cacheByDir.get(dir)

  let membersMtime = -1
  let outfitMtime = -1
  try { membersMtime = statSync(membersPath).mtimeMs } catch { /* 可吞:成员设定文档缺失时走 fail-open 空段 */ }
  try { outfitMtime = statSync(outfitPath).mtimeMs } catch { /* 可吞:工装设定文档缺失时走 fail-open 空段 */ }

  if (prev && prev.membersMtime === membersMtime && prev.outfitMtime === outfitMtime) {
    return prev.data
  }

  const roles = {}
  let team = ''
  if (membersMtime >= 0) {
    try {
      const read = readFileWithStat(membersPath)
      membersMtime = read.mtimeMs
      const secs = splitH2Sections(read.text)
      team = findSection(secs, ROLE_HEADINGS.team)
      for (const [roleKey, heading] of Object.entries(ROLE_HEADINGS)) {
        if (roleKey === 'team') continue
        const sec = findSection(secs, heading)
        if (sec) roles[roleKey] = sec
      }
    } catch { membersMtime = -1 /* 可吞:读取成员文档异常时重置 mtime=-1 避免永久缓存空设定 */ }
  }

  let outfitSummary = ''
  let outfitScene = ''
  if (outfitMtime >= 0) {
    try {
      const read = readFileWithStat(outfitPath)
      outfitMtime = read.mtimeMs
      const secs = splitH2Sections(read.text)
      outfitSummary = [
        findSection(secs, '## 一、总则'),
        findSection(secs, '## 二、分职分'),
        findSection(secs, '## 三、扣与带'),
      ].filter(Boolean).join('\n\n')
      outfitScene = [
        findSection(secs, '## 六、戏里怎么用'),
        findSection(secs, '## 七、禁忌'),
      ].filter(Boolean).join('\n\n')
    } catch { outfitMtime = -1 /* 可吞:读取工装文档异常时重置 mtime=-1 避免永久缓存空设定 */ }
  }

  const data = { team, roles, outfitSummary, outfitScene }
  cacheByDir.set(dir, { membersMtime, outfitMtime, data })
  while (cacheByDir.size > MAX_CACHE_DIRS) {
    const oldest = cacheByDir.keys().next().value
    cacheByDir.delete(oldest)
  }
  return data
}

// === 工程过滤与意图识别 ===
/** 工程防误触过滤: 超长/多行/围栏/路径/报错栈/命令一律跳过 */
export function isEngineeringText(text) {
  const s = String(text || '')
  if (!s) return true
  if (s.length > 240) return true
  if (s.split(/\r?\n/).length > 6) return true
  if (s.includes('```')) return true
  if (CODE_PATH_RE.test(s)) return true
  if (STACK_CMD_RE.test(s)) return true
  return false
}

/** 纯函数: 判定是否命中 L2 设定触发与是否需要工装核心段 */
export function detectLoreIntent(text) {
  const s = String(text || '')
  if (!s || isEngineeringText(s)) return { matched: false, outfit: false }
  const matched = LORE_RE.test(s)
  if (!matched) return { matched: false, outfit: false }
  return { matched: true, outfit: OUTFIT_RE.test(s) }
}

// === 消息解析与角色路由 ===
function msgTextOf(msg) {
  if (!msg) return ''
  if (typeof msg.content === 'string') return msg.content
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

function isToolResultOnlyUserMsg(msg) {
  if (!msg || typeof msg !== 'object' || msg.role !== 'user' || !Array.isArray(msg.content) || msg.content.length === 0) return false
  return msg.content.every((part) => part && typeof part === 'object' && (part.type === 'tool_result' || part.type === 'tool-result'))
}

function normalizeRoleSlug(raw) {
  if (!raw) return 'head'
  if (raw.startsWith('support')) return 'support'
  return raw
}

/** 识别目标角色: 优先 user 显式点名 → system 消息【本格职分】 → 兜底 head */
export function resolveTargetRole(options, userText) {
  const u = String(userText || '')
  if (/女仆助理/.test(u)) return 'assistant'
  if (/女仆\s*1/.test(u)) return 'maid1'
  if (/女仆\s*2/.test(u)) return 'maid2'
  if (/女仆\s*3/.test(u)) return 'maid3'
  if (/女仆\s*4/.test(u)) return 'maid4'
  if (/(?:支援\s*[1-3]|支援女仆|支援位)/.test(u)) return 'support'
  if (/女仆长/.test(u)) return 'head'

  const msgs = Array.isArray(options?.messages) ? options.messages : []
  for (const m of msgs) {
    if (!m || m.role !== 'system') continue
    const t = msgTextOf(m)
    const match = t.match(/【本格职分】[^\n]*?\((head|assistant|maid[1-4]|support\d?)(?:[｜|][^)]*)?\)/)
    if (match) return normalizeRoleSlug(match[1])
  }
  return 'head'
}

/** repeat-guard 的勿重演块不是用户原话；意图/角色判定前剥离，注入时仍保留末条 user 原文 */
function stripRepeatGuardBlock(text) {
  return String(text || '').replace(/\[文风避重[^\]]*\][\s\S]*?\[\/文风避重\]/g, '').trim()
}

function findLastRealUserIndex(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (!m || m.role !== 'user' || isToolResultOnlyUserMsg(m)) continue
    const kind = m?.source?.kind
    if (typeof kind === 'string' && kind && kind !== 'user') continue
    if (msgTextOf(m).trim()) return i
  }
  return -1
}

// === 按需注入与插件挂载 ===
/**
 * 仅在末条真实 user 消息尾部按需拼接 L2 设定切片，前序消息与 system 引用保持不动。
 * @returns {boolean} 是否发生注入
 */
export function injectLoreIntoMessages(options, config = {}) {
  const msgs = options && Array.isArray(options.messages) ? options.messages : null
  if (!msgs || msgs.length === 0) return false

  const lastIdx = findLastRealUserIndex(msgs)
  if (lastIdx < 0) return false

  const lastMsg = msgs[lastIdx]
  const userText = stripRepeatGuardBlock(msgTextOf(lastMsg))
  if (!userText || userText.includes(LORE_START_MARK)) return false

  const intent = detectLoreIntent(userText)
  if (!intent.matched) return false

  const docs = loadLoreSections(config?.docsDir)
  const roleKey = resolveTargetRole(options, userText)
  const roleSec = docs.roles?.[roleKey] || docs.roles?.head || ''
  const parts = [docs.team, roleSec]
  if (intent.outfit) {
    if (docs.outfitSummary) parts.push(docs.outfitSummary)
    if (docs.outfitScene) parts.push(docs.outfitScene)
  }
  const body = parts.filter(Boolean).join('\n\n').trim()
  if (!body) return false

  const block = `${LORE_START_MARK}\n${body}\n${LORE_END_MARK}`
  let updated
  if (typeof lastMsg.content === 'string') {
    updated = { ...lastMsg, content: `${lastMsg.content}\n\n${block}` }
  } else if (Array.isArray(lastMsg.content)) {
    updated = { ...lastMsg, content: [...lastMsg.content, { type: 'text', text: block }] }
  } else {
    return false
  }
  const nextMsgs = msgs.slice()
  nextMsgs[lastIdx] = updated
  try {
    options.messages = nextMsgs
  } catch {
    msgs[lastIdx] = updated
  }
  return true
}

export function apply(ctx, config = {}) {
  const gate = installStreamHook(ctx, {
    name,
    switchEnv: 'DSH_MAID_LORE_OFF',
    config,
  })
  if (!gate.enabled) return { enabled: false, reason: gate.reason }

  const { logger } = gate
  const wrap = (options, next) => {
    try {
      injectLoreIntoMessages(options, config)
    } catch (err) {
      logger.warn?.('[dsh-maid-lore] 跳过：' + (err instanceof Error ? err.message : String(err)))
    }
    return typeof next === 'function' ? next() : undefined
  }

  const offStream = registerStream(ctx, wrap)
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => {
      cacheByDir.clear()
      if (typeof offStream === 'function') offStream()
    }, 'dsh-maid-lore: llm/stream hook')
  }
  logger.info?.('[dsh-maid-lore] 已挂：llm/stream 末条真实 user 尾部按需注入 L2')
  return { enabled: true }
}

export default { name, inject, apply }
