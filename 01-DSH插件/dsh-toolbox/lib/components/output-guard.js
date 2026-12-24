/**
 * 做什么:components/output-guard.js —— 超长工具输出写时落盘截断护栏(保Prefix Cache不二次改写历史)
 * 入口:NAME、MARKER、LIMITS、isExemptTool、isCommandTool、truncateText、guardResult、cleanupSpills、startCleanupTimer
 * 判据:node --check;node test/output-guard.cases.mjs末行CASES PASS;红=超长未截/短输出误截/破代理对/改写豁免工具/清理误删
 * 变更:2026-12-20(Gemini 4 Neon) 收敛:写时单次截断<=6800字(低于tool-result-pruner 8192)+落盘+TTL/LRU双上限清理;行数截断增加8KB字节下限(MIN_LINE_TRUNC_BYTES=8192);兼容MCP content数组、多槽总长预算分摊HARD_CAP(非命令JSON<=6800字免截对齐预算)、结构化横幅(改指宿主read并兼容旧ops_read_file)与首行FULL_OUTPUT_OK;中段关键错误行最多摘录8行;导出LIMITS供post-execute复用
 * ⚠ 踩过:只可在tools/execute返回瞬间写时截断,绝不在llm/stream改写历史;嵌套PTC须靠结构化横幅防二次截断
 */
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DSH_SCRATCH } from "../../../_shared/core/dsh-paths.mjs";
import { bjTimestamp } from "../../../_shared/core/obs-writer.mjs";
import { toolName } from "./shared.js";

// === 常量与阈值表 ===
export const NAME = "output-guard";
export const MARKER = "[output-guard 已截断";
const SHORT_MARKER = "[输出已截断]";

const MARKER_BANNER_RE = /\[output-guard 已截断 \| 原长:\d+B\/\d+字\/\d+行 \| 工具:[a-z0-9_-]+ \| (?:完整输出已落盘:[^|\]]+|落盘跳过) \| 按需用read(?:\/ops_read_file)?分片读取\]/;
const FULL_OK_LINE_RE = /^\s*(?:\/\/\s*|#\s*)?FULL_OUTPUT_OK(?:\s*=\s*1)?\s*(?:\r?\n|$)/;

const DEFAULT_MAX_BYTES = 20480;
const CMD_MAX_BYTES = 16384;
const MAX_CHARS = 7168;
const MAX_LINES = 180;
const MIN_LINE_TRUNC_BYTES = 8192;
const HEAD_LINES = 60;
const HEAD_MAX_CHARS = 3800;
const TAIL_LINES = 35;
const TAIL_MAX_CHARS = 2000;
const HARD_CAP = 6800;
const JSON_EXEMPT_MAX_CHARS = 6800;

// 供 tools/post-execute 复用同一套截断口径,避免两处阈值漂移
export const LIMITS = { max: MAX_CHARS, head: HEAD_MAX_CHARS, tail: TAIL_MAX_CHARS, hardCap: HARD_CAP };

const DEFAULT_MAX_SPILL_BYTES = 200 * 1024 * 1024;
const DEFAULT_MAX_SPILL_FILES = 500;
const CLEANUP_EVERY_WRITES = 50;
const CLEANUP_INTERVAL_MS = 30 * 60 * 1000;

const TEXT_SLOTS = ["stdout", "stderr", "output", "text", "content", "result", "logs", "error", "stack"];
const ERROR_SLOTS = new Set(["error", "stack"]);
const ERROR_SLOT_MIN_BUDGET = 480;
const ERROR_SLOT_MIN_BODY = 120;
// 含 ops_read_files 与 ops_inspect_local_file 豁免截断
const EXEMPT_EXACT = new Set([
  "read", "read_file", "view_file", "ops_read_file", "ops_read_files", "ops_inspect_local_file",
  "write", "edit", "ops_write_file", "ops_edit_file", "ops_replace", "ops_batch", "apply_patch",
  "ask_user_question", "exit_plan_mode", "spawn_teammate", "skill",
  "dsh_find",
]);
const CMD_TOOL_RE = /^(run_code|shell|bash|pwsh|pwsh_local|ops_bash|ops_job_output|job_output|terminal_send|run_command|cmd|exec)$/i;
const SPILL_NAME_RE = /^\d{6}-[a-z0-9_-]+-[0-9a-f]{8}\.(txt|json)$/;
const DATE_DIR_RE = /^\d{8}$/;

let writeCount = 0;
let lastCleanupAt = Date.now();

// === 工具判定与文本辅助 ===
export function isExemptTool(name) {
  const n = String(name || "").toLowerCase();
  if (!n) return false;
  if (EXEMPT_EXACT.has(n)) return true;
  return /^maid_/i.test(n) || /^todo_/i.test(n);
}

export function isCommandTool(name) {
  return CMD_TOOL_RE.test(String(name || ""));
}

/** 代理对安全前切:避免在UTF-16高代理处腰斩导致孤立代理 */
function safeSliceHead(str, maxLen) {
  if (maxLen <= 0) return "";
  if (str.length <= maxLen) return str;
  let end = maxLen;
  const code = str.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return str.slice(0, Math.max(0, end));
}

/** 代理对安全后切:避免在UTF-16低代理处腰斩 */
function safeSliceTail(str, maxLen) {
  if (maxLen <= 0) return "";
  if (str.length <= maxLen) return str;
  let start = str.length - maxLen;
  const code = str.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  return str.slice(Math.min(str.length, start));
}

function isValidJsonString(str) {
  const t = str.trim();
  if (!t || (t[0] !== "{" && t[0] !== "[")) return false;
  try { JSON.parse(t); return true; } catch { return false; }
}

function sanitizeToolToken(name) {
  const s = String(name || "tool").toLowerCase().replace(/[^a-z0-9_-]/g, "_").replace(/^_+|_+$/g, "").slice(0, 32);
  return s || "tool";
}

function bjDateTimeParts() {
  const ts = bjTimestamp();
  const m = ts.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2}):(\d{2})/);
  if (m) return { day: m[1] + m[2] + m[3], hms: m[4] + m[5] + m[6] };
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return {
    day: String(d.getFullYear()) + p(d.getMonth() + 1) + p(d.getDate()),
    hms: p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()),
  };
}

