/**
 * 做什么: defensive-clean.js —— DSH 女仆回复的否定式防御表态输出护栏（挂 llm/stream）
 * 入口: name、mountDefensiveClean、DefensiveFilter
 * 判据: CI 的 node --check 与流式分片/围栏/行内码/开关用例；只改 text-delta，不碰 reasoning/tool/usage
 * 变更: 2027-01-02: 新建；只兜 rule③ 的没X类，支持 shadow/enforce、clauseCleanup、exactTemplateCleanup、开关与 env
 * 踩过: 旧 text-clean 按整行缓冲且清 reasoning-delta 在 0.4.x 不稳定；本件只清 text-delta；删没X必须按最小分句，不能留下『人却没』；style 高频词（轻颤/耳根热/唔……）不在本件硬删
 */

import { installStreamHook, registerStream } from '../stream-hook.js'
import { DEFENSIVE_PHRASES } from '../../../../_shared/core/defensive-phrases.mjs'

export const name = 'dsh-defensive-clean'
const ENV_SWITCH = 'DEFENSIVE_CLEAN_DISABLED'
const ENV_ALIASES = ['DSH_DEFENSIVE_CLEAN_OFF', 'DSH_VOICE_GUARD_OFF']
const MAX_CLAUSE_CHARS = 4096
const MAX_FENCE_LINE_CHARS = 16384
const CLAUSE_DELIMS = new Set(['，', ',', '；', ';', '。', '！', '!', '？', '?', '、', '：', ':'])
const SENTENCE_END_RE = /[。！？!?]/
// 仅精确模板；默认 off，不把『嘴上这么说』扩成泛化黑名单.
const EXACT_TEMPLATE_RE = /嘴上这么说[，,]\s*(?:人)?却没(?:躲开|躲)?(?=$|[，,。；;！!？?\s])/g

function _escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const _DEFENSIVE_SRC = DEFENSIVE_PHRASES.map(_escapeRe).join('|')
const DEFENSIVE_RE = new RegExp(_DEFENSIVE_SRC)
const DEFENSIVE_RE_G = new RegExp(_DEFENSIVE_SRC, 'g')

/** 逐段扫描行内码；只在非行内码段执行 fn，行内码与围栏一律原样保留. */
function _transformOutsideInline(text, fn) {
  const s = String(text ?? '')
  let out = ''
  let i = 0
  let open = 0
  while (i < s.length) {
    if (s[i] === '`') {
      let j = i
      while (j < s.length && s[j] === '`') j += 1
      const run = j - i
      out += s.slice(i, j)
      if (open === 0) open = run
      else if (run === open) open = 0
      i = j
      continue
    }
    if (open > 0) {
      const j = s.indexOf('`', i)
      if (j < 0) { out += s.slice(i); break }
      out += s.slice(i, j)
      i = j
      continue
    }
    const j = s.indexOf('`', i)
    if (j < 0) { out += fn(s.slice(i)); break }
    out += fn(s.slice(i, j))
    i = j
  }
  return out
}

function _isExactTemplateSecond(text) {
  return /^(?:人)?却没(?:躲开|躲)?$/.test(String(text ?? '').trim())
}

