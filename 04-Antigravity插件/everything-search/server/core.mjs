/**
 * 做什么:Antigravity everything-search 查询核心(自DSH dsh-toolbox/lib/everything/index.js同步裁剪,只保留查询/解码/缓存纯核心)
 * 入口:buildArgs、parseRows、formatRows、formatFileLine、renderRows、normalizeQueries、runEsWithRevive、decode、esPath、cacheGet、cacheSet
 * 判据:node --check server/core.mjs;离线探针 buildArgs ext注入校验/renderRows结构化files/decode多编码;红=import失败或查询参数异常
 * 变更:2026-12-14 自DSH 94b8f63后正本同步: buildArgs补ext:a;b(校验注入)、parseRows/formatRows结构化files、UTF-16/UTF-8 BOM+GBK兜底、8MB上限/自拉重试;删除原L316-504 Cordis apply()及runFilenameQuery/runBatch死代码;2026-12-14复审补刀:导出formatFileLine供批量结果直接渲染结构化item(formatRows本体保持与DSH正本一致)
 * ⚠ 踩过:es.exe只认紧跟-regex后的参数为表达式;UTF-8 BOM切完仍要GBK兜底;绑定端口/用户名等硬编码旧坐标已随DSH正本刷新
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const ES_CANDIDATES = [
  'D:\\Everything\\Everything ES.exe',
  'C:\\Program Files\\Everything\\es.exe',
  'C:\\Program Files (x86)\\Everything\\es.exe',
];
const EVERYTHING_CANDIDATES = [
  'D:\\Everything\\Everything.exe',
  'C:\\Program Files\\Everything\\Everything.exe',
  'C:\\Program Files (x86)\\Everything\\Everything.exe',
];
const RE_ES_IPC = /IPC not found|Error 8/i;
const FILETIME_EPOCH = 116444736000000000n;
const NUM_DEFAULT = 20;
const NUM_MAX = 128;
export const BATCH_QUERIES_MAX = 10;
export const BATCH_TIME_BUDGET_MS = 10_000;
const TIMEOUT_MS = 8000;
const OUT_MAX = 8192;
const CACHE_TTL = 3000;
const CACHE = new Map();
export const FATAL_BATCH_REASONS = new Set(['es-missing', 'es-ipc', 'path-required', 'path-missing']);

export function cacheGet(key) {
  const v = CACHE.get(key);
  if (v && Date.now() - v.t < CACHE_TTL) return v.r;
  CACHE.delete(key);
  return null;
}
export function cacheSet(key, r) {
  if (CACHE.size > 64) CACHE.clear();
  CACHE.set(key, { t: Date.now(), r });
}

/** 找es.exe:config.esPath → env DSH_EVERYTHING_ES → 常见位置。找不到回空串。 */
export function esPath(config = {}) {
  const fromConfig = typeof config.esPath === 'string' ? config.esPath.trim() : '';
  // 显式指定即权威:给了但不存在就直说(es-missing)，别偷偷回落到候选
  if (fromConfig) return existsSync(fromConfig) ? fromConfig : '';
  const fromEnv = (process.env.DSH_EVERYTHING_ES || '').trim();
  if (fromEnv) return existsSync(fromEnv) ? fromEnv : '';
  for (const p of ES_CANDIDATES) {
    if (existsSync(p)) return p;
  }
  return '';
}

/** 跑一次es:参数走数组不过shell；返回stdout Buffer。 */
function runEs(es, args) {
  return new Promise((resolve, reject) => {
    execFile(es, args, { timeout: TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'buffer' },
      (err, stdout, stderr) => {
        const errText = stderr ? String(decode(stderr)).trim() : '';
        const outEmpty = !stdout || stdout.length === 0;
        if (err) {
          if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            reject(new Error('es 输出超过 8MB 上限,请收窄查询'));
            return;
          }
          if (err.killed || /ETIMEDOUT|timed out/i.test(String(err.message))) {
            reject(new Error('检索超时'));
            return;
          }
          if (errText) {
            reject(new Error(errText));
            return;
          }
          // es在无结果时退出码可能非 0，stdout为空即视为空结果
          if (outEmpty) { resolve(''); return; }
        }
        if (outEmpty && errText) { reject(new Error(errText)); return; }
        resolve(stdout);
      });
  });
}

