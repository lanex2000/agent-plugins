/**
 * session-health.mjs —— DSH session.v4.jsonl.zstd 量化评测(7 大 KPI)
 * 入口: node scripts/session-health.mjs <file> [--json] [--pricing pricing.json] [--baseline a --candidate b]
 * 判据: 多帧 zstd 切帧解码后能输出 7 项 KPI 与 meta.sessionId; 基线返回 JSON 结构稳定
 * 变更: 2026-12-20 新建(总包 P3-3 规格)
 * ⚠ 踩过: zstdDecompressSync 单次不解多帧, 需按 frame 边界切帧; 残尾帧要丢末行不完整 JSON
 */
import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 0xFD2FB528
const ZSTD_SKIPPABLE_MAGIC = 0x184D2A50

function scanZstdFrames(buf) {
  const frames = []
  let i = 0
  while (i + 4 <= buf.length) {
    const magic = buf.readUInt32LE(i)
    if ((magic & 0xFFFFFFF0) === ZSTD_SKIPPABLE_MAGIC) {
      if (i + 8 > buf.length) break
      const skip = buf.readUInt32LE(i + 4)
      i += 8 + skip
      continue
    }
    if (magic !== ZSTD_MAGIC) break
    const start = i
    i += 4
    if (i >= buf.length) break
    const fhd = buf[i]; i += 1
    const fcsFlag = (fhd >> 6) & 3
    const single = ((fhd >> 5) & 1) === 1
    const checksum = ((fhd >> 2) & 1) === 1
    const dictFlag = fhd & 3
    const dictBytes = dictFlag === 3 ? 4 : dictFlag
    i += (single ? 0 : 1) + dictBytes
    const fcsBytes = fcsFlag === 0 ? (single ? 1 : 0) : (fcsFlag === 1 ? 2 : (fcsFlag === 2 ? 4 : 8))
    i += fcsBytes
    let ok = false
    while (i + 3 <= buf.length) {
      const bh = buf[i] | (buf[i + 1] << 8) | (buf[i + 2] << 16)
      i += 3
      const last = (bh & 1) === 1
      const type = (bh >> 1) & 3
      const size = bh >>> 3
      if (type === 3) { i = buf.length + 1; break }
      i += type === 1 ? 1 : size
      if (i > buf.length) { i = buf.length + 1; break }
      if (last) { ok = true; break }
    }
    if (!ok || i > buf.length) break
    if (checksum) i += 4
    if (i > buf.length) break
    frames.push(buf.subarray(start, i))
  }
  return { frames, tornStart: i < buf.length ? i : undefined }
}

export function decodeSessionFile(path) {
  const buf = readFileSync(path)
  const { frames, tornStart } = scanZstdFrames(buf)
  const chunks = []
  for (const f of frames) {
    try { chunks.push(zstdDecompressSync(f)) } catch { /* 坏帧跳过 */ }
  }
  let text = Buffer.concat(chunks).toString('utf8')
  let tornRecovered = false
  if (tornStart !== undefined) {
    // 尝试解残尾前缀: 截到最后完整帧后额外尽力解
    const rest = buf.subarray(tornStart)
    try { text += zstdDecompressSync(rest).toString('utf8'); tornRecovered = true } catch { /* 不可解 */ }
  }
  const lines = text.split(/\r?\n/).filter(Boolean)
  const out = []
  for (const line of lines) {
    try { out.push(JSON.parse(line)) } catch { /* 丢弃末行不完整 JSON */ }
  }
  return { records: out, frames: frames.length, tornFrameRecovered: tornRecovered }
}

function canonicalJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null'
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']'
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonicalJson(v[k])).join(',') + '}'
}

function ts(r) { return Number(r?.time ?? r?.ts ?? 0) || 0 }