const FENCE_LINE_RE = /^((?:(?: {0,3}>[ \t]?)|(?: {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+))* {0,3})(`{3,}|~{3,})(.*)$/

function _fenceLineInfo(line) {
  const m = FENCE_LINE_RE.exec(String(line ?? '').replace(/\r$/, ''))
  if (!m) return null
  return { char: m[2][0], len: m[2].length, rest: m[3] }
}

function _isClosingFence(line, fenceChar, fenceLen) {
  const info = _fenceLineInfo(line)
  return Boolean(info && info.char === fenceChar && info.len >= fenceLen && info.rest.trim() === '')
}

function _mayStartFenceLine(ch) {
  return ch === ' ' || ch === '\t' || ch === '>' || ch === '-' || ch === '*' || ch === '+' || ch === '`' || ch === '~' ||
    (ch >= '0' && ch <= '9')
}

export class DefensiveFilter {
  constructor({ clauseCleanup = true, exactTemplateCleanup = true } = {}) {
    this.clauseCleanup = clauseCleanup !== false
    this.exactTemplateCleanup = exactTemplateCleanup !== false
    this.inFence = false
    this.fenceChar = ''
    this.fenceLen = 0
    this.fenceLineBuf = ''
    this.fenceLineOver = false
    this.atLineStart = true
    this.linePrefix = ''
    this.inlineTicks = 0
    this.tickRun = ''
    this.clauseBuf = ''
    this.pendingSep = ''
    this.sepAfterDrop = false
    this.templateFirst = null
    this.out = ''
    this.hits = 0
    this.exactHits = 0
  }

  push(text) {
    this.out = ''
    const s = String(text ?? '')
    for (const ch of s) this._feed(ch)
    const res = this.out
    this.out = ''
    return res
  }

  drain() {
    if (this.inFence || this.linePrefix || this.inlineTicks > 0 || this.tickRun) return ''
    this.out = ''
    if (this.clauseBuf) { this._emitClause(this.clauseBuf, ''); this.clauseBuf = '' }
    this._releaseTemplateFirst()
    this._flushPendingSep(true)
    const res = this.out
    this.out = ''
    return res
  }

  flush() {
    this.out = ''
    if (this.inFence) {
      if (this.fenceLineBuf) { this.out += this.fenceLineBuf; this.fenceLineBuf = '' }
      this.fenceLineOver = false
      this.inFence = false
    } else {
      if (this.linePrefix) {
        const p = this.linePrefix
        this.linePrefix = ''
        if (_fenceLineInfo(p)) {
          this.out += p
        } else {
          this.atLineStart = false
          this._feedNormalText(p)
        }
      }
      this._flushTickRun()
      this.inlineTicks = 0
      if (this.clauseBuf) { this._emitClause(this.clauseBuf, ''); this.clauseBuf = '' }
      this._releaseTemplateFirst()
      this._flushPendingSep(true)
    }
    const res = this.out
    this.out = ''
    return res
  }

  _feed(ch) {
    if (this.inFence) { this._feedFence(ch); return }
    if (this.atLineStart) { this._feedLineStart(ch); return }
    this._feedNormalChar(ch)
  }

  _feedLineStart(ch) {
    if (ch === '\n') {
      const line = this.linePrefix
      this.linePrefix = ''
      if (!line) {
        this.out += '\n'
        this.atLineStart = true
        return
      }
      const info = _fenceLineInfo(line)
      if (info) {
        this.out += line + '\n'
        this.inFence = true
        this.fenceChar = info.char
        this.fenceLen = info.len
        this.fenceLineBuf = ''
        this.fenceLineOver = false
        this.atLineStart = true
        return
      }
      this.atLineStart = false
      this._feedNormalText(line)
      this._feedNormalChar('\n')
      return
    }
    if (!this.linePrefix) {
      if (!_mayStartFenceLine(ch)) {
        this.atLineStart = false
        this._feedNormalChar(ch)
        return
      }
      this.linePrefix = ch
      return
    }
    this.linePrefix += ch
    if (this.linePrefix.length >= MAX_FENCE_LINE_CHARS) {
      const line = this.linePrefix
      this.linePrefix = ''
      this.atLineStart = false
      this._feedNormalText(line)
    }
  }

  _feedFence(ch) {
    if (ch === '\n') {
      const line = this.fenceLineBuf
      this.fenceLineBuf = ''
      const over = this.fenceLineOver
      this.fenceLineOver = false
      this.out += line + '\n'
      if (!over && _isClosingFence(line, this.fenceChar, this.fenceLen)) {
        this.inFence = false
        this.fenceChar = ''
        this.fenceLen = 0
      }
      this.atLineStart = true
      return
    }
    if (this.fenceLineOver) { this.out += ch; return }
    this.fenceLineBuf += ch
    if (this.fenceLineBuf.length >= MAX_FENCE_LINE_CHARS) {
      this.out += this.fenceLineBuf
      this.fenceLineBuf = ''
      this.fenceLineOver = true
    }
  }

  _feedNormalText(text) {
    for (const ch of String(text ?? '')) this._feedNormalChar(ch)
  }

  _feedNormalChar(ch) {
    if (ch === '\n') {
      this._flushTickRun()
      this.inlineTicks = 0
      if (this.clauseBuf) { this._emitClause(this.clauseBuf, ''); this.clauseBuf = '' }
      this._releaseTemplateFirst()
      this._flushPendingSep(true)
      this.out += '\n'
      this.atLineStart = true
      return
    }
    if (ch === '`') { this.tickRun += ch; return }
    if (this.tickRun) this._flushTickRun()
    if (this.inlineTicks === 0 && CLAUSE_DELIMS.has(ch)) {
      this._emitClause(this.clauseBuf, ch)
      this.clauseBuf = ''
      return
    }
    this.clauseBuf += ch
    if (this.clauseBuf.length >= MAX_CLAUSE_CHARS) {
      this._emitClause(this.clauseBuf, '')
      this.clauseBuf = ''
    }
  }

  _flushTickRun() {
    if (!this.tickRun) return
    const run = this.tickRun
    this.tickRun = ''
    if (this.inlineTicks === 0) this.inlineTicks = run.length
    else if (run.length === this.inlineTicks) this.inlineTicks = 0
    this.clauseBuf += run
  }

  _emitClause(text, delim) {
    if (this.templateFirst) {
      const first = this.templateFirst
      this.templateFirst = null
      if (this.exactTemplateCleanup && _isExactTemplateSecond(text)) {
        this.hits += 1
        this.exactHits += 1
        this._markSepDropped()
        return
      }
      this._emitKept(first.text, first.delim)
    }
    if (this.exactTemplateCleanup && !this.templateFirst &&
        (delim === '，' || delim === ',') && String(text ?? '').trim() === '嘴上这么说') {
      this.templateFirst = { text, delim }
      return
    }
    if (!text) {
      if (delim) this._emitKept('', delim)
      return
    }
    const res = this._cleanClause(text)
    if (res.hit) this.hits += 1
    if (res.exact) this.exactHits += 1
    if (res.drop) { this._markSepDropped(); return }
    this._emitKept(res.text, delim)
  }

  _releaseTemplateFirst() {
    if (!this.templateFirst) return
    const first = this.templateFirst
    this.templateFirst = null
    this._emitKept(first.text, first.delim)
  }

  _emitKept(text, delim) {
    if (this.pendingSep) { this.out += this.pendingSep; this.pendingSep = '' }
    this.out += text
    this.pendingSep = delim || ''
    this.sepAfterDrop = false
  }

  _markSepDropped() {
    if (this.pendingSep) this.sepAfterDrop = true
  }

  _flushPendingSep(emitSentence) {
    if (!this.pendingSep) { this.sepAfterDrop = false; return }
    if (!this.sepAfterDrop || (emitSentence && SENTENCE_END_RE.test(this.pendingSep))) {
      this.out += this.pendingSep
    }
    this.pendingSep = ''
    this.sepAfterDrop = false
  }

  _cleanClause(text) {
    let hit = false
    let exact = false
    const out = _transformOutsideInline(text, (seg) => {
      let s = seg
      if (this.exactTemplateCleanup) {
        const before = s
        s = s.replace(EXACT_TEMPLATE_RE, '')
        if (s !== before) exact = true
      }
      if (DEFENSIVE_RE.test(s)) hit = true
      if (!this.clauseCleanup) s = s.replace(DEFENSIVE_RE_G, '')
      return s
    })
    if (this.clauseCleanup && hit) return { hit: true, exact, drop: true, text: '' }
    if (this.clauseCleanup && exact && out.replace(/[\s，,；;。！!？?、：:]/gu, '') === '') {
      return { hit: true, exact, drop: true, text: '' }
    }
    return { hit, exact, drop: false, text: out }
  }
}

function _resolveOptions(input = {}) {
  const c = input && typeof input === 'object' ? input : {}
  const requested = c.enabled === true
  const rawMode = String(c.mode ?? '').trim().toLowerCase()
  const valid = rawMode === 'shadow' || rawMode === 'enforce' || rawMode === 'off'
  const mode = valid ? rawMode : 'shadow'
  return {
    enabled: requested,
    mode,
    modeInvalid: !valid,
    clauseCleanup: c.clauseCleanup !== false,
    exactTemplateCleanup: c.exactTemplateCleanup !== false,
  }
}

export function mountDefensiveClean(ctx, rawConfig = {}) {
  const nested = rawConfig?.defensiveClean ?? rawConfig?.voiceGuard
  const input = nested === false ? { enabled: false, mode: 'off' } : (nested && typeof nested === 'object' ? nested : rawConfig)
  const cfg = _resolveOptions(input)
  const envOff = [ENV_SWITCH, ...ENV_ALIASES].some((k) => process.env[k] === '1')
  const preLogger = ctx?.logger ?? console
  if (cfg.modeInvalid) preLogger.warn?.('[defensive-clean] mode 缺失/未知，按 shadow 处理，不自动 enforce')
  if (!cfg.enabled || cfg.mode === 'off' || envOff) {
    const reason = cfg.mode === 'off' ? 'mode-off' : (envOff ? 'env-off' : 'disabled')
    preLogger.info?.('[defensive-clean] 已关闭（' + reason + '）')
    return { enabled: false, reason }
  }
  const gate = installStreamHook(ctx, {
    name,
    switchEnv: ENV_SWITCH,
    config: { ...cfg, enabled: true },
  })
  if (!gate.enabled) return { enabled: false, reason: gate.reason }
  const { logger } = gate
  const shadow = cfg.mode === 'shadow'

  const wrap = (options, next) => {
    const src = typeof next === 'function' ? next() : null
    if (!src || typeof src[Symbol.asyncIterator] !== 'function') return src
    return (async function* () {
      const filter = new DefensiveFilter(cfg)
      let lastText = null
      let filterOk = true
      let warned = false
      let flushed = false
      const warnOnce = (err) => {
        if (warned) return
        warned = true
        filterOk = false
        logger.warn?.('[defensive-clean] 跳过：' + (err instanceof Error ? err.message : String(err)))
      }
      for await (const chunk of src) {
        const type = chunk && typeof chunk === 'object' ? chunk.type : ''
        if (type === 'text-delta' && typeof chunk.text === 'string') {
          lastText = chunk
          if (!filterOk) { yield chunk; continue }
          try {
            const out = filter.push(chunk.text)
            if (shadow) {
              yield chunk
              continue
            }
            if (out !== '') {
              if (out === chunk.text) yield chunk
              else yield { ...chunk, text: out }
            }
          } catch (err) {
            warnOnce(err)
            yield chunk
          }
          continue
        }
        if (type === 'finish' || type === 'error') {
          if (filterOk) {
            try {
              const tail = filter.flush()
              flushed = true
              if (!shadow && tail !== '') {
                yield { ...(lastText ?? { type: 'text-delta' }), text: tail }
              }
            } catch (err) {
              warnOnce(err)
            }
          }
          yield chunk
          continue
        }
        if (filterOk) {
          try {
            const tail = filter.drain()
            if (!shadow && tail !== '') {
              yield { ...(lastText ?? { type: 'text-delta' }), text: tail }
            }
          } catch (err) {
            warnOnce(err)
          }
        }
        yield chunk
      }
      if (!flushed && filterOk) {
        try {
          const tail = filter.flush()
          if (!shadow && tail !== '') {
            yield { ...(lastText ?? { type: 'text-delta' }), text: tail }
          }
        } catch (err) {
          warnOnce(err)
        }
      }
      if (filter.hits > 0 || filter.exactHits > 0) {
        logger.info?.('[defensive-clean] 命中 hits=' + filter.hits + ' exact=' + filter.exactHits + ' mode=' + cfg.mode)
      }
    })()
  }

  const offStream = registerStream(ctx, wrap)
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => {
      if (typeof offStream === 'function') offStream()
    })
  }
  logger.info?.('[defensive-clean] 已挂：mode=' + cfg.mode +
    ' clauseCleanup=' + (cfg.clauseCleanup ? 'on' : 'off') +
    ' exactTemplateCleanup=' + (cfg.exactTemplateCleanup ? 'on' : 'off'))
  return { enabled: true, mode: cfg.mode }
}

export default { name, mount: mountDefensiveClean, DefensiveFilter }