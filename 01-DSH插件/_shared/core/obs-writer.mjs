/**
 * 做什么：obs-writer.mjs —— JSONL 观测写入器与统一遥测原语(单一真源，2026-10-27 抽件)
 * 入口：bjTimestamp、dayStamp、makeJsonlWriter、runWithRootCallId、getCurrentRootCallId、resolveRootCallId、sanitizeFixHint、normalizeObsFields
 * 判据：node --check 过；固定 UTC+8 北京时间不受宿主时区影响；memoFile 同时校验日期与目录且目录被删可自愈；支持 rootCallId/shortCircuit/fixHint 统一字段
 * 变更：2026-10-28 样式梳理(task-28)：补五段头与「可吞：」注释；行为未改
 * 2026-12-12：新增统一遥测字段规范化(rootCallId/shortCircuit/fixHint)与 AsyncLocalStorage 级 rootCallId 透传原语；固定 UTC+8 北京时间；memoFile 补 filedDir === d 校验
 * 2026-12-16(Gemini 4 Neon): memoFile 写盘遇 ENOENT 时自动重建目录并重试一次,防止日志目录被清理后全天静默丢记录
 * ⚠ 踩过：见文内带 ⚠ 的段落(逐条都在注释里)
 *
 * 边界：IO 失败一律吞掉——观测层不许反过来搞坏宿主；吞掉是**有意**的(系统边界)
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, mkdirSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'

const p2 = (n) => String(n).padStart(2, '0')
const BJ_OFFSET_MS = 8 * 3600_000
const ROOT_CALL_STORE = new AsyncLocalStorage()
const MAX_FIX_HINT_CHARS = 120

/** 北京时间戳：YYYY-MM-DD HH:mm:ss(固定 UTC+8,不受宿主本地时区影响) */
export function bjTimestamp(d = new Date()) {
  const bj = new Date(d.getTime() + BJ_OFFSET_MS)
  return `${bj.getUTCFullYear()}-${p2(bj.getUTCMonth() + 1)}-${p2(bj.getUTCDate())} ${p2(bj.getUTCHours())}:${p2(bj.getUTCMinutes())}:${p2(bj.getUTCSeconds())}`
}

/** 日片名：YYYYMMDD(固定 UTC+8) */
export function dayStamp(d = new Date()) {
  const bj = new Date(d.getTime() + BJ_OFFSET_MS)
  return `${bj.getUTCFullYear()}${p2(bj.getUTCMonth() + 1)}${p2(bj.getUTCDate())}`
}

/** 在异步调用子树内透传 rootCallId(串联 PTC 外层 run_code 与内层工具调用) */
export function runWithRootCallId(rootCallId, fn) {
  const id = typeof rootCallId === 'string' ? rootCallId.trim() : String(rootCallId ?? '').trim()
  if (!id) return fn()
  return ROOT_CALL_STORE.run(id, fn)
}

/** 获取当前异步上下文中的 rootCallId */
export function getCurrentRootCallId() {
  return ROOT_CALL_STORE.getStore() || null
}

/** 从 exec 与异步上下文统一解析 rootCallId */
export function resolveRootCallId(exec) {
  const raw = exec && typeof exec === 'object' ? exec : null
  const parent = raw?.parent && typeof raw.parent === 'object' ? raw.parent : null
  const cand = raw?.rootCallId || raw?._rootCallId || parent?.rootCallId || parent?.callId || getCurrentRootCallId() || raw?.callId || ''
  const s = String(cand || '').trim()
  return s || null
}

/** 规范化护栏自愈提示标识：单行、去全角句号、限长(不灌大段原文) */
export function sanitizeFixHint(hint, maxLen = MAX_FIX_HINT_CHARS) {
  if (hint === true) return true
  if (typeof hint !== 'string') return null
  const clean = hint.replace(/[\r\n]+/g, ' ').replace(/。/g, ',').replace(/\s+/g, ' ').trim()
  if (!clean) return null
  const cap = Number.isFinite(maxLen) && maxLen > 0 ? Math.floor(maxLen) : MAX_FIX_HINT_CHARS
  return clean.length <= cap ? clean : clean.slice(0, cap)
}

/** 统一规整可选遥测字段(rootCallId/shortCircuit/fixHint)，不含这些字段时原样透传 */
export function normalizeObsFields(fields) {
  if (!fields || typeof fields !== 'object') return fields
  const hasRoot = Object.hasOwn(fields, 'rootCallId')
  const hasShort = Object.hasOwn(fields, 'shortCircuit')
  const hasHint = Object.hasOwn(fields, 'fixHint')
  if (!hasRoot && !hasShort && !hasHint) return fields
  const out = { ...fields }
  if (hasRoot) {
    const id = String(fields.rootCallId ?? '').trim()
    if (id) out.rootCallId = id
    else delete out.rootCallId
  }
  if (hasShort) {
    if (fields.shortCircuit === undefined || fields.shortCircuit === null) delete out.shortCircuit
    else out.shortCircuit = Boolean(fields.shortCircuit)
  }
  if (hasHint) {
    const h = sanitizeFixHint(fields.fixHint)
    if (h !== null) out.fixHint = h
    else delete out.fixHint
  }
  return out
}

/**
 * 造一个 JSONL 追加器
 * @param {{dir: string | (() => string), prefix: string, memoFile?: boolean}} opts
 * @returns {(fields: Record<string, unknown>) => void}
 */
export function makeJsonlWriter({ dir, prefix, memoFile = false }) {
  let file = null
  let filedDay = null
  let filedDir = null
  return function record(fields) {
    let line = ''
    let d = ''
    try {
      line = JSON.stringify({ ts: bjTimestamp(), ...normalizeObsFields(fields) }) + '\n'
      // ⚠ 缓存路径时同时校验日期与目录，跨零点或动态 dir 变更时立即重算
      const day = dayStamp()
      d = typeof dir === 'function' ? dir() : dir
      if (!(memoFile && file !== null && filedDay === day && filedDir === d)) {
        if (!existsSync(d)) mkdirSync(d, { recursive: true })
        file = join(d, `${prefix}-${day}.jsonl`)
        filedDay = day
        filedDir = d
      }
      appendFileSync(file, line)
    } catch (e) {
      if (e && e.code === 'ENOENT' && d) {
        try {
          mkdirSync(d, { recursive: true })
          const day = dayStamp()
          file = join(d, `${prefix}-${day}.jsonl`)
          filedDay = day
          filedDir = d
          appendFileSync(file, line)
          return
        } catch {
          file = null
          filedDay = null
          filedDir = null
        }
      }
      /* 可吞：观测层边界：目录不可写/磁盘满都不许影响宿主；吞掉是有意的，不补日志(会造成递归) */
    }
  }
}