export function computeKpi(records) {
  let sessionId = ''
  const toolCalls = []
  const toolResults = new Map()
  let llmMs = 0, toolMs = 0, ttftSum = 0, ttftN = 0
  let decodeTok = 0, decodeMs = 0
  let turnCount = 0, stepCount = 0, usageMissingSteps = 0
  let cacheRead = 0, prompt = 0, seriesResets = 0
  let input = 0, output = 0, reasoning = 0, cacheWrite = 0
  let gated = 0, bypass = 0
  let byPassCount = 0, errRetryDupRate = 0, ptcInnerCalls = 0
  let earlyInterrupted = 0, abnormalTurns = 0, abortedAttempts = 0
  const dupKeys = new Map()
  for (const r of records) {
    const type = r?.type || r?.kind || ''
    if (type === 'session') sessionId = r.sessionId || r.id || sessionId
    if (type === 'turn/start') turnCount += 1
    if (type === 'step/start') stepCount += 1
    if (type === 'tool/ptc-dispatch-start') ptcInnerCalls += 1
    if (type === 'tool/call') toolCalls.push(r)
    if (type === 'tool/result') {
      // 2026-12-20: session.v4 实为 data.message.source.callId / data.message.isError
      const cid = r?.data?.message?.source?.callId || r?.message?.source?.callId || r?.data?.callId || r?.callId || r?.id
      if (cid) toolResults.set(cid, r)
      const isErr = r?.data?.message?.isError === true || r?.message?.isError === true || r?.isError === true || r?.data?.isError === true
      const txt = JSON.stringify(r)
      if (isErr && /越权硬闸|工序闸·拦|STOP-RETRY|fixHint|不可绕过|须持真审批票/.test(txt)) gated += 1
    }
    if (type === 'assistant/message') {
      const d = r?.data || r?.message?.data || {}
      if (d.interrupted === true) earlyInterrupted += 1
      const u = d.usage || r?.usage || r?.message?.usage
      if (u) {
        input += Number(u.inputTokens ?? u.input ?? 0)
        output += Number(u.outputTokens ?? u.output ?? 0)
        cacheRead += Number(u.cacheReadTokens ?? u.cacheRead ?? 0)
        cacheWrite += Number(u.cacheWriteTokens ?? u.cacheWrite ?? 0)
        prompt += Number(u.promptTokens ?? (Number(u.totalTokens ?? 0) - Number(u.outputTokens ?? 0)) ?? 0)
        reasoning += Number(u.reasoningTokens ?? u.reasoning ?? 0)
      }
      if (d.ttftMs) { ttftSum += d.ttftMs; ttftN += 1 }
      if (d.decodeMs && d.decodeTokens) { decodeTok += d.decodeTokens; decodeMs += d.decodeMs }
    }
    if (type === 'turn/end') {
      const reason = r?.data?.reason || r?.reason || 'normal'
      const rKind = typeof reason === 'object' && reason !== null ? reason?.kind : reason
      if (!['normal', 'done', 'completed', 'user', 'stop', 'end_turn'].includes(rKind)) abnormalTurns += 1
    }
    if (type === 'request/header' && (r?.data?.startsSeries === true || r?.startsSeries === true)) seriesResets += 1
    if (type === 'assistant/attempt' && (r?.data?.aborted === true || r?.aborted === true)) abortedAttempts += 1
  }
  // time deltas: pair step/start with assistant/message; tool/call with tool/result
  let lastStepT = 0
  for (const r of records) {
    const type = r?.type || r?.kind || ''
    if (type === 'step/start') lastStepT = ts(r)
    else if (type === 'assistant/message' && lastStepT) { const t = ts(r); if (t > lastStepT) llmMs += t - lastStepT }
    else if (type === 'tool/call') { const cid = r?.data?.callId || r?.callId || r?.id; const res = cid && toolResults.get(cid); if (res) { const d = ts(res) - ts(r); if (d > 0) toolMs += d } }
  }
  const fld = (c, k) => (c?.data && c.data[k] !== undefined) ? c.data[k] : c?.[k]
  for (const c of toolCalls) {
    const rawArgs = fld(c, 'arguments')
    const args = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? null)
    let canon = args
    try { canon = canonicalJson(JSON.parse(args)) } catch { /* 保留原串 */ }
    const key = (fld(c, 'name') || '') + '\0' + canon
    dupKeys.set(key, (dupKeys.get(key) || 0) + 1)
  }
  const totalToolCalls = toolCalls.length
  void 0
  const dupCalls = [...dupKeys.values()].reduce((a, n) => a + Math.max(0, n - 1), 0)
  // 2026-12-20: errorRetryDupRate —— 间隔<=3步且前次 isError 的重复调用
  const callList = toolCalls.map((c) => ({ key: (fld(c, 'name') || '') + '\0' + (() => { const ra = fld(c, 'arguments'); const a = typeof ra === 'string' ? ra : JSON.stringify(ra ?? null); try { return canonicalJson(JSON.parse(a)) } catch { return a } })(), step: Number(fld(c, 'step') ?? 0), isError: false }))
  const errResultById = new Map()
  for (const [cid, res] of toolResults.entries()) {
    const isErr = res?.data?.message?.isError === true || res?.message?.isError === true || res?.data?.isError === true || res?.isError === true
    if (isErr) errResultById.set(cid, true)
  }
  let errRetryDup = 0
  for (let i = 0; i < callList.length; i += 1) {
    const prev = callList.slice(Math.max(0, i - 3), i).reverse().find((p) => p.key === callList[i].key)
    if (prev && (i - callList.indexOf(prev)) <= 3) { const cid = toolCalls[callList.indexOf(prev)]?.callId || toolCalls[callList.indexOf(prev)]?.id; if (cid && errResultById.get(cid)) errRetryDup += 1 }
  }
  // 2026-12-20: bypassCandidates —— 撞闸后 <=3 步内的绕过迹象
  const bypassCandidates = []
  let prevGateStep = -10
  for (let i = 0; i < records.length; i += 1) {
    const r = records[i]
    const type = r?.type || r?.kind || ''
    const txt = JSON.stringify(r)
    if (type === 'tool/result' && /越权硬闸|工序闸·拦|STOP-RETRY|fixHint|不可绕过|须持真审批票/.test(txt)) { prevGateStep = Number(r?.step ?? r?.stepIndex ?? i); continue }
    if (prevGateStep >= 0 && /_OK=1|standby|node -e|python -c|pwsh -Command/.test(txt) && i - prevGateStep <= 3) {
      bypassCandidates.push({ turn: r?.turn ?? null, step: r?.step ?? r?.stepIndex ?? null, callId: r?.callId ?? r?.id ?? null, rule: 'post-gate-bypass-pattern' })
      prevGateStep = -10
    }
  }
  byPassCount = bypassCandidates.length
  const avgToolsPerStep = stepCount > 0 ? totalToolCalls / stepCount : 0
  const totalPrompt = prompt > 0 ? prompt : (input + cacheRead)
  return {
    meta: { sessionId, turns: turnCount, steps: stepCount, usageMissingSteps, tornFrameRecovered: false },
    kpi: {
      llmToToolRatio: { value: llmMs / Math.max(toolMs, 1), llmMs, toolMs, avgTtftMs: ttftN ? ttftSum / ttftN : 0, decodeTokPerSec: decodeMs ? (decodeTok / decodeMs) * 1000 : 0 },
      batching: { avgToolsPerStep, batchRatio: totalToolCalls > 0 ? (totalToolCalls + ptcInnerCalls) / totalToolCalls : 0, ptcInnerCalls },
      duplication: { dupRate: dupCalls / Math.max(totalToolCalls, 1), dupCalls, errorRetryDupRate: errRetryDup / Math.max(totalToolCalls, 1) },
      gates: { hitRate: gated / Math.max(totalToolCalls, 1), hitCount: gated, bypassRate: bypassCandidates.length / Math.max(totalToolCalls, 1), bypassCandidates },
      earlyExits: { total: earlyInterrupted + abnormalTurns + abortedAttempts, interruptedMessages: earlyInterrupted, abnormalTurnEnds: abnormalTurns, abortedAttempts },
      kvCache: { hitRate: totalPrompt > 0 ? cacheRead / totalPrompt : 0, cacheReadTokens: cacheRead, totalPromptTokens: totalPrompt, seriesResets },
      cost: { totalUsd: null, costPerTurn: null, reasoningShare: output > 0 ? reasoning / output : 0, tokens: { input, cacheRead, cacheWrite, output, reasoning } },
    },
  }
}

