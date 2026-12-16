/**
 * 做什么:context-guard PostToolUse写时截断——仅当真实读到本次工具落盘的output.txt且超阈值时,完整原文另存并返回overwriteResult;读不到严格fail-open输出{}
 * 入口:node output-guard.mjs(stdin JSON: {toolCall, stepIdx, artifactDirectoryPath, conversationId, ...})
 * 判据:node --check hooks/output-guard.mjs;超10KB落盘+overwriteResult;缺文件/未超阈值/已含横幅均输出{}
 * 契约:Antigravity PostToolUse stdin不含原始输出,stdout只允许{}或{overwriteResult:string};不虚构内容,不空白覆盖
 * 变更:2026-12-14架构升级新建;阈值CONTEXT_GUARD_OUTPUT_MAX覆写(默认10240字节)
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readStdinJson } from "./lib.mjs";

const DEFAULT_MAX = 10240;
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

function main() {
  const payload = readStdinJson();
  const artifactDir = typeof payload?.artifactDirectoryPath === "string" ? payload.artifactDirectoryPath.trim() : "";
  const rawStep = payload?.stepIdx;
  const stepIdx = typeof rawStep === "number" ? rawStep : (/^\d+$/.test(String(rawStep ?? "")) ? Number(rawStep) : NaN);
  if (!artifactDir || !Number.isInteger(stepIdx) || stepIdx < 0) return out({});
  const convRaw = String(payload?.conversationId || "default");
  const convSafe = convRaw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 8) || "default";
  // 优先(且按契约仅)从Antigravity落盘的步骤输出文件读原文;读不到一律fail-open
  const outputPath = join(artifactDir, ".system_generated", "steps", String(stepIdx), "output.txt");
  let text = "";
  try {
    if (!existsSync(outputPath)) return out({});
    const st = statSync(outputPath);
    if (!st.isFile()) return out({});
    text = readFileSync(outputPath, "utf8");
  } catch {
    return out({});
  }
  if (!text || text.startsWith(TRUNC_MARK) || text.startsWith("[output-guard 已截断")) return out({});
  const limit = maxBytes();
  const bytes = Buffer.byteLength(text, "utf8");
  const chars = text.length;
  if (bytes <= limit && chars <= limit) return out({});

  const spillDir = join(artifactDir, "scratch", "tool-outputs");
  const spillPath = join(spillDir, `${convSafe}-step${stepIdx}.txt`);
  const tmpPath = `${spillPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(spillDir, { recursive: true });
    writeFileSync(tmpPath, text, "utf8");
    renameSync(tmpPath, spillPath);
  } catch {
    try { unlinkSync(tmpPath); } catch { /* 临时件可能尚未写出 */ }
    return out({}); // fail-open:落盘失败宁可不动原结果
  }

  const logical = text.replace(/\r\n/g, "\n").split("\n");
  if (logical.length > 0 && logical[logical.length - 1] === "") logical.pop();
  const lineCount = logical.length;
  const headRaw = logical.slice(0, HEAD_LINES).join("\n");
  const tailRaw = logical.slice(-TAIL_LINES).join("\n");
  const head = clip(headRaw, HEAD_CHARS);
  const tail = clipTail(tailRaw, TAIL_CHARS);
  const preview = [
    `${TRUNC_MARK} | 原字节:${bytes}B | 行数:${lineCount} | 完整输出已落盘:${spillPath}`,
    `（输出超过阈值 ${limit}；下面仅头尾预览，按行精读请用 read_file 分段读取落盘文件，勿整份重读）`,
    "----- 头部预览 -----",
    head,
    "----- 尾部预览 -----",
    tail,
    `----- 预览结束；完整原文 ${bytes}B/${lineCount}行 见 ${spillPath} -----`,
  ].join("\n");
  out({ overwriteResult: preview });
}

try {
  main();
} catch {
  out({});
}