/** 无则自拉:起一个用户会话实例，detached不阻塞。返回是否尝试过。 */
function launchEverything() {
  for (const exe of EVERYTHING_CANDIDATES) {
    if (!existsSync(exe)) continue;
    try {
      const child = spawn(exe, ['-startup'], { detached: true, stdio: 'ignore', windowsHide: true });
      child.on('error', (e) => { process.emitWarning('[dsh-everything]自拉Everything失败:' + String((e && e.message) || e)); });
      child.unref();
      return true;
    } catch { /* 可吞：起不来就交给下面的重试判定 */ }
  }
  return false;
}

/** 跑es；若报IPC连不上(Everything不在本会话)，自拉一次再重试。 */
export async function runEsWithRevive(es, argv) {
  try {
    return await runEs(es, argv);
  } catch (first) {
    if (!RE_ES_IPC.test(String(first?.message || first))) throw first;
    if (!launchEverything()) throw first;
    for (let i = 0; i < 8; i += 1) {
      await new Promise((r) => setTimeout(r, 150));
      try {
        return await runEs(es, argv);
      } catch (again) {
        if (!RE_ES_IPC.test(String(again?.message || again))) throw again;
      }
    }
    throw first;
  }
}

/** UTF-8 优先，出现替换符就按GBK再解一次(es的文件名常是ANSI/GBK)。 */
function utf8OrGbk(buf) {
  const text = buf.toString('utf8');
  if (!text.includes('\uFFFD')) return text;
  try {
    return new TextDecoder('gbk').decode(buf);
  } catch {
    return text;
  }
}