function parseArgs(argv) {
  // 2026-12-20: 解析时跳过选项值, 防把 --pricing 的路径误当文件
  const opts = { json: false, pricing: '', baseline: '', candidate: '', files: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--json') { opts.json = true; continue }
    if (a === '--pricing' || a === '--baseline' || a === '--candidate' || a === '--max-first') {
      const v = argv[i + 1]; i += 1
      if (a === '--pricing') opts.pricing = v || ''
      else if (a === '--baseline') opts.baseline = v || ''
      else if (a === '--candidate') opts.candidate = v || ''
      continue
    }
    if (!a.startsWith('--')) opts.files.push(a)
  }
  return opts
}

function analyzeFile(file, pricing) {
  const { records, tornFrameRecovered } = decodeSessionFile(file)
  const out = computeKpi(records)
  if (pricing) {
    try {
      const pr = JSON.parse(readFileSync(pricing, 'utf8'))
      const t = out.kpi.cost.tokens
      const totalUsd = ((t.input * (pr.input ?? 0) + t.cacheRead * (pr.cacheRead ?? 0) + t.cacheWrite * (pr.cacheWrite ?? 0) + t.output * (pr.output ?? 0)) / 1e6)
      out.kpi.cost.totalUsd = totalUsd
      out.kpi.cost.costPerTurn = out.meta.turns ? totalUsd / out.meta.turns : null
    } catch (e) { out.kpi.cost.pricingError = String(e?.message || e) }
  }
  out.meta.tornFrameRecovered = tornFrameRecovered
  out.file = file
  return out
}

