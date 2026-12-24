#!/usr/bin/env node
/**
 * 做什么: context-guard 离线审计脚本——扫描 brain 会话 transcript,汇总峰值上下文占比、大工具输出块、CHECKPOINT 与重复整读(DupFullRead)次数
 * 入口: node scripts/audit.mjs [--window N] [--top N] [--id prefix] [--big N] [--brain dir]
 * 判据: node --check scripts/audit.mjs; verify-agy-plugins.mjs 中 audit path-normalize + DupFullRead 探针 PASS
 * 变更: 2026-12-14 终审返工: 统一 Windows 路径规范化与 DupFullRead 判据(仅整读->整读计重复)
 * ⚠ 踩过: 先局部切片再整读不算 DupFullRead; CHECKPOINT 后重置 readCounts
 */
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix } from "node:path";
import { StringDecoder } from "node:string_decoder";

const args = process.argv.slice(2);
// === 命令行参数与常量 ===
function getArg(flag, fallback) {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
}

function posIntArg(flag, fallback, rawOverride) {
  const raw = rawOverride !== undefined ? rawOverride : getArg(flag, String(fallback));
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

const WINDOW = posIntArg("--window", 512000, args.includes("--window") ? undefined : process.env.CONTEXT_GUARD_WINDOW);
const TOP = posIntArg("--top", 10);
const TARGET_ID = getArg("--id", "");
const BIG_BLOCK = posIntArg("--big", 12000);
const BRAIN_DIR = getArg("--brain", join(homedir(), ".gemini", "antigravity", "brain"));

/** 统一 Windows 路径分隔符(\->/)、压缩重复斜杠、盘符路径整体小写,防同文件两种写法被当不同路径 */
// === 会话日志审计分析 ===
function normalizeAuditPath(p) {
  let s = String(p || "").trim().replace(/\\/g, "/");
  if (!s) return "";
  if (s.startsWith("//")) s = "//" + posix.normalize(s.slice(2)).replace(/^\/+/, "");
  else s = posix.normalize(s);
  if (/^[A-Za-z]:\//.test(s)) s = s.toLowerCase();
  return s;
}

const TRANSCRIPT_CHUNK_BYTES = 64 * 1024;

function analyzeSession(convId, target, mtimeMs) {
  if (!target) return null;
  let fileSize = 0;
  let finalMtimeMs = mtimeMs;
  try {
    const st = statSync(target);
    if (!st.isFile()) return null;
    fileSize = st.size;
    if (!Number.isFinite(finalMtimeMs)) finalMtimeMs = st.mtimeMs;
  } catch {
    return null;
  }

  let peakTokens = 0;
  let lastTokens = 0;
  let totalGenericChars = 0;
  let bigBlocks = 0;
  let maxBlock = 0;
  let checkpoints = 0;
  let plannerTurns = 0;

  const readCounts = new Map();
  let dupReads = 0;

  const processLine = (rawLine) => {
    const ln = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!ln) return;
    let obj;
    try {
      obj = JSON.parse(ln);
    } catch {
      return;
    }

    if (obj.type === "CHECKPOINT") {
      checkpoints += 1;
      readCounts.clear();
    } else if (obj.type === "GENERIC") {
      const len = typeof obj.content === "string" ? obj.content.length : JSON.stringify(obj.content || "").length;
      totalGenericChars += len;
      if (len > maxBlock) maxBlock = len;
      if (len > BIG_BLOCK) bigBlocks += 1;
    } else if (obj.type === "PLANNER_RESPONSE") {
      plannerTurns += 1;
      const tot = (Number(obj.input_tokens) || 0) + (Number(obj.cache_read_tokens) || 0);
      if (tot > 0) {
        lastTokens = tot;
        if (tot > peakTokens) peakTokens = tot;
      }
      if (Array.isArray(obj.tool_calls)) {
        for (const tc of obj.tool_calls) {
          const name = tc?.name || tc?.tool_name || "";
          if (name === "read_file" || name === "view_file") {
            const a = tc?.args || tc?.arguments || {};
            const p = normalizeAuditPath(a.Path || a.AbsolutePath || a.path || "");
            if (!p) continue;
            const isFull = a.StartLine == null && a.EndLine == null && a.ByteOffset == null && a.ContentOffset == null;
            const prev = readCounts.get(p) || { fullSeen: false };
            // 仅当此前已有整读、当前又是整读才计DupFullRead;先局部切片再整读不算重复整读
            if (isFull) {
              if (prev.fullSeen) dupReads += 1;
              prev.fullSeen = true;
              readCounts.set(p, prev);
            } else if (!readCounts.has(p)) {
              readCounts.set(p, prev);
            }
          }
        }
      }
    }
  };

  let fd = -1;
  try {
    fd = openSync(target, "r");
    const buf = Buffer.allocUnsafe(TRANSCRIPT_CHUNK_BYTES);
    const decoder = new StringDecoder("utf8");
    let pos = 0;
    let carry = "";
    while (pos < fileSize) {
      const n = readSync(fd, buf, 0, Math.min(TRANSCRIPT_CHUNK_BYTES, fileSize - pos), pos);
      if (n <= 0) break;
      pos += n;
      carry += decoder.write(buf.subarray(0, n));
      const lines = carry.split("\n");
      carry = lines.pop() || "";
      for (const ln of lines) processLine(ln);
    }
    carry += decoder.end();
    if (carry) processLine(carry);
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }

  return {
    id: convId,
    shortId: convId.slice(0, 8),
    mtimeMs: finalMtimeMs,
    turns: plannerTurns,
    peakTokens,
    lastTokens,
    peakPct: (peakTokens / WINDOW) * 100,
    totalGenericK: Math.round(totalGenericChars / 1000),
    bigBlocks,
    maxBlockK: +(maxBlock / 1000).toFixed(1),
    dupReads,
    checkpoints,
  };
}

function fmtK(n) {
  return `${Math.round(n / 1000)}K`;
}

// === 审计报告主入口 ===
function main() {
  if (!existsSync(BRAIN_DIR)) {
    console.error(`Brain dir not found: ${BRAIN_DIR}`);
    process.exit(1);
  }

  let entries = readdirSync(BRAIN_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const full = join(BRAIN_DIR, d.name);
      const logsDir = join(full, ".system_generated", "logs");
      let target = "";
      let mtime = 0;
      for (const name of ["transcript_full.jsonl", "transcript.jsonl"]) {
        const p = join(logsDir, name);
        try {
          const st = statSync(p);
          if (!st.isFile()) continue;
          target = p;
          mtime = st.mtimeMs;
          break;
        } catch {
          // 忽略并发消失或不可读的日志
        }
      }
      return { id: d.name, path: full, target, mtime };
    })
    .filter((x) => x.mtime > 0);

  if (TARGET_ID) {
    entries = entries.filter((e) => e.id.startsWith(TARGET_ID));
  } else {
    entries.sort((a, b) => b.mtime - a.mtime);
    entries = entries.slice(0, TOP);
  }

  const rows = [];
  for (const e of entries) {
    const res = analyzeSession(e.id, e.target, e.mtime);
    if (res) rows.push(res);
  }

  if (rows.length === 0) {
    console.log("No matching sessions found.");
    return;
  }

  console.log(`Context Audit (window=${fmtK(WINDOW)}, bigBlock>${Math.round(BIG_BLOCK / 1000)}K, sessions=${rows.length})`);
  console.log(`ID       | Turns | PeakCtx (%${fmtK(WINDOW)}) | ToolOut | >${Math.round(BIG_BLOCK / 1000)}K | MaxBlk | DupFullRead | Ckpt`);
  console.log("---------+-------+-----------------+---------+------+--------+-------------+-----");
  for (const r of rows) {
    const peakStr = `${fmtK(r.peakTokens).padStart(5)} (${r.peakPct.toFixed(0).padStart(3)}%)`;
    console.log(
      `${r.shortId} | ${String(r.turns).padStart(5)} | ${peakStr.padStart(15)} | ${(r.totalGenericK + "K").padStart(7)} | ${String(r.bigBlocks).padStart(4)} | ${(r.maxBlockK + "K").padStart(6)} | ${String(r.dupReads).padStart(11)} | ${String(r.checkpoints).padStart(4)}`
    );
  }
}

main();