/** Buffer → 字符串:先认BOM(UTF-16LE/BE、UTF-8)，再UTF-8，最后GBK。 */
export function decode(buf) {
  if (typeof buf === 'string') return buf.replace(/^\uFEFF/, '');
  const b = buf || Buffer.alloc(0);
  if (b.length >= 2 && b[0] === 0xFF && b[1] === 0xFE) {
    return b.subarray(2).toString('utf16le');
  }
  if (b.length >= 2 && b[0] === 0xFE && b[1] === 0xFF) {
    const body = b.subarray(2);
    const evenLen = body.length & ~1;
    const swapped = Buffer.from(body.subarray(0, evenLen));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  // 切完UTF-8 BOM仍要再过一道GBK兜底:es打-utf8-bom时文件名仍可能是GBK字节
  if (b.length >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) {
    return utf8OrGbk(b.subarray(3));
  }
  return utf8OrGbk(b);
}

/** FILETIME(1601 起 100ns) → 'YYYY-MM-DD HH:mm'。 */
function filetimeToText(v) {
  if (v === undefined || v === null || v === '') return '';
  try {
    const n = BigInt(v);
    const ms = Number((n - FILETIME_EPOCH) / 10000n);
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return '';
  }
}

function fmtSize(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '';
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
  return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function clampLimit(v) {
  let n = Number(v ?? NUM_DEFAULT);
  if (!Number.isFinite(n)) n = NUM_DEFAULT;
  return Math.max(1, Math.min(NUM_MAX, Math.trunc(n)));
}

export function formatFileLine(f) {
  if (f.line !== undefined) {
    return `${f.path}:${f.line}${f.preview ? `  ${f.preview}` : ''}`;
  }
  const tail = [f.size !== undefined ? fmtSize(f.size) : '', f.mtime || ''].filter(Boolean).join(' · ');
  return `${f.path}${tail ? `  (${tail})` : ''}`;
}

/** 校验并清洗批量查询词数组(纯函数) */
export function normalizeQueries(rawQueries) {
  if (!Array.isArray(rawQueries)) {
    return { ok: false, reason: 'invalid-args', note: 'queries 必须是字符串数组' };
  }
  if (rawQueries.length > BATCH_QUERIES_MAX) {
    return { ok: false, reason: 'queries-limit', note: `queries 最多支持 ${BATCH_QUERIES_MAX} 条（当前 ${rawQueries.length} 条）` };
  }
  const queries = [];
  const seen = new Set();
  for (const item of rawQueries) {
    const q = String(item ?? '').trim();
    if (!q || seen.has(q)) continue;
    seen.add(q);
    queries.push(q);
  }
  if (queries.length === 0) {
    return { ok: false, reason: 'invalid-args', note: 'queries 不能为空（至少提供 1 条非空搜索词）' };
  }
  return { ok: true, queries };
}

/** 组装es参数(供execute与离线探针共用；纯函数) */
export function buildArgs(args = {}) {
  const q = String(args.query ?? '').trim();
  if (/parent:/i.test(q)) {
    throw new Error('[dsh_find]查询词里别手写 parent:;限定目录请传 path 或 paths 数组');
  }
  const n = clampLimit(args.max);

  let offset = Number(args.offset ?? 0);
  if (!Number.isFinite(offset) || offset < 0) offset = 0;
  offset = Math.trunc(offset);
  const out = ['-json', '-n', String(n), ...(offset > 0 ? ['-offset', String(offset)] : []), '-size', '-dm', '-utf8-bom'];
  const mode = String(args.mode ?? 'name').toLowerCase();
  const rawExtPre = args.ext;
  const hasExt = (Array.isArray(rawExtPre) ? rawExtPre : String(rawExtPre ?? '').split(','))
    .map((x) => String(x).trim().replace(/^\.+|\.+$/g, ''))
    .filter(Boolean).length > 0;
  // ES只把紧跟在-regex后的参数当表达式；与ext组合时改用词级 regex:<q> 避免 -regex 吞掉 ext:a;b
  if (mode === 'regex') {
    if (!q) {
      throw new Error('[dsh_find]mode=regex 时 query 不能为空');
    }
    if (/^[-/]/.test(q)) {
      throw new Error('[dsh_find]正则查询词禁止以 - 或 / 开头(防 es.exe 选项注入)');
    }
    if (!hasExt) out.push('-regex', q);
  } else if (mode === 'path') out.push('-match-path');

  const dirs = args.dirs === true ? 'only' : args.dirs === false ? 'no' : String(args.dirs ?? 'no').toLowerCase();
  if (dirs === 'only') out.push('/ad');
  else if (dirs !== 'both') out.push('/a-d');

  const normDir = (raw) => {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) return '';
    // 保留 UNC 前缀(\\host\share),不被改坏为 //host/share
    if (/^\\\\[^\\]/.test(trimmed)) {
      return '\\\\' + trimmed.slice(2).replace(/\//g, '\\').replace(/\\{2,}/g, '\\');
    }
    const pRaw = trimmed.replace(/\\/g, '/');
    const msysDrive = /^\/([a-zA-Z])\/(.*)$/.exec(pRaw);
    let p = msysDrive ? (msysDrive[1].toUpperCase() + ':/' + msysDrive[2]) : pRaw;
    const winDrive = /^([a-zA-Z]):(\/.*)?$/.exec(p);
    if (winDrive) p = winDrive[1].toUpperCase() + ':' + (winDrive[2] || '');
    if (/^[-/]/.test(p)) {
      throw new Error('[dsh_find]检索路径禁止以 - 或 / 开关开头(防 es.exe 选项注入)');
    }
    return p;
  };
  const dirKey = (d) => (/^\\\\[^\\]/.test(d) || /^[A-Z]:/.test(d)) ? d.toLowerCase() : d;
  const dirList = [];
  const seenDir = new Set();
  if (Array.isArray(args.paths)) {
    for (const item of args.paths) {
      const d = normDir(item);
      const dk = d ? dirKey(d) : '';
      if (d && !seenDir.has(dk)) { seenDir.add(dk); dirList.push(d); }
    }
  }
  const singleDir = normDir(args.path);
  const singleKey = singleDir ? dirKey(singleDir) : '';
  if (singleDir && !seenDir.has(singleKey)) { seenDir.add(singleKey); dirList.push(singleDir); }
  if (dirList.length === 1) out.push('-path', dirList[0]);

  const sort = String(args.sort ?? 'path').toLowerCase();
  const desc = args.desc === true;
  if (sort === 'date') out.push('-sort', desc ? 'date-modified-descending' : 'date-modified');
  else if (sort === 'size') out.push('-sort', desc ? 'size-descending' : 'size');
  else out.push('-sort', 'path');

  if (mode === 'regex' && hasExt) {
    out.push('regex:' + q);
  } else if (mode !== 'regex') {
    const tokens = (q.match(/(?:[^\s"']|"[^"]*"|'[^']*')+/g) || [])
      .map((x) => (/^"[^"]*"$|^'[^']*'$/.test(x) ? x.slice(1, -1) : x))
      .filter(Boolean);
    if (tokens.some((t) => /^[-/]/.test(t))) {
      throw new Error('[dsh_find]查询词禁止以 - 或 / 开头(防 es.exe 选项注入；排除词请用 !词)');
    }
    out.push(...tokens);
  }
  // 2026-12-14: 补齐ext参数——非内容检索也拼成Everything语法 ext:a;b(内容检索由content.js的extsOf处理)
  const rawExt = args.ext;
  const extList = (Array.isArray(rawExt) ? rawExt : String(rawExt ?? '').split(','))
    .map((x) => String(x).trim().replace(/^\.+|\.+$/g, '').toLowerCase())
    .filter(Boolean);
  if (extList.some((e) => !/^[a-z0-9_+-]+$/.test(e))) {
    throw new Error('[dsh_find]ext 只接受逗号分隔的扩展名(字母/数字/_/-/+),防止注入检索语法');
  }
  const exts = [...new Set(extList)];
  if (exts.length) out.push('ext:' + exts.join(';'));
  return { argv: out, limit: n, offset, query: q, paths: dirList, exts };
}

/** 解析es的JSON输出为记录数组(纯函数) */
export function parseRows(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { ok: true, rows: [] };
  try {
    const rows = JSON.parse(text);
    return { ok: true, rows: Array.isArray(rows) ? rows : [] };
  } catch {
    return { ok: false, raw: text.slice(0, OUT_MAX) };
  }
}

/** 将es记录数组格式化为展示文本行与结构化files[](纯函数) */
export function formatRows(rows, limit) {
  if (!Array.isArray(rows) || !rows.length) return { count: 0, lines: [], files: [] };
  const slice = rows.slice(0, limit);
  const lines = [];
  const files = [];
  for (const r of slice) {
    const path = String(r?.filename || '');
    const hasSize = r?.size !== undefined && r?.size !== null && r?.size !== '' && Number.isFinite(Number(r.size));
    const size = hasSize ? Number(r.size) : undefined;
    const mtime = filetimeToText(r?.date_modified) || undefined;
    const entry = { path };
    if (size !== undefined) entry.size = size;
    if (mtime !== undefined) entry.mtime = mtime;
    files.push(entry);
    const tail = [size !== undefined ? fmtSize(size) : '', mtime || ''].filter(Boolean).join(' · ');
    lines.push(`${path}${tail ? `  (${tail})` : ''}`);
  }
  return { count: rows.length, lines, files };
}

/** 兼容入口:解析es的JSON输出 → 文本行与结构化files[](供探针直接测) */
export function renderRows(raw, limit) {
  const parsed = parseRows(raw);
  if (!parsed.ok) return { count: -1, lines: [parsed.raw], files: [] };
  return formatRows(parsed.rows, limit);
}