// === 落盘与清理 ===
function defaultSpillRoot(opts) {
  return (opts && opts.spillRoot) || join(DSH_SCRATCH, "tool-outputs");
}

function writeSpillFile(text, tool, ext, opts) {
  try {
    const root = defaultSpillRoot(opts);
    const { day, hms } = bjDateTimeParts();
    const dir = join(root, day);
    mkdirSync(dir, { recursive: true });
    const hash8 = createHash("sha256").update(text, "utf8").digest("hex").slice(0, 8);
    const fname = hms + "-" + sanitizeToolToken(tool) + "-" + hash8 + "." + ext;
    const full = join(dir, fname);
    writeFileSync(full, text, "utf8");
    writeCount += 1;
    const now = Date.now();
    if (writeCount % CLEANUP_EVERY_WRITES === 0 || now - lastCleanupAt >= CLEANUP_INTERVAL_MS) {
      const t = setTimeout(() => { cleanupSpills(opts); }, 0);
      if (typeof t.unref === "function") t.unref();
    }
    return full.replace(/\\/g, "/");
  } catch {
    /* 可吞:落盘失败fail-open,不让临时目录异常阻断工具调用 */
    return null;
  }
}

/** 清理落盘文件:TTL(默认24h)与LRU(200MB/500件裁至80%)双上限,只删严格匹配正则的落盘件 */
export function cleanupSpills(opts = {}) {
  lastCleanupAt = Date.now();
  const root = defaultSpillRoot(opts);
  const ttlH = Number(process.env.DSH_OUT_GUARD_TTL_H);
  const ttlMs = Number.isFinite(opts.ttlMs) ? opts.ttlMs : ((Number.isFinite(ttlH) && ttlH > 0 ? ttlH : 24) * 3600 * 1000);
  const maxBytes = Number.isFinite(opts.maxBytes) ? opts.maxBytes : DEFAULT_MAX_SPILL_BYTES;
  const maxFiles = Number.isFinite(opts.maxFiles) ? opts.maxFiles : DEFAULT_MAX_SPILL_FILES;
  let removed = 0;
  try {
    const days = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && DATE_DIR_RE.test(d.name));
    const kept = [];
    const now = Date.now();
    for (const d of days) {
      const dirPath = join(root, d.name);
      let entries = [];
      try { entries = readdirSync(dirPath, { withFileTypes: true }); } catch { /* 可吞:并发目录消失 */ continue; }
      for (const e of entries) {
        if (!e.isFile() || !SPILL_NAME_RE.test(e.name)) continue;
        const fp = join(dirPath, e.name);
        let st;
        try { st = statSync(fp); } catch { /* 可吞:并发已删 */ continue; }
        if (ttlMs >= 0 && now - st.mtimeMs > ttlMs) {
          try { rmSync(fp, { force: true }); removed += 1; } catch { /* 可吞:文件占用下次再清 */ }
        } else {
          kept.push({ fp, mtimeMs: st.mtimeMs, size: st.size });
        }
      }
      try {
        if (readdirSync(dirPath).length === 0) rmdirSync(dirPath);
      } catch { /* 可吞:非空或并发写入 */ }
    }
    let totalBytes = kept.reduce((s, f) => s + f.size, 0);
    if (kept.length > maxFiles || totalBytes > maxBytes) {
      kept.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const targetFiles = Math.floor(maxFiles * 0.8);
      const targetBytes = Math.floor(maxBytes * 0.8);
      let count = kept.length;
      for (const f of kept) {
        if (count <= targetFiles && totalBytes <= targetBytes) break;
        try {
          rmSync(f.fp, { force: true });
          removed += 1;
          count -= 1;
          totalBytes -= f.size;
        } catch { /* 可吞:单文件删除失败继续清其余 */ }
      }
    }
  } catch {
    /* 可吞:落盘根目录尚不存在或不可读时跳过 */
  }
  return { removed };
}

