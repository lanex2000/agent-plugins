/**
 * 做什么: everything-search 内容检索核心(自 DSH dsh-toolbox/lib/everything/content.js 同源同步，受限本地扫描)
 * 入口: searchContent(args)
 * 判据: node --check server/content.mjs; sync-check-dsh.mjs --check; verify-agy-plugins.mjs 中 content 探针 PASS
 * 变更: 2026-12-03 新建与 paths 多目录数组(Gemini 4 Neon); 2026-12-07(Gemini 4 Neon): 预编译正则/invalid-regex/时间预算; 2026-12-12: 结构化 files[]、8192 行长上限与 16000 匹配字符上限; 2026-12-14: Antigravity 侧与 DSH 正本同源同步
 * ⚠ 踩过: 回退必须有上限(文件数/单文件字节/总耗时/正则行长/匹配总字符); 严禁修改本文件头以下正文，以免破坏 sync-check-dsh.mjs 逐字节同源校验
 */

import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join, extname, resolve } from 'node:path';

// === 常量与目录黑名单 ===
const DEFAULT_MAX_FILES = 2000;
const MAX_FILES_CAP = 20000;
const DEFAULT_MAX_BYTES = 1 << 20;
const MAX_BYTES_CAP = 8 << 20;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 128;
const DEFAULT_DEPTH = 8;
const DEFAULT_TIME_BUDGET_MS = 10000;
const MAX_TIME_BUDGET_MS = 30000;
const TEXT = 200;
const PREVIEW_MAX = 160;
const DEFAULT_MAX_MATCHES_PER_FILE = 50;
const MAX_MATCHES_PER_FILE_CAP = 200;
export const MAX_REGEX_LINE_LEN = 8192;
export const MAX_MATCHES_TOTAL_CHARS = 16_000;
const MAX_MATCHES_TOTAL_CHARS_CAP = 64_000;

const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '__pycache__', '.venv', 'venv', 'dist', 'build', '.next', 'target', 'runtime']);

// === 参数与路径归一化 ===
function toNum(v, d, cap) {
  const n = Number(v);
  if (!Number.isFinite(n)) return d;
  return Math.max(1, Math.min(cap, Math.trunc(n)));
}

function formatMtime(ms) {
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function extsOf(v) {
  if (v === undefined || v === null || v === '') return null;
  const list = Array.isArray(v) ? v : String(v).split(',');
  const out = list.map((x) => String(x).trim().replace(/^\./, '').toLowerCase()).filter(Boolean);
  return out.length ? new Set(out) : null;
}

export function normalizeSearchDir(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (/^\\\\[^\\]/.test(trimmed)) {
    return '\\\\' + trimmed.slice(2).replace(/\//g, '\\').replace(/\\{2,}/g, '\\');
  }
  const p = trimmed.replace(/\\/g, '/');
  const msysDrive = /^\/([a-zA-Z])\/(.*)$/.exec(p);
  if (msysDrive) return msysDrive[1].toUpperCase() + ':/' + msysDrive[2];
  const winDrive = /^([a-zA-Z]):(\/.*)?$/.exec(p);
  if (winDrive) return winDrive[1].toUpperCase() + ':' + (winDrive[2] || '');
  return p;
}

/** 收集单路径或 paths 多目录数组(严禁按分号拆分,保留含分号路径与 UNC 原样,盘符大小写归一) */
function collectDirs(args) {
  const out = [];
  const seen = new Set();
  const add = (raw) => {
    const norm = normalizeSearchDir(raw);
    if (!norm) return;
    const key = (/^\\\\[^\\]/.test(norm) || /^[A-Z]:/.test(norm)) ? norm.toLowerCase() : norm;
    if (!seen.has(key)) { seen.add(key); out.push(norm); }
  };
  if (Array.isArray(args.paths)) {
    for (const item of args.paths) add(item);
  }
  if (args.path) add(args.path);
  return out;
}

// === 文本解码与编码探测 ===
/** Buffer解码:先认UTF-16 BOM避免\0误判跳过,再二进制检测,UTF-8含替换符时优雅尝试gb18030兜底 */
export function decodeTextBuffer(buf) {
  if (!buf || buf.length === 0) return '';
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
    return buf.subarray(2).toString('utf16le');
  }
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    const body = buf.subarray(2);
    const evenLen = body.length - (body.length % 2);
    const swapped = Buffer.from(body.subarray(0, evenLen));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  if (buf.subarray(0, 4096).includes(0)) return null;
  const body = (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF)
    ? buf.subarray(3)
    : buf;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(body);
    } catch {
      /* 可吞:当前运行环境不支持gb18030时安全回退UTF-8 */
      return body.toString('utf8');
    }
  }
}

