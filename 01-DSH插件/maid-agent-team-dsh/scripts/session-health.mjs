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
  let earlyInterrupted = 0, abnormalTurns = 0, abortedAttempts = 0
  const dupKeys = new Map()
  for (const r of records) {
    const type = r?.type || r?.kind || ''
    if (type === 'session') sessionId = r.sessionId || r.id || sessionId
    if (type === 'turn/start') turnCount += 1
    if (type === 'step/start') stepCount += 1
    if (type === 'tool/call') toolCalls.push(r)
    if (type === 'tool/result') {
      const cid = r?.message?.source?.callId || r?.callId || r?.id
      if (cid) toolResults.set(cid, r)
      const isErr = r?.isError === true || r?.data?.isError === true || r?.message?.data?.isError === true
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
      if (!['normal', 'done', 'completed', 'user'].includes(reason)) abnormalTurns += 1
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
    else if (type === 'tool/call') { const cid = r?.callId || r?.id; const res = cid && toolResults.get(cid); if (res) { const d = ts(res) - ts(r); if (d > 0) toolMs += d } }
  }
  for (const c of toolCalls) {
    const args = typeof c?.arguments === 'string' ? c.arguments : JSON.stringify(c?.arguments ?? null)
    const key = (c?.name || '') + '\0' + args
    dupKeys.set(key, (dupKeys.get(key) || 0) + 1)
  }
  const totalToolCalls = toolCalls.length
  const dupCalls = [...dupKeys.values()].reduce((a, n) => a + Math.max(0, n - 1), 0)
  const avgToolsPerStep = stepCount > 0 ? totalToolCalls / stepCount : 0
  const totalPrompt = prompt > 0 ? prompt : (input + cacheRead)
  return {
    meta: { sessionId, turns: turnCount, steps: stepCount, usageMissingSteps, tornFrameRecovered: false },
    kpi: {
      llmToToolRatio: { value: llmMs / Math.max(toolMs, 1), llmMs, toolMs, avgTtftMs: ttftN ? ttftSum / ttftN : 0, decodeTokPerSec: decodeMs ? (decodeTok / decodeMs) * 1000 : 0 },
      batching: { avgToolsPerStep, batchRatio: totalToolCalls > 0 ? 1 - dupCalls / totalToolCalls : 0, ptcInnerCalls: 0 },
      duplication: { dupRate: dupCalls / Math.max(totalToolCalls, 1), dupCalls, errorRetryDupRate: 0 },
      gates: { hitRate: gated / Math.max(totalToolCalls, 1), hitCount: gated, bypassRate: bypass, bypassCandidates: [] },
      earlyExits: { total: earlyInterrupted + abnormalTurns + abortedAttempts, interruptedMessages: earlyInterrupted, abnormalTurnEnds: abnormalTurns, abortedAttempts },
      kvCache: { hitRate: totalPrompt > 0 ? cacheRead / totalPrompt : 0, cacheReadTokens: cacheRead, totalPromptTokens: totalPrompt, seriesResets },
      cost: { totalUsd: null, costPerTurn: null, reasoningShare: output > 0 ? reasoning / output : 0, tokens: { input, cacheRead, cacheWrite, output, reasoning } },
    },
  }
}

function main() {
  const argv = process.argv.slice(2)
  const json = argv.includes('--json')
  const positional = argv.filter((a) => !a.startsWith('--'))
  const files = []
  for (let i = 0; i < argv.length; i += 1) {
    if ((argv[i] === '--baseline' || argv[i] === '--candidate') && argv[i + 1]) files.push(argv[i + 1])
  }
  const target = files[0] || positional[0]
  if (!target) { console.error('usage: node session-health.mjs <file.v4.jsonl.zstd> [--json]'); process.exit(2) }
  const { records, tornFrameRecovered } = decodeSessionFile(target)
  const out = computeKpi(records)
  out.meta.tornFrameRecovered = tornFrameRecovered
  out.file = target
  if (json) console.log(JSON.stringify(out, null, 2))
  else console.log('session=' + out.meta.sessionId + ' turns=' + out.meta.turns + ' steps=' + out.meta.steps + ' llm/tool=' + out.kpi.llmToToolRatio.value.toFixed(2) + ' dup=' + (out.kpi.duplication.dupRate * 100).toFixed(1) + '%')
}
(globalThis).__sessionHealthMain = true;
if (process.argv[1] && /session-health\.mjs$/.test(process.argv[1])) main()