/** 启动3秒后异步清理一次(unref不阻塞退出,返回清理句柄供ctx.effect卸载) */
export function startCleanupTimer(opts = {}) {
  const delayMs = Number.isFinite(opts.startupDelayMs) ? opts.startupDelayMs : 3000;
  const timer = setTimeout(() => { cleanupSpills(opts); }, delayMs);
  if (typeof timer.unref === "function") timer.unref();
  return () => clearTimeout(timer);
}

// === 截断与预算分配 ===
function exceedsThreshold(text, isCmd) {
  const maxBytes = isCmd ? CMD_MAX_BYTES : DEFAULT_MAX_BYTES;
  const bytes = Buffer.byteLength(text, "utf8");
  const chars = text.length;
  const lines = text.split("\n");
  // MAX_LINES 增加 8KB 字节下限,防短输出或<8KB中文日志因超180行被误截断
  const over = bytes > maxBytes || chars > MAX_CHARS || (lines.length > MAX_LINES && bytes > MIN_LINE_TRUNC_BYTES);
  return { over, bytes, chars, lines };
}

// === 结构目录与按范围并取(先目录、后并取) ===
const TOC_MD_HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const TOC_CODE_DEF_RE = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?\s+([A-Za-z_$][\w$]*)|class\s+([A-Za-z_$][\w$]*)|def\s+([A-Za-z_]\w*))\b/;
const TOC_CONST_FN_RE = /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/;

/**
 * 扫描长文/大代码生成轻量结构目录索引(章节/函数/类 + 起止行号 + 字数)
 * @param {string} text
 * @param {{ maxItems?: number }} [opts]
 */
