/**
 * 做什么:context-guard PostToolUse写时截断——仅当真实读到本次工具落盘的output.txt且超阈值时,完整原文另存并返回overwriteResult;读不到严格fail-open输出{}
 * 入口:node output-guard.mjs(stdin JSON: {toolCall, stepIdx, artifactDirectoryPath, conversationId, ...})
 * 判据:node --check hooks/output-guard.mjs;超10KB落盘+overwriteResult;缺文件/未超阈值/已含横幅均输出{}
 * 契约:Antigravity PostToolUse stdin不含原始输出,stdout只允许{}或{overwriteResult:string};不虚构内容,不空白覆盖
 * 变更:2026-12-14架构升级新建;2026-12-17 P1:落盘改copyFileSync+renameSync,超2MB仅读头尾64KB生成预览,加48h惰性清理
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { readStdinJson, renameWithRetry } from "./lib.mjs";

// === 截断常量与输出辅助 ===
const DEFAULT_MAX = 10240;
const LARGE_FILE_BYTES = 2 * 1024 * 1024;
const SLICE_BYTES = 64 * 1024;
const PRUNE_AGE_MS = 48 * 3600 * 1000;
const TRUNC_MARK = "[Context Guard · 工具输出已截断";
const HEAD_LINES = 30;
const TAIL_LINES = 15;
const HEAD_CHARS = 2000;
const TAIL_CHARS = 1200;

function out(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function maxBytes() {
  const raw = Number(process.env.CONTEXT_GUARD_OUTPUT_MAX);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_MAX;
}

function clip(s, max) {
  return s.length > max ? s.slice(0, max) + " …" : s;
}

function clipTail(s, max) {
  return s.length > max ? "… " + s.slice(-max) : s;
}

// === 大文件首尾读取与清理 ===
function trimUtf8End(buf) {
  let end = buf.length;
  let back = 0;
  while (end > 0 && back < 4 && (buf[end - 1] & 0xc0) === 0x80) {
    end -= 1;
    back += 1;
  }
  if (end > 0) {
    const lead = buf[end - 1];
    let needed = 0;
    if ((lead & 0xe0) === 0xc0) needed = 2;
    else if ((lead & 0xf0) === 0xe0) needed = 3;
    else if ((lead & 0xf8) === 0xf0) needed = 4;
    if (needed > 0 && (buf.length - (end - 1)) < needed) {
      return buf.subarray(0, end - 1);
    }
  }
  return buf;
}

function trimUtf8Start(buf) {
  let start = 0;
  while (start < buf.length && start < 3 && (buf[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start);
}

function readHeadTail(filePath, size) {
  let fd = -1;
  try {
    fd = openSync(filePath, "r");
    const headLen = Math.min(SLICE_BYTES, size);
    const headBuf = Buffer.allocUnsafe(headLen);
    const hn = readSync(fd, headBuf, 0, headLen, 0);
    const headSlice = hn < size ? trimUtf8End(headBuf.subarray(0, hn)) : headBuf.subarray(0, hn);
    const tailLen = Math.min(SLICE_BYTES, size);
    const tailStart = Math.max(0, size - tailLen);
    const tailBuf = Buffer.allocUnsafe(tailLen);
    const tn = readSync(fd, tailBuf, 0, tailLen, tailStart);
    const tailSlice = tailStart > 0 ? trimUtf8Start(tailBuf.subarray(0, tn)) : tailBuf.subarray(0, tn);
    return {
      headText: headSlice.toString("utf8"),
      tailText: tailSlice.toString("utf8"),
      sampleBytes: headSlice.length + tailSlice.length,
    };
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

const PRUNE_MAX_FILES = 500;
const PRUNE_MAX_BYTES = 200 * 1024 * 1024;
const PRUNE_TARGET_RATIO = 0.8;

function pruneOldSpills(spillDir, keepPath) {
  try {
    const cutoff = Date.now() - PRUNE_AGE_MS;
    const kept = [];
    let totalBytes = 0;
    let keepCount = 0;
    const normKeep = process.platform === "win32" ? String(keepPath || "").toLowerCase() : keepPath;
    for (const name of readdirSync(spillDir)) {
      const full = join(spillDir, name);
      try {
        const st = lstatSync(full);
        if (!st.isFile()) continue;
        if ((process.platform === "win32" ? full.toLowerCase() : full) === normKeep) {
          totalBytes += st.size;
          keepCount = 1;
          continue;
        }
        if (st.mtimeMs < cutoff) {
          unlinkSync(full);
          continue;
        }
        totalBytes += st.size;
        kept.push({ full, size: st.size, mtimeMs: st.mtimeMs });
      } catch { /* ignore */ }
    }
    if (kept.length + keepCount > PRUNE_MAX_FILES || totalBytes > PRUNE_MAX_BYTES) {
      const targetFiles = Math.floor(PRUNE_MAX_FILES * PRUNE_TARGET_RATIO);
      const targetBytes = Math.floor(PRUNE_MAX_BYTES * PRUNE_TARGET_RATIO);
      kept.sort((a, b) => a.mtimeMs - b.mtimeMs);
      let remFiles = kept.length + keepCount;
      for (const item of kept) {
        if (remFiles <= targetFiles && totalBytes <= targetBytes) break;
        try {
          unlinkSync(item.full);
          remFiles -= 1;
          totalBytes -= item.size;
        } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}

// === 输出截断主入口 ===
function main() {
  const payload = readStdinJson();
  const artifactDir = typeof payload?.artifactDirectoryPath === "string" ? payload.artifactDirectoryPath.trim() : "";
  const rawStep = payload?.stepIdx;
  const stepIdx = typeof rawStep === "number" ? rawStep : (/^\d+$/.test(String(rawStep ?? "")) ? Number(rawStep) : NaN);
  if (!artifactDir || !Number.isInteger(stepIdx) || stepIdx < 0) return out({});
  const convRaw = String(payload?.conversationId || "default");
  const convPrefix = convRaw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 8) || "default";
  const convHash = createHash("sha256").update(convRaw).digest("hex").slice(0, 8);
  const convSafe = `${convPrefix}-${convHash}`;
  // 优先(且按契约仅)从Antigravity落盘的步骤输出文件读原文;读不到一律fail-open
  const outputPath = join(artifactDir, ".system_generated", "steps", String(stepIdx), "output.txt");
  let bytes = 0;
  try {
    if (!existsSync(outputPath)) return out({});
    const st = statSync(outputPath);
    if (!st.isFile() || st.size <= 0) return out({});
    bytes = st.size;
  } catch {
    return out({});
  }

  const limit = maxBytes();
  if (bytes <= limit) return out({});

  let head = "";
  let tail = "";
  let lineLabel = "";
  try {
    if (bytes > LARGE_FILE_BYTES) {
      const { headText, tailText, sampleBytes } = readHeadTail(outputPath, bytes);
      if (!headText || headText.startsWith(TRUNC_MARK) || headText.startsWith("[output-guard 已截断")) return out({});
      const headNorm = headText.replace(/\r\n/g, "\n");
      const tailNorm = tailText.replace(/\r\n/g, "\n");
      const headLogical = headNorm.split("\n");
      const tailLogical = tailNorm.split("\n");
      if (tailLogical.length > 0 && tailLogical[tailLogical.length - 1] === "") tailLogical.pop();
      head = clip(headLogical.slice(0, HEAD_LINES).join("\n"), HEAD_CHARS);
      tail = clipTail(tailLogical.slice(-TAIL_LINES).join("\n"), TAIL_CHARS);
      const hasNewline = headNorm.includes("\n") || tailNorm.includes("\n");
      if (!hasNewline) {
        lineLabel = "1（单行超长）";
      } else {
        const sampleLines = Math.max(1, headLogical.length + tailLogical.length);
        const denom = Math.max(1, sampleBytes || (SLICE_BYTES * 2));
        const estLines = Math.max(sampleLines, Math.round(bytes / (denom / sampleLines)));
        lineLabel = `~${estLines}`;
      }
    } else {
      const text = readFileSync(outputPath, "utf8");
      if (!text || text.startsWith(TRUNC_MARK) || text.startsWith("[output-guard 已截断")) return out({});
      const logical = text.replace(/\r\n/g, "\n").split("\n");
      if (logical.length > 0 && logical[logical.length - 1] === "") logical.pop();
      lineLabel = String(logical.length);
      head = clip(logical.slice(0, HEAD_LINES).join("\n"), HEAD_CHARS);
      tail = clipTail(logical.slice(-TAIL_LINES).join("\n"), TAIL_CHARS);
    }
  } catch {
    return out({});
  }

  const spillDir = join(artifactDir, "scratch", "tool-outputs");
  const spillPath = join(spillDir, `${convSafe}-step${stepIdx}.txt`);
  const tmpPath = `${spillPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(spillDir, { recursive: true });
    copyFileSync(outputPath, tmpPath);
    renameWithRetry(tmpPath, spillPath);
  } catch {
    try { unlinkSync(tmpPath); } catch { /* 临时件可能尚未写出 */ }
    return out({}); // fail-open:落盘失败宁可不动原结果
  }
  pruneOldSpills(spillDir, spillPath);

  const preview = [
    `${TRUNC_MARK} | 原字节:${bytes}B | 行数:${lineLabel} | 完整输出已落盘:${spillPath}`,
    `（输出超过阈值 ${limit}；下面仅头尾预览，按行精读请用 read_file 分段读取落盘文件，勿整份重读）`,
    "----- 头部预览 -----",
    head,
    "----- 尾部预览 -----",
    tail,
    `----- 预览结束；完整原文 ${bytes}B/${lineLabel}行 见 ${spillPath} -----`,
  ].join("\n");
  out({ overwriteResult: preview });
}

try {
  main();
} catch {
  out({});
}