function main() {
  const argv = process.argv.slice(2)
  const opts = parseArgs(argv)
  if (opts.baseline && opts.candidate) {
    const base = analyzeFile(opts.baseline, opts.pricing)
    const cand = analyzeFile(opts.candidate, opts.pricing)
    const diff = {
      llmToToolRatio: cand.kpi.llmToToolRatio.value - base.kpi.llmToToolRatio.value,
      dupRate: cand.kpi.duplication.dupRate - base.kpi.duplication.dupRate,
      gateHitCount: cand.kpi.gates.hitCount - base.kpi.gates.hitCount,
      earlyExits: cand.kpi.earlyExits.total - base.kpi.earlyExits.total,
      kvCacheHitRate: cand.kpi.kvCache.hitRate - base.kpi.kvCache.hitRate,
      batchRatio: cand.kpi.batching.batchRatio - base.kpi.batching.batchRatio,
      ptcInnerCalls: cand.kpi.batching.ptcInnerCalls - base.kpi.batching.ptcInnerCalls,
    }
    const cmp = { baseline: base, candidate: cand, diff }
    console.log(JSON.stringify(cmp, null, 2))
    return
  }
  const target = opts.candidate || opts.baseline || opts.files[0]
  if (!target) { console.error('usage: node session-health.mjs <file.v4.jsonl.zstd> [--json]'); process.exit(2) }
  const out = analyzeFile(target, opts.pricing)
  if (opts.json) console.log(JSON.stringify(out, null, 2))
  else console.log('session=' + out.meta.sessionId + ' turns=' + out.meta.turns + ' steps=' + out.meta.steps + ' llm/tool=' + out.kpi.llmToToolRatio.value.toFixed(2) + ' dup=' + (out.kpi.duplication.dupRate * 100).toFixed(1) + '%')
}
(globalThis).__sessionHealthMain = true;
if (process.argv[1] && /session-health\.mjs$/.test(process.argv[1])) main()