// === 正则安全检测与匹配 ===
/** 编译前检测高风险嵌套量词 ReDoS (如 (a+)+, ([a-z]+)*, (a|aa)+, (\w+){2,}) */
function isQuantifierAt(src, idx) {
  if (idx >= src.length) return false;
  const ch = src[idx];
  if (ch === '+' || ch === '*') return true;
  if (ch === '{') {
    const q = /^\{\d+(?:,\d*)?\}/.exec(src.slice(idx));
    return Boolean(q) && q[0] !== '{1}' && q[0] !== '{0}' && q[0] !== '{0,1}';
  }
  return false;
}

export function isUnsafeRegex(pattern) {
  const s = String(pattern || '');
  if (s.length > 512) return true;
  // 拦截反向引用(如 (a+)\1+)、相邻无界重叠量词及 3+ 段无界通配(如 .*.*.*)，不误杀 \d+-\d+-\d+ 等线性正则
  if (/\\[1-9]/.test(s)) return true;
  if (/(?:\.\*|\.\+)(?:\.\*|\.\+)/.test(s)) return true;
  if (((s.match(/\.\*|\.\+/g) || []).length) >= 3) return true;
  if (/(\\[wdsS])[+*]\1[+*]/.test(s)) return true;
  if (/([A-Za-z0-9_])[+*]\1[+*]/.test(s)) return true;
  const stack = [];
  let inClass = false;
  let lastClass = '';
  let lastClassStart = -1;
  let prevClassQuant = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '\\') { i += 1; continue; }
    if (inClass) {
      if (ch === ']') {
        inClass = false;
        const curClass = s.slice(lastClassStart, i + 1);
        const q = isQuantifierAt(s, i + 1);
        if (q && curClass === prevClassQuant) return true;
        prevClassQuant = q ? curClass : '';
        lastClass = curClass;
      }
      continue;
    }
    if (ch === '[') {
      inClass = true;
      lastClassStart = i;
      continue;
    }
    if (ch === '(') {
      prevClassQuant = '';
      stack.push({ hasQuant: false, hasAlt: false });
      continue;
    }
    if (ch === ')') {
      prevClassQuant = '';
      const grp = stack.pop();
      if (!grp) continue;
      const outerQuant = isQuantifierAt(s, i + 1);
      if (outerQuant && (grp.hasQuant || grp.hasAlt)) return true;
      if (stack.length && (grp.hasQuant || outerQuant)) stack[stack.length - 1].hasQuant = true;
      continue;
    }
    if (ch === '|' && stack.length) {
      prevClassQuant = '';
      stack[stack.length - 1].hasAlt = true;
      continue;
    }
    if ((ch === '+' || ch === '*' || (ch === '{' && isQuantifierAt(s, i))) && stack.length) {
      stack[stack.length - 1].hasQuant = true;
    } else if (lastClass && ch !== '+' && ch !== '*' && ch !== '?') {
      prevClassQuant = '';
    }
  }
  return false;
}

/** 纯:一行是否命中(供测试直接喂) */
export function lineMatches(line, needle, literal, caseSensitive) {
  if (!line || !needle) return false;
  if (literal) {
    return caseSensitive ? line.includes(needle) : line.toLowerCase().includes(needle.toLowerCase());
  }
  if (line.length > MAX_REGEX_LINE_LEN) return false;
  try {
    return new RegExp(needle, caseSensitive ? '' : 'i').test(line);
  } catch {
    return false;
  }
}