export function buildStructureIndex(text, opts = {}) {
  if (typeof text !== "string" || !text) return { totalLines: 0, totalChars: 0, items: [], formatted: "" };
  const maxItems = Number.isFinite(opts.maxItems) && opts.maxItems > 0 ? Math.min(48, Math.trunc(opts.maxItems)) : 24;
  const lines = text.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  const raw = [];
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = /^\s*(`{3,})/.exec(line);
    if (fenceMatch) {
      const len = fenceMatch[1].length;
      if (fenceLen === 0) fenceLen = len;
      else if (len >= fenceLen && /^\s*`{3,}\s*$/.test(line)) fenceLen = 0;
      continue;
    }
    if (fenceLen > 0) continue;
    const md = TOC_MD_HEADING_RE.exec(line);
    if (md) {
      raw.push({ line: i + 1, kind: "h" + md[1].length, title: safeSliceHead(md[2].trim(), 60) });
      continue;
    }
    const trimmed = line.trim();
    const def = TOC_CODE_DEF_RE.exec(trimmed);
    if (def) {
      const sym = def[1] || def[2] || def[3];
      const kind = def[2] ? "class" : "fn";
      raw.push({ line: i + 1, kind, title: sym });
      continue;
    }
    const cfn = TOC_CONST_FN_RE.exec(trimmed);
    if (cfn) {
      raw.push({ line: i + 1, kind: "fn", title: cfn[1] });
    }
  }
  const items = raw.slice(0, maxItems).map((it, idx) => {
    const nextLine = idx + 1 < raw.length ? raw[idx + 1].line - 1 : lines.length;
    const endLine = Math.max(it.line, nextLine);
    let chars = 0;
    for (let ln = it.line - 1; ln < endLine && ln < lines.length; ln += 1) chars += lines[ln].length + 1;
    return { line: it.line, endLine, chars, kind: it.kind, title: it.title };
  });
  const formatted = items.length
    ? "[结构目录 " + items.length + "/" + raw.length + " 项]\n"
      + items.map((it) => `L${it.line}-L${it.endLine} (${it.chars}字) [${it.kind}] ${it.title}`).join("\n")
    : "";
  return { totalLines: lines.length, totalChars: lines.reduce((sum, l) => sum + l.length, 0) + Math.max(0, lines.length - 1), items, formatted };
}

/**
 * 按行号范围一次并取多个非重叠切片(1-indexed, 闭区间)
 * @param {string} text
 * @param {Array<[number, number] | { start: number, end: number }>} ranges
 */
export function extractLineRanges(text, ranges = []) {
  if (typeof text !== "string" || !text || !Array.isArray(ranges) || !ranges.length) return [];
  const lines = text.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  const normalized = [];
  for (const r of ranges) {
    const s = Array.isArray(r) ? Number(r[0]) : Number(r?.start);
    const e = Array.isArray(r) ? Number(r[1]) : Number(r?.end);
    if (!Number.isFinite(s) || !Number.isFinite(e)) continue;
    const lo = Math.min(Math.trunc(s), Math.trunc(e));
    const hi = Math.max(Math.trunc(s), Math.trunc(e));
    const start = Math.max(1, Math.min(lines.length, lo));
    const end = Math.max(start, Math.min(lines.length, hi));
    normalized.push({ start, end });
  }
  normalized.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const cur of normalized) {
    const last = merged[merged.length - 1];
    if (last && cur.start <= last.end + 1) {
      last.end = Math.max(last.end, cur.end);
    } else {
      merged.push({ ...cur });
    }
  }
  return merged.map((seg) => ({
    start: seg.start,
    end: seg.end,
    lines: seg.end - seg.start + 1,
    text: lines.slice(seg.start - 1, seg.end).join("\n"),
  }));
}

