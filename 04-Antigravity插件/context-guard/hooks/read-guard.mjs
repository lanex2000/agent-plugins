/**
 * 做什么: context-guard PreToolUse 读文件护栏——对超大未切片/过宽切片自动收口,对单行超长文本拒读并引导 ByteOffset,并拦截同压缩周期内的重复大段读取
 * 入口: node hooks/read-guard.mjs (stdin JSON: {conversationId, transcriptPath, toolCall:{args:{Path,StartLine,EndLine,ByteOffset}}})
 * 判据: node --check hooks/read-guard.mjs; verify-agy-plugins.mjs 中 read-guard * 全部 PASS
 * 变更: 2026-12-14 架构升级: tx* 增量偏移持久化 + 稀疏大文件收口与重复读拦截 + StartLine>800 护栏 + 倒挂区间归一与 >4KB 平均行长压限
 * ⚠ 踩过: 压缩周期变化必须同步清 state.alerted,否则 budget-watch 见 compactions 相等跳过重置导致警报哑火; 锁超时 fail-open 且不落盘
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { extname } from "node:path";
import {
  acquireStateLock,
  syncCompactions,
  loadState,
  normalizeFilePath,
  readStdinJson,
  saveState,
} from "./lib.mjs";

// Tunable thresholds (env-overridable)
// === 读文件阈值与二进制表 ===
function envPosInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}
const MAX_FULL_READ_LINES = envPosInt("CONTEXT_GUARD_MAX_LINES", 400);
const MAX_FULL_READ_BYTES = envPosInt("CONTEXT_GUARD_MAX_BYTES", 24 * 1024);
const AUTO_SLICE_END = envPosInt("CONTEXT_GUARD_SLICE_END", 200);
const MAX_SLICE_SPAN = envPosInt("CONTEXT_GUARD_MAX_SLICE_SPAN", 250);
const DUP_GUARD_MIN_LINES = envPosInt("CONTEXT_GUARD_DUP_MIN_LINES", 150);
const LONG_LINE_AVG_BYTES = 4096;
const MAX_TRACKED_READS = 80;

const BINARY_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".tiff", ".svgz",
  ".pdf", ".mp3", ".wav", ".ogg", ".flac", ".m4a", ".mp4", ".mov", ".mkv", ".avi", ".webm",
  ".zip", ".gz", ".bz2", ".xz", ".7z", ".tar", ".rar",
  ".exe", ".dll", ".so", ".dylib", ".bin", ".wasm", ".pyc", ".class",
  ".sqlite", ".sqlite3", ".db", ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
]);

function out(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

// === 二进制检测与行数统计 ===
function isLikelyBinary(filePath) {
  const ext = extname(filePath).toLowerCase();
  if (BINARY_EXTS.has(ext)) return true;
  let fd = -1;
  try {
    const buf = Buffer.allocUnsafe(4096);
    fd = openSync(filePath, "r");
    const n = readSync(fd, buf, 0, 4096, 0);
    // 先识别 UTF-16LE (FF FE) / UTF-16BE (FE FF) BOM，避免其中的 \0 字节被误判为二进制
    if (n >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
      return false;
    }
    for (let i = 0; i < n; i += 1) {
      if (buf[i] === 0) return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

const LARGE_SAMPLE_BYTES = 64 * 1024;

function countLinesFast(filePath, maxSize = 2 * 1024 * 1024) {
  const st = statSync(filePath);
  if (st.size > maxSize) {
    let fd = -1;
    try {
      const sampleLen = Math.min(LARGE_SAMPLE_BYTES, st.size);
      const buf = Buffer.allocUnsafe(sampleLen);
      fd = openSync(filePath, "r");
      const n = readSync(fd, buf, 0, sampleLen, 0);
      let newlines = 0;
      for (let i = 0; i < n; i += 1) {
        if (buf[i] === 10) newlines += 1;
      }
      if (newlines === 0) {
        return {
          size: st.size,
          lines: 1,
          mtimeMs: Math.trunc(st.mtimeMs),
          exact: false,
          singleLongLine: true,
          avgLineBytes: st.size,
        };
      }
      const avgLineBytes = n / newlines;
      const lines = Math.max(newlines, Math.ceil(st.size / avgLineBytes));
      return {
        size: st.size,
        lines,
        mtimeMs: Math.trunc(st.mtimeMs),
        exact: false,
        singleLongLine: false,
        avgLineBytes,
      };
    } catch {
      return { size: st.size, lines: Math.ceil(st.size / 40), mtimeMs: Math.trunc(st.mtimeMs), exact: false };
    } finally {
      if (fd >= 0) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  }
  const buf = readFileSync(filePath);
  // 尾随 \n 不再多算 1 行;逻辑行数 = 换行数 + (末字节非换行 ? 1 : 0)
  let newlines = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 10) newlines += 1;
  }
  const lines = buf.length === 0 ? 0 : newlines + (buf[buf.length - 1] === 10 ? 0 : 1);
  return { size: st.size, lines, mtimeMs: Math.trunc(st.mtimeMs), exact: true };
}

/** tx字段+compaction计数快照:用来判断本轮syncCompactions是否真的改了需要持久化的状态 */
function stateTxKey(state) {
  return JSON.stringify([state.compactions, state.txPath, state.txSize, state.txMtimeMs, state.txCarry]);
}

function toPosInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function isContinuationOffset(v) {
  if (typeof v === "number") return Number.isInteger(v) && v > 0;
  if (typeof v === "string") return /^0*[1-9]\d*$/.test(v.trim());
  return false;
}

function isZeroOffset(v) {
  if (typeof v === "number") return v === 0;
  if (typeof v === "string") return /^0+$/.test(v.trim());
  return false;
}

// === 读文件守卫主入口 ===
function main() {
  const payload = readStdinJson();
  const args = payload?.toolCall?.args || {};
  const filePath = args.Path || args.AbsolutePath || args.path;

  if (!filePath || typeof filePath !== "string" || !existsSync(filePath)) {
    return out({ decision: "allow" });
  }

  // 仅正整数续读分块(>0)放行, ByteOffset:0 / ContentOffset:0 仍须经过护栏
  if (isContinuationOffset(args.ByteOffset) || isContinuationOffset(args.ContentOffset)) {
    return out({ decision: "allow" });
  }
  if (isLikelyBinary(filePath)) {
    return out({ decision: "allow" });
  }

  let info;
  try {
    info = countLinesFast(filePath);
  } catch {
    return out({ decision: "allow" });
  }

  const reqStart = toPosInt(args.StartLine);
  const reqEnd = toPosInt(args.EndLine);
  const isFullRead = reqStart === null && reqEnd === null;

  const convId = payload?.conversationId || "default";

  const normPath = normalizeFilePath(filePath);
  let effStart = reqStart ?? 1;
  // 省略 EndLine 时从 effStart 起最多给 800 行, 防止 StartLine>800 时 effEnd<effStart 绕过 Guard 1
  let effEnd = reqEnd ?? Math.min(info.lines || 1, effStart + 800 - 1);
  let overwrite = null;
  if (reqStart !== null && reqEnd !== null && reqEnd < reqStart) {
    // 倒挂区间主动 overwrite 归一，避免下游工具异常或记录坏区间
    effEnd = effStart;
    overwrite = { StartLine: effStart, EndLine: effEnd };
  } else if (effEnd < effStart) {
    effEnd = effStart;
  }

  const isOversizedFile = info.lines > MAX_FULL_READ_LINES || info.size > MAX_FULL_READ_BYTES;
  // 单行超长文本(如压缩JSON)按行切片无意义:仅带 ByteOffset/ContentOffset=0 分块首读时放行,否则拒绝行号整读并引导分块
  if (isOversizedFile && (info.singleLongLine || info.lines <= 1)) {
    if (isZeroOffset(args.ByteOffset) || isZeroOffset(args.ContentOffset)) {
      return out({ decision: "allow" });
    }
    return out({
      decision: "deny",
      reason: `[Context Guard] 该文件为单行超长文本（约 ${Math.round(info.size / 1024)}KB，无法按行号切成有意义的小段），请改用 ByteOffset 从 0 起分块读取，或先用命令行/检索提取所需片段`,
    });
  }

  // 平均行长 >4KB 的 2+ 行超大文件按字节预算压缩最大行数
  const avgLineBytes = Number.isFinite(info.avgLineBytes) && info.avgLineBytes > 0
    ? info.avgLineBytes
    : (info.lines > 0 ? info.size / info.lines : 0);
  const byteCappedSpan = isOversizedFile && info.lines >= 2 && avgLineBytes > LONG_LINE_AVG_BYTES
    ? Math.max(1, Math.floor(MAX_FULL_READ_BYTES / avgLineBytes))
    : null;

  // Guard 1: Auto-slice oversized un-sliced reads OR overly wide slices (0 extra turns)
  if (isOversizedFile && isFullRead) {
    effStart = 1;
    // 稀疏大文件(总行数<200但字节>24KB)按真实行数收口, 不输出 1-200 假区间
    const cap = byteCappedSpan !== null ? Math.min(AUTO_SLICE_END, byteCappedSpan) : AUTO_SLICE_END;
    effEnd = Math.min(info.lines || 1, cap);
    overwrite = { StartLine: effStart, EndLine: effEnd };
  } else if (byteCappedSpan !== null && effEnd - effStart + 1 > byteCappedSpan) {
    effEnd = Math.max(effStart, Math.min(info.lines || 1, effStart + byteCappedSpan - 1));
    overwrite = { StartLine: effStart, EndLine: effEnd };
  } else if (isOversizedFile && effEnd - effStart + 1 > MAX_SLICE_SPAN) {
    effEnd = Math.max(effStart, Math.min(info.lines || 1, effStart + AUTO_SLICE_END - 1));
    overwrite = { StartLine: effStart, EndLine: effEnd };
  }

  const spanLines = Math.max(1, effEnd - effStart + 1);

  const buildOverwriteRes = () => ({
    decision: "allow",
    overwrite,
    reason: `[Context Guard] 目标文件共 ${info.exact ? "" : "~"}${info.lines} 行（${Math.round(info.size / 1024)}KB），已自动收口为 ${effStart}-${effEnd} 行；如需后续段落请按行号分段读取`,
  });

  const release = acquireStateLock(convId);
  if (!release.acquired) return out(overwrite ? buildOverwriteRes() : { decision: "allow" });
  try {
    const state = loadState(convId);
    const prevCompactions = state.compactions;
    const txBefore = stateTxKey(state);
    // 增量偏移持久化在 state.tx*, 新进程可 0 字节读复用或只扫新增字节
    const compactions = syncCompactions(state, payload?.transcriptPath);
    const stateDirty = txBefore !== stateTxKey(state);
    if (prevCompactions !== compactions) {
      state.reads = [];
      // 压缩周期变化同步清alerted,否则budget-watch见compactions相等跳过重置,65/80/90警报永久哑火
      state.alerted = [];
    }

    // Guard 2: Block redundant full/large re-reads of unmodified files within same compaction epoch
    // 只追踪会进入重复读判据的读取(>=DUP_GUARD_MIN_LINES 或稀疏大文件整读), 避免小切片挤掉大文件记录
    const sparseFullRead = isOversizedFile && effStart === 1 && effEnd >= (info.lines || 1);
    const shouldTrackRead = spanLines >= DUP_GUARD_MIN_LINES || sparseFullRead;
    if (shouldTrackRead) {
      const dup = state.reads.find(
        (r) =>
          r.p === normPath &&
          r.m === info.mtimeMs &&
          r.s <= effStart &&
          r.e >= effEnd
      );
      if (dup) {
        // deny早退:仅tx/compaction有变动才落盘,无变动不写;普通成功路径统一在末尾落盘一次
        if (stateDirty) saveState(convId, state);
        return out({
          decision: "deny",
          reason:
            `[Context Guard] 该文件第 ${effStart}-${effEnd} 行已在本会话读取过（已读区间 ${dup.s}-${dup.e}）且文件未修改，` +
            `请直接复用上下文已有信息；若确需复核某段细节，请将范围收窄至 ≤80 行局部片段`,
        });
      }
      state.reads.push({ p: normPath, m: info.mtimeMs, s: effStart, e: effEnd });
      if (state.reads.length > MAX_TRACKED_READS) {
        state.reads = state.reads.slice(-MAX_TRACKED_READS);
      }
    }
    if (stateDirty || shouldTrackRead) saveState(convId, state);

    if (overwrite) {
      return out({
        decision: "allow",
        overwrite,
        reason: `[Context Guard] 目标文件共 ${info.exact ? "" : "~"}${info.lines} 行（${Math.round(info.size / 1024)}KB），已自动收口为 ${effStart}-${effEnd} 行；如需后续段落请按行号分段读取`,
      });
    }

    return out({ decision: "allow" });
  } finally {
    release();
  }
}

try {
  main();
} catch {
  out({ decision: "allow" });
}