// === 内容检索主入口 ===
/** 内容检索:path或paths必填;返回结构化结果 */
export function searchContent(args = {}) {
  const dirs = collectDirs(args);
  const needle = String(args.content || '').trim();
  // 早退错误返回补全 count/lines 对齐 dsh_find 输出 Schema
  if (dirs.length === 0) return { ok: false, count: 0, lines: '', files: [], reason: 'path-required', note: '内容检索必须给path或paths（防止全盘读）' };
  if (!needle) return { ok: false, count: 0, lines: '', files: [], reason: 'content-required', note: '内容检索词为空' };
  const existingDirs = dirs.filter((d) => existsSync(d));
  if (existingDirs.length === 0) return { ok: false, count: 0, lines: '', files: [], reason: 'path-missing', note: '路径不存在:' + dirs.join(', ') };
  const literal = args.literal !== false;
  const caseSensitive = args.caseSensitive === true;
  // 正则在扫描循环外预编译一次,非法正则立即返回 invalid-regex
  let compiledRe = null;
  if (!literal) {
    if (isUnsafeRegex(needle)) {
      return { ok: false, count: 0, lines: '', files: [], reason: 'unsafe-regex', note: '拒绝高风险嵌套量词正则(防 ReDoS):请简化量词或改用 literal:true' };
    }
    try {
      compiledRe = new RegExp(needle, caseSensitive ? '' : 'i');
    } catch (err) {
      return { ok: false, count: 0, lines: '', files: [], reason: 'invalid-regex', note: '非法正则表达式:' + (err instanceof Error ? err.message : String(err)) };
    }
  }
  const needleLower = caseSensitive ? needle : needle.toLowerCase();
  const extSet = extsOf(args.ext);
  const maxFiles = toNum(args.maxFiles, DEFAULT_MAX_FILES, MAX_FILES_CAP);
  const maxBytes = toNum(args.maxBytesPerFile, DEFAULT_MAX_BYTES, MAX_BYTES_CAP);
  const depthMax = toNum(args.depth, DEFAULT_DEPTH, 32);
  const limit = toNum(args.max, DEFAULT_LIMIT, MAX_LIMIT);
  const maxMatchesPerFile = toNum(args.maxMatchesPerFile, DEFAULT_MAX_MATCHES_PER_FILE, MAX_MATCHES_PER_FILE_CAP);
  const maxMatchesChars = toNum(args.maxMatchesChars, MAX_MATCHES_TOTAL_CHARS, MAX_MATCHES_TOTAL_CHARS_CAP);
  const offset = Math.max(0, Math.trunc(Number(args.offset) || 0));
  // 时间预算(默认 10000ms),超时早停并标记 truncated:true
  const timeBudgetMs = toNum(args.timeBudgetMs, DEFAULT_TIME_BUDGET_MS, MAX_TIME_BUDGET_MS);
  const deadline = Date.now() + timeBudgetMs;

  const stack = existingDirs.slice().reverse().map((dir) => ({ dir, depth: 0 }));
  const seenFiles = new Set();
  const files = [];
  let scanned = 0;
  let totalLines = 0;
  let totalMatchChars = 0;
  let truncated = false;
  let timedOut = false;
  let matchCharsCapped = false;

  while (stack.length) {
    if (Date.now() >= deadline) { truncated = true; timedOut = true; break; }
    const { dir, depth } = stack.pop();
    if (depth > depthMax) { truncated = true; continue; }
    let ents;
    try {
      const dst = statSync(dir);
      if (dst.isFile()) {
        ents = [{ name: '', isDirectory: () => false, isFile: () => true, _directPath: dir }];
      } else {
        ents = readdirSync(dir, { withFileTypes: true });
      }
    } catch { continue; }
    for (const e of ents) {
      if (Date.now() >= deadline) { truncated = true; timedOut = true; break; }
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) stack.push({ dir: join(dir, e.name), depth: depth + 1 });
        continue;
      }
      if (!e.isFile()) continue;
      if (scanned >= maxFiles) { truncated = true; break; }
      const fp = e._directPath || join(dir, e.name);
      if (extSet && !extSet.has(extname(fp).slice(1).toLowerCase())) continue;
      const resolvedFp = resolve(fp);
      const fpKey = (/^\\\\[^\\]/.test(resolvedFp) || process.platform === 'win32')
        ? resolvedFp.toLowerCase()
        : resolvedFp.replace(/^([a-zA-Z]):([\\/])/, (_, d, sep) => d.toUpperCase() + ':' + sep);
      if (seenFiles.has(fpKey)) continue;
      seenFiles.add(fpKey);
      let st;
      try { st = statSync(fp); } catch { continue; }
      const size = st.size;
      if (size > maxBytes) { truncated = true; continue; }
      const mtime = formatMtime(st.mtimeMs);
      scanned += 1;
      let buf;
      try { buf = readFileSync(fp); } catch { continue; }
      const text = decodeTextBuffer(buf);
      if (text === null) continue;
      const hits = [];
      let fileMatchCount = 0;
      const rows = text.split(/\r?\n/);
      for (let i = 0; i < rows.length; i += 1) {
        if ((i & 63) === 63 && Date.now() >= deadline) { truncated = true; timedOut = true; break; }
        const row = rows[i];
        if (!row) continue;
        if (compiledRe && row.length > MAX_REGEX_LINE_LEN) {
          truncated = true;
          continue;
        }
        const matched = compiledRe
          ? compiledRe.test(row)
          : (caseSensitive ? row.includes(needle) : row.toLowerCase().includes(needleLower));
        if (!matched) continue;
        fileMatchCount += 1;
        totalLines += 1;
        if (hits.length < maxMatchesPerFile) {
          const snippet = row.slice(0, TEXT);
          if (totalMatchChars + snippet.length <= maxMatchesChars) {
            hits.push({ line: i + 1, text: snippet });
            totalMatchChars += snippet.length;
            if (totalMatchChars >= maxMatchesChars) { truncated = true; matchCharsCapped = true; break; }
          } else {
            truncated = true;
            matchCharsCapped = true;
            break;
          }
        } else {
          truncated = true;
        }
      }
      if (hits.length) {
        const first = hits[0];
        files.push({
          path: fp,
          size,
          mtime,
          line: first.line,
          preview: first.text.trim().slice(0, PREVIEW_MAX),
          modified: mtime,
          matchCount: fileMatchCount,
          matches: hits,
        });
      }
      if (timedOut || matchCharsCapped) break;
    }
    if (scanned >= maxFiles || timedOut || matchCharsCapped) { truncated = true; break; }
  }

  const page = files.slice(offset, offset + limit);
  const body = page.map((f) => f.path + (f.matches.length ? '\n' + f.matches.map((m) => '  ' + m.line + ': ' + m.text).join('\n') : '')).join('\n');
  const nextOffset = Math.min(offset + page.length, files.length);
  // Gemini 4 Neon: 对齐 everything/index.js OUT_MAX=6000 防止拼外壳后触发 bmpt-preset 8192 无落盘腰斩, 并区分真实翻页与大文件跳过
  const hasMorePages = nextOffset < files.length;
  const textTruncated = body.length > 6000;
  const lines = textTruncated ? body.slice(0, 6000) + '\n……（截断）' : body;
  return {
    ok: true,
    count: totalLines,
    total: files.length,
    lines,
    files: page,
    nextOffset,
    truncated: truncated || textTruncated || hasMorePages,
    note: timedOut
      ? (files.length > 0
        ? '已达内容检索时间预算(' + timeBudgetMs + 'ms)提前停止(已扫' + scanned + '文件,保留' + files.length + '个命中文件/' + totalLines + '处匹配);可收窄path/ext/maxBytesPerFile或调大timeBudgetMs'
        : '已达内容检索时间预算(' + timeBudgetMs + 'ms)提前停止(已扫' + scanned + '文件,暂未命中);可收窄path/ext/maxBytesPerFile或调大timeBudgetMs')
      : (textTruncated
        ? '正文超过6000字符已截断;可收窄path/ext或降低单文件匹配数'
        : (hasMorePages
          ? '还有后续(用offset=' + nextOffset + '翻页);可收窄path/ext'
          : (truncated ? '部分大文件或深层目录已达扫描上限;可收窄path/ext/maxBytesPerFile' : ''))),
    reason: '',
  };
}