/** 纯文本截断与落盘:保证返回总长<=cap(默认6800字),代理对安全且带结构化幂等哨兵 */
export function truncateText(text, meta = {}) {
  const tool = meta.tool || "tool";
  const isCmd = meta.isCmd != null ? Boolean(meta.isCmd) : isCommandTool(tool);
  const cap = Number.isFinite(meta.hardCap) && meta.hardCap > 0 ? Math.min(HARD_CAP, Math.floor(meta.hardCap)) : HARD_CAP;
  const forceTrunc = Boolean(meta.forceTrunc);
  if (typeof text !== "string" || !text) return { changed: false, text };
  if (text === SHORT_MARKER || text.includes("\n" + SHORT_MARKER + "\n") || MARKER_BANNER_RE.test(text) || FULL_OK_LINE_RE.test(text)) return { changed: false, text };
  const check = meta.check || exceedsThreshold(text, isCmd);
  if (!check.over && !(forceTrunc && text.length > cap)) return { changed: false, text };
  const validJson = typeof meta.isJson === "boolean" ? meta.isJson : isValidJsonString(text);
  // 非命令工具小 JSON 原样放行(<=6800字),超预算(>6800字)或多块超出总预算时照常落盘截断防撑爆上下文
  if (!isCmd && validJson && text.length <= JSON_EXEMPT_MAX_CHARS && !meta.exceededBudget) return { changed: false, text };

  const ext = validJson ? "json" : "txt";
  const spillPath = meta.skipSpill ? null : writeSpillFile(text, tool, ext, meta);
  const banner = "\n\n" + MARKER
    + " | 原长:" + check.bytes + "B/" + check.chars + "字/" + check.lines.length + "行"
    + " | 工具:" + sanitizeToolToken(tool)
    + (spillPath ? (" | 完整输出已落盘:" + spillPath) : " | 落盘跳过")
    + " | 按需用read分片读取]\n\n";

  let head = check.lines.length <= 2
    ? safeSliceHead(text, HEAD_MAX_CHARS)
    : safeSliceHead(check.lines.slice(0, HEAD_LINES).join("\n"), HEAD_MAX_CHARS);
  let tail = check.lines.length <= 2
    ? safeSliceTail(text, TAIL_MAX_CHARS)
    : safeSliceTail(check.lines.slice(-TAIL_LINES).join("\n"), TAIL_MAX_CHARS);
  // 若被省略中段含 FAIL/Error/Traceback 等关键错误行，摘出至多 8 行独立保留，防被尾部切片裁掉
  let midErrBlock = '';
  if (check.lines.length > HEAD_LINES + TAIL_LINES) {
    const ERR_LINE_RE = /(?:^|[\s\[(])(?:FAIL|FAILED|ERROR|Error:|TypeError:|ReferenceError:|SyntaxError:|AssertionError|Traceback|Exception|FATAL|panic:|ENOENT|EACCES|EPERM)/;
    const mid = check.lines.slice(HEAD_LINES, check.lines.length - TAIL_LINES);
    const errHits = [];
    for (let i = 0; i < mid.length && errHits.length < 8; i += 1) {
      if (ERR_LINE_RE.test(mid[i])) errHits.push('L' + (HEAD_LINES + i + 1) + ': ' + safeSliceHead(mid[i], 160));
    }
    if (errHits.length > 0) {
      midErrBlock = '[中段关键错误行摘录]\n' + errHits.join('\n') + '\n---\n';
    }
  }
  // 非 JSON 长文/大代码落盘时附带紧凑结构目录(先目录、后并取), 预算受控不突破 HARD_CAP
  let tocBlock = '';
  if (!validJson && spillPath && check.lines.length > HEAD_LINES + TAIL_LINES) {
    const toc = buildStructureIndex(text, { maxItems: 16 });
    if (toc.items.length >= 2) {
      tocBlock = toc.formatted + '\n---\n';
    }
  }

  const preserveHeadTail = Boolean(meta.preserveHeadTail);
  const effectiveCap = Math.min(cap, text.length);
  let usedBanner = banner;
  let avail = Math.max(0, effectiveCap - usedBanner.length);
  if (preserveHeadTail && avail < ERROR_SLOT_MIN_BODY) {
    const compactSep = "\n" + SHORT_MARKER + "\n";
    usedBanner = compactSep;
    avail = Math.min(text.length, Math.max(ERROR_SLOT_MIN_BODY, effectiveCap - usedBanner.length));
  }
  const errBudget = midErrBlock ? Math.min(midErrBlock.length, Math.floor(avail * 0.35)) : 0;
  const usedErr = errBudget > 0 ? safeSliceHead(midErrBlock, errBudget) : '';
  const remAfterErr = Math.max(0, avail - usedErr.length);
  const tocBudget = tocBlock ? Math.min(tocBlock.length, Math.floor(remAfterErr * 0.2)) : 0;
  const usedToc = tocBudget > 0 ? safeSliceHead(tocBlock, tocBudget) : '';
  const bodyAvail = Math.max(0, remAfterErr - usedToc.length);
  if (head.length + tail.length > bodyAvail) {
    const hMax = Math.floor(bodyAvail * 0.65);
    const tMax = Math.max(0, bodyAvail - hMax);
    head = safeSliceHead(head, hMax);
    tail = safeSliceTail(tail, tMax);
  }
  // 极窄预算(avail===0)保留完整极简标记保障幂等;error/stack绝不塌缩为SHORT_MARKER
  const out = (avail > 0 || preserveHeadTail) ? (head + usedBanner + usedErr + usedToc + tail) : SHORT_MARKER;
  const fixHint = spillPath
    ? (usedToc
      ? '先看上方[结构目录], 再用 read(file_path:"' + spillPath + '",offset:起始行,limit:行数) 并发按需读取'
      : '用 read(file_path:"' + spillPath + '",offset:1,limit:200) 分片读落盘全文,或传 no_truncate:true 重跑')
    : '缩小输出范围或传 no_truncate:true / 首行加 FULL_OUTPUT_OK 重跑';
  const finalText = preserveHeadTail
    ? out
    : (avail > 0 ? (out.length <= cap ? out : safeSliceHead(out, cap)) : out);
  return {
    changed: true,
    text: finalText,
    bytes: check.bytes,
    chars: check.chars,
    lines: check.lines.length,
    spillPath,
    fixHint,
  };
}

/** 按水填法把HARD_CAP公平分摊到多槽/多块,防止合并总长突破8192 */
function allocateBudgets(entries, isCmd) {
  const totalChars = entries.reduce((s, e) => s + e.text.length, 0);
  const overTotal = totalChars > HARD_CAP;
  const budgets = new Array(entries.length).fill(HARD_CAP);
  const exceededBudget = new Array(entries.length).fill(false);
  const precomputed = entries.map(() => ({ isJson: undefined, check: undefined }));
  if (!overTotal || entries.length <= 1) return { overTotal, budgets, exceededBudget, precomputed };
  // 非命令工具 JSON 豁免槽按 item.len 预扣 remaining,可截断槽扣 min(item.len, effectiveShare) 防预算浪费
  let remaining = HARD_CAP;
  let jsonCount = 0;
  const order = [];
  for (let idx = 0; idx < entries.length; idx += 1) {
    const t = entries[idx].text;
    // 与 truncateText 保持一致:<=JSON_EXEMPT_MAX_CHARS 且扣除其余非豁免槽最低 SHORT_MARKER 预算后仍装得下才豁免
    const nonJsonReserve = Math.max(0, entries.length - 1 - jsonCount) * SHORT_MARKER.length;
    let jsonHit = false;
    if (!isCmd && t.length <= JSON_EXEMPT_MAX_CHARS && t.length <= (remaining - nonJsonReserve)) {
      const isJson = isValidJsonString(t);
      precomputed[idx].isJson = isJson;
      jsonHit = isJson;
    }
    if (jsonHit) {
      budgets[idx] = t.length;
      remaining -= t.length;
      jsonCount += 1;
    } else {
      exceededBudget[idx] = true;
      order.push({ idx, len: t.length });
    }
  }
  order.sort((a, b) => a.len - b.len);
  const floorByIdx = new Map();
  let floorTotal = 0;
  for (const item of order) {
    const ent = entries[item.idx];
    if (ent.preserveHeadTail) {
      const f = Math.min(item.len, ERROR_SLOT_MIN_BUDGET);
      floorByIdx.set(item.idx, f);
      floorTotal += f;
    }
  }
  if (floorTotal > remaining && floorTotal > 0) {
    const scale = remaining / floorTotal;
    floorTotal = 0;
    for (const [idx, f] of floorByIdx.entries()) {
      const scaled = Math.max(1, Math.floor(f * scale));
      floorByIdx.set(idx, scaled);
      floorTotal += scaled;
    }
  }
  let pool = Math.max(0, remaining - floorTotal);
  let left = order.length;
  for (const item of order) {
    const ent = entries[item.idx];
    const minFloor = floorByIdx.get(item.idx) || 0;
    const share = Math.max(1, Math.floor(pool / left));
    const effectiveShare = minFloor + share;
    const check = exceedsThreshold(ent.text, isCmd);
    precomputed[item.idx].check = check;
    const fitWithoutTrunc = item.len <= effectiveShare && !check.over;
    budgets[item.idx] = fitWithoutTrunc ? item.len : effectiveShare;
    const extraUsed = Math.max(0, Math.min(item.len, effectiveShare) - minFloor);
    pool = Math.max(0, pool - extraUsed);
    left -= 1;
  }
  return { overTotal, budgets, exceededBudget, precomputed };
}

function isPlainObject(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

// === 对外入口 ===
/** 拦截tools/execute返回值:支持string/ContentBlock数组/Plain Object(含MCP content数组与data.stderr)/原始值,全程fail-open */
export function guardResult(exec, res, opts = {}) {
  try {
    if (res == null) return res;
    if (process.env.OUTPUT_GUARD_OFF === "1") return res;
    const mode = String(opts.mode || "block").toLowerCase();
    if (mode === "off") return res;
    const args = exec && typeof exec.arguments === "object" && exec.arguments ? exec.arguments : {};
    if (args.no_truncate === true) return res;
    const tool = (exec && exec._tool) || toolName(exec);
    if (isExemptTool(tool)) return res;

    const isCmd = isCommandTool(tool);
    const warnOnly = mode === "warn";
    const meta = { tool, isCmd, spillRoot: opts.spillRoot, skipSpill: warnOnly, ttlMs: opts.ttlMs, maxBytes: opts.maxBytes, maxFiles: opts.maxFiles };
    const reportHit = (r) => {
      if (typeof opts.emit === "function") {
        opts.emit({
          source: warnOnly ? (NAME + ":warn") : NAME,
          detail: (warnOnly ? "WARN " : "TRUNC ") + tool + " " + r.bytes + "B/" + r.chars + "c/" + r.lines + "L" + (r.spillPath ? (" -> " + r.spillPath) : ""),
          ...(r.fixHint ? { fixHint: r.fixHint } : {}),
        });
      }
    };

    if (typeof res === "string") {
      const r = truncateText(res, meta);
      if (!r.changed) return res;
      reportHit(r);
      return warnOnly ? res : r.text;
    }

    if (Array.isArray(res)) {
      const entries = [];
      for (let i = 0; i < res.length; i += 1) {
        const item = res[i];
        if (item && typeof item === "object" && !Array.isArray(item) && item.type === "text" && typeof item.text === "string") {
          entries.push({ i, text: item.text });
        }
      }
      if (!entries.length) return res;
      const { overTotal, budgets, exceededBudget, precomputed } = allocateBudgets(entries, isCmd);
      let anyChanged = false;
      const mapped = res.slice();
      for (let k = 0; k < entries.length; k += 1) {
        const { i, text } = entries[k];
        const pre = precomputed[k];
        const r = truncateText(text, { ...meta, hardCap: budgets[k], forceTrunc: overTotal, exceededBudget: exceededBudget[k], isJson: pre.isJson, check: pre.check });
        if (!r.changed) continue;
        anyChanged = true;
        reportHit(r);
        if (!warnOnly) mapped[i] = { ...res[i], text: r.text };
      }
      return anyChanged && !warnOnly ? mapped : res;
    }

    if (isPlainObject(res)) {
      const entries = [];
      for (const slot of TEXT_SLOTS) {
        if (typeof res[slot] === "string") entries.push({ kind: "slot", slot, text: res[slot], preserveHeadTail: ERROR_SLOTS.has(slot) });
      }
      if (Array.isArray(res.content)) {
        for (let i = 0; i < res.content.length; i += 1) {
          const item = res.content[i];
          if (item && typeof item === "object" && !Array.isArray(item) && item.type === "text" && typeof item.text === "string") {
            entries.push({ kind: "mcp", i, text: item.text });
          }
        }
      }
      if (isPlainObject(res.data)) {
        for (const sub of ["stdout", "stderr", "error", "stack", "text", "output", "result", "content"]) {
          if (typeof res.data[sub] === "string") entries.push({ kind: "data", sub, text: res.data[sub], preserveHeadTail: ERROR_SLOTS.has(sub) });
        }
      }
      if (typeof res.value === "string") {
        entries.push({ kind: "slot", slot: "value", text: res.value, preserveHeadTail: false });
      } else if (isPlainObject(res.value)) {
        for (const sub of ["text", "output", "result", "content", "stdout", "stderr", "error", "stack"]) {
          if (typeof res.value[sub] === "string") entries.push({ kind: "valueObj", sub, text: res.value[sub], preserveHeadTail: ERROR_SLOTS.has(sub) });
        }
      }
      if (typeof res.structuredContent === "string") {
        entries.push({ kind: "slot", slot: "structuredContent", text: res.structuredContent, preserveHeadTail: false });
      } else if (isPlainObject(res.structuredContent)) {
        for (const sub of ["text", "output", "result", "content", "stdout", "stderr", "error", "stack"]) {
          if (typeof res.structuredContent[sub] === "string") entries.push({ kind: "structuredObj", sub, text: res.structuredContent[sub], preserveHeadTail: ERROR_SLOTS.has(sub) });
        }
      }
      if (!entries.length) return res;
      const { overTotal, budgets, exceededBudget, precomputed } = allocateBudgets(entries, isCmd);
      let anyChanged = false;
      const nextObj = { ...res };
      let nextContent = null;
      let nextData = null;
      let nextValueObj = null;
      let nextStructuredObj = null;
      for (let k = 0; k < entries.length; k += 1) {
        const e = entries[k];
        const pre = precomputed[k];
        const r = truncateText(e.text, { ...meta, hardCap: budgets[k], forceTrunc: overTotal, exceededBudget: exceededBudget[k], preserveHeadTail: Boolean(e.preserveHeadTail), isJson: pre.isJson, check: pre.check });
        if (!r.changed) continue;
        anyChanged = true;
        reportHit(r);
        if (warnOnly) continue;
        if (e.kind === "slot") {
          nextObj[e.slot] = r.text;
        } else if (e.kind === "mcp") {
          if (!nextContent) nextContent = res.content.slice();
          nextContent[e.i] = { ...res.content[e.i], text: r.text };
        } else if (e.kind === "data") {
          if (!nextData) nextData = { ...res.data };
          nextData[e.sub] = r.text;
        } else if (e.kind === "valueObj") {
          if (!nextValueObj) nextValueObj = { ...res.value };
          nextValueObj[e.sub] = r.text;
        } else if (e.kind === "structuredObj") {
          if (!nextStructuredObj) nextStructuredObj = { ...res.structuredContent };
          nextStructuredObj[e.sub] = r.text;
        }
      }
      if (nextContent) nextObj.content = nextContent;
      if (nextData) nextObj.data = nextData;
      if (nextValueObj) nextObj.value = nextValueObj;
      if (nextStructuredObj) nextObj.structuredContent = nextStructuredObj;
      return anyChanged && !warnOnly ? nextObj : res;
    }

    return res;
  } catch {
    /* 可吞:返回对象含循环引用/异常getter等边缘形态时fail-open透传 */
    return res;
  }
}
