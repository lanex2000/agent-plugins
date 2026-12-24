/**
 * 做什么:dsh-toolbox/everything —— 本机文件检索工具(Everything 的 es.exe,只读)
 * 入口:name、inject、apply(注册工具 dsh_find)、BATCH_QUERIES_MAX、BATCH_TIME_BUDGET_MS、normalizeQueries、buildArgs、parseRows、formatRows、renderRows
 * 判据:node --check lib/everything/index.js;node dsh-toolbox/test/everything.cases.mjs 末行 CASES PASS
 * 变更:2026-12-20(Gemini 4 Neon): 失败不再静默(stderr 一律抛);内容检索回退(content.js)、分页/3s 缓存/paths 多目录数组、queries[] 批量检索(上限 10 条、共享 10s 总预算并透传剩余时间);buildArgs 补 ext:a;b 过滤并防选项注入;统一结构化 files[] 输出;dsh_find Schema 补齐 depth/maxMatchesPerFile/maxMatchesChars/timeBudgetMs;OUT_MAX 下调至 6000(防原生 tool-result-pruner 8192 阈值无落盘腰斩)并联动 truncated:true
 * ⚠ 踩过:es.exe 输出编码随系统区域变化(UTF-8 / GBK 都见过)——解码要两级兜底,不许只写一种
 *
 * 只读边界:不删、不改、不打开、不起 GUI、不重建索引。查询失败只回错误,不动文件系统。
 * 关掉:config enabled:false,或 env DSH_EVERYTHING_DISABLED=1。
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { searchContent } from './content.js';

export const name = 'dsh-everything';
/**
 * 必须声明inject:['tools']——cordis不允许在apply里直接取ctx.tools，
 * 没声明就抛`cannot get property "tools" without inject`(2026-10-28 22:42 实测原文)。
 */
export const inject = ['tools'];

// === 常量与缓存配置 ===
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
const BATCH_TIME_BUDGET_CAP_MS = 30_000;
const TIMEOUT_MS = 8000;
// 下调至 6000, 拼外壳后仍低于原生 tool-result-pruner 8192 阈值, 防无落盘腰斩
const OUT_MAX = 6000;
const CACHE_TTL = 3000;
const CACHE = new Map();
const FATAL_BATCH_REASONS = new Set(['es-missing', 'es-ipc', 'path-required', 'path-missing']);

function cacheGet(key) {
  const v = CACHE.get(key);
  if (v && Date.now() - v.t < CACHE_TTL) return v.r;
  CACHE.delete(key);
  return null;
}
function cacheSet(key, r) {
  if (CACHE.has(key)) CACHE.delete(key);
  else if (CACHE.size > 64) CACHE.delete(CACHE.keys().next().value);
  CACHE.set(key, { t: Date.now(), r });
}

// === ES进程调用与拉起 ===
/** 找es.exe:config.esPath → env DSH_EVERYTHING_ES → 常见位置。找不到回空串。 */
function esPath(config = {}) {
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

/** 跑一次es:参数走数组不过shell；返回stdout Buffer。支持透传 timeoutMs 剩余预算(Gemini 4 Neon) */
function runEs(es, args, timeoutMs = TIMEOUT_MS) {
  const effTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.max(100, Math.min(TIMEOUT_MS, Math.trunc(Number(timeoutMs))))
    : TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    execFile(es, args, { timeout: effTimeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'buffer' },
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
          if (outEmpty && !err.signal && typeof err.code !== 'string') { resolve(''); return; }
          reject(new Error(err.message || ('es exit ' + String(err.code ?? 'error'))));
          return;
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

let reviveInFlight = null;
function launchEverythingOnce() {
  if (!reviveInFlight) {
    reviveInFlight = Promise.resolve(launchEverything()).finally(() => {
      setTimeout(() => { reviveInFlight = null; }, 2000).unref?.();
    });
  }
  return reviveInFlight;
}

/** 跑es；若报IPC连不上(Everything不在本会话)，自拉一次再重试(带并发互斥与绝对截止时间对齐,Gemini 4 Neon) */
async function runEsWithRevive(es, argv, timeoutMs = TIMEOUT_MS) {
  const budgetMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.max(100, Math.min(TIMEOUT_MS, Math.trunc(Number(timeoutMs))))
    : TIMEOUT_MS;
  const deadline = Date.now() + budgetMs;
  try {
    return await runEs(es, argv, budgetMs);
  } catch (first) {
    if (!RE_ES_IPC.test(String(first?.message || first))) throw first;
    if (!(await launchEverythingOnce())) throw first;
    for (let i = 0; i < 8; i += 1) {
      if (Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, Math.min(150, Math.max(1, deadline - Date.now()))));
      if (Date.now() >= deadline) break;
      try {
        const rem = deadline - Date.now();
        if (rem < 100) break;
        return await runEs(es, argv, Math.max(100, rem));
      } catch (again) {
        if (!RE_ES_IPC.test(String(again?.message || again))) throw again;
      }
    }
    throw first;
  }
}

// === 编码解码与格式化 ===
/** UTF-8 优先，出现替换符就按GBK再解一次(es的文件名常是ANSI/GBK)。 */
function utf8OrGbk(buf) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(buf);
    } catch {
      return buf.toString('utf8');
    }
  }
}

/** Buffer → 字符串:先认BOM(UTF-16LE/BE、UTF-8)，再UTF-8，最后GBK。 */
function decode(buf) {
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

function dedupFileKey(p) {
  const s = String(p || '');
  if (/^\\\\[^\\]/.test(s)) return s.replace(/\//g, '\\').toLowerCase();
  const norm = s.replace(/\\/g, '/').replace(/^([a-zA-Z]):\//, (_, d) => d.toUpperCase() + ':/');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function formatFileLine(f) {
  if (f.line !== undefined) {
    return `${f.path}:${f.line}${f.preview ? `  ${f.preview}` : ''}`;
  }
  const tail = [f.size !== undefined ? fmtSize(f.size) : '', f.mtime || ''].filter(Boolean).join(' · ');
  return `${f.path}${tail ? `  (${tail})` : ''}`;
}

// === 查询参数与结果解析 ===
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
  const dirKey = (d) => { const s = String(d || '').replace(/\\/g, '/').replace(/^([a-z]:\/.+?)\/+$/i, '$1').replace(/^(\/.+?)\/+$/, '$1'); return (/^\/\/[^/]/.test(s) || /^[a-z]:/i.test(s)) ? s.toLowerCase() : s; };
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
  else out.push('-sort', desc ? 'path-descending' : 'path');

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
  // ext 参数在非内容检索也拼成 Everything 语法 ext:a;b(内容检索由 content.js 的 extsOf 处理)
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

function cmpNum(x, y) {
  try {
    const bx = BigInt(x ?? 0);
    const by = BigInt(y ?? 0);
    return bx < by ? -1 : (bx > by ? 1 : 0);
  } catch {
    const nx = Number(x || 0);
    const ny = Number(y || 0);
    return nx < ny ? -1 : (nx > ny ? 1 : 0);
  }
}

// === 插件注册与工具挂载 ===
export function apply(ctx, config = {}) {
  const enabled = config?.enabled !== false && process.env.DSH_EVERYTHING_DISABLED !== '1';
  const logger = ctx?.logger ?? console;
  if (!enabled) {
    logger.info?.('[dsh-everything] 已关闭');
    return { enabled: false, reason: 'disabled' };
  }
  if (typeof ctx?.tools?.register !== 'function') {
    logger.info?.('[dsh-everything] 无 tools 服务，跳过注册');
    return { enabled: false, reason: 'no-tools' };
  }

  const customRunEs = typeof config?.runEs === 'function' ? config.runEs : null;
  const customSearchContent = typeof config?.searchContent === 'function' ? config.searchContent : searchContent;
  const es = customRunEs ? (config?.esPath || 'mock-es') : esPath(config);
  const execEs = customRunEs || runEsWithRevive;
  if (!es) logger.warn?.('[dsh-everything] 没找到 es.exe，dsh_find 会在调用时报错（可用 config.esPath 或 DSH_EVERYTHING_ES 指定）');

  async function runFilenameQuery(safeArgs, timeoutMs) {
    let built;
    try {
      built = buildArgs(safeArgs);
    } catch (e) {
      return { ok: false, count: 0, lines: '', files: [], note: String(e?.message ?? e), reason: 'invalid-args' };
    }
    const { argv, limit, offset, query, paths, exts } = built;
    if (!query && !exts.length && paths.length === 0) {
      return { ok: false, count: 0, lines: '', files: [], reason: 'invalid-args', note: '搜索词为空（名字检索给query/queries，看目录给path/paths，内容检索给content+path/paths）' };
    }
    if (!es) {
      return { ok: false, count: 0, lines: '', files: [], note: '没找到es.exe（Everything命令行版）；用config.esPath或DSH_EVERYTHING_ES指定', reason: 'es-missing' };
    }
    const cacheKey = es + '\u0000' + argv.join('\u0001') + '\u0002' + (paths || []).join('\u0003') + '\u0002' + offset + '\u0002' + String(Boolean(safeArgs.desc));
    const cached = cacheGet(cacheKey);
    if (cached) return cached;
    try {
      const rawBudget = timeoutMs !== undefined ? Number(timeoutMs) : Number(safeArgs.timeBudgetMs);
      const hasExplicitBudget = Number.isFinite(rawBudget) && rawBudget > 0;
      const budgetMs = hasExplicitBudget
        ? Math.max(1, Math.min(BATCH_TIME_BUDGET_CAP_MS, Math.trunc(rawBudget)))
        : TIMEOUT_MS;
      const deadline = Date.now() + budgetMs;
      let rendered;
      let multiTotal = null;
      let multiSubCapped = false;
      let multiTimedOut = false;
      let multiDirFailCount = 0;
      if (Array.isArray(paths) && paths.length > 1) {
        const merged = [];
        const seenFile = new Set();
        const subCap = Math.min(NUM_MAX, offset + limit);
        const dirConcurrency = (hasExplicitBudget && budgetMs <= 500) ? 1 : Math.min(4, paths.length);
        const dirResults = new Array(paths.length);
        const dirErrors = [];
        let dirCursor = 0;
        // 多目录受控并发执行(共享绝对截止时间 deadline), 单目录失败不连坐其余目录
        const dirWorkers = Array.from({ length: dirConcurrency }, async () => {
          while (true) {
            const idx = dirCursor++;
            if (idx >= paths.length) break;
            const remRaw = deadline - Date.now();
            if (remRaw < 50) {
              multiTimedOut = true;
              break;
            }
            const remMs = Math.max(1, remRaw);
            try {
              const sub = buildArgs({ ...safeArgs, path: paths[idx], paths: undefined, offset: 0, max: subCap });
              const buf = await execEs(es, sub.argv, remMs);
              const parsed = parseRows(decode(buf));
              if (!parsed.ok) {
                dirErrors.push({ path: paths[idx], reason: 'es-bad-json', raw: parsed.raw });
                continue;
              }
              if (parsed.rows.length >= subCap) multiSubCapped = true;
              dirResults[idx] = parsed.rows;
            } catch (dirErr) {
              dirErrors.push({ path: paths[idx], reason: RE_ES_IPC.test(String(dirErr?.message || dirErr)) ? 'es-ipc' : 'es-error', msg: String(dirErr?.message || dirErr) });
            }
          }
        });
        await Promise.all(dirWorkers);
        const okDirCount = dirResults.filter((r) => Array.isArray(r)).length;
        if (okDirCount === 0 && dirErrors.length > 0) {
          const firstDirErr = dirErrors[0];
          if (firstDirErr.reason === 'es-bad-json') {
            return { ok: false, count: 0, lines: firstDirErr.raw || '', files: [], note: 'es输出不是JSON，原文截一段', reason: 'es-bad-json' };
          }
          return { ok: false, count: 0, lines: '', files: [], note: firstDirErr.msg || '多目录查询全部失败', reason: firstDirErr.reason };
        }
        if (dirErrors.length > 0) multiDirFailCount = dirErrors.length;
        for (const rows of dirResults) {
          if (!Array.isArray(rows)) continue;
          for (const row of rows) {
            const fn = dedupFileKey(row?.filename);
            if (fn && seenFile.has(fn)) continue;
            if (fn) seenFile.add(fn);
            merged.push(row);
          }
        }
        const sortMode = String(safeArgs.sort || 'path').toLowerCase();
        const dirSign = safeArgs.desc ? -1 : 1;
        merged.sort((a, b) => {
          if (sortMode === 'size') return cmpNum(a?.size, b?.size) * dirSign;
          if (sortMode === 'date') return cmpNum(a?.date_modified, b?.date_modified) * dirSign;
          return String(a?.filename || '').localeCompare(String(b?.filename || '')) * dirSign;
        });
        multiTotal = merged.length;
        rendered = formatRows(merged.slice(offset, offset + limit), limit);
      } else {
        const buf = hasExplicitBudget ? await execEs(es, argv, budgetMs) : await execEs(es, argv);
        const parsed = parseRows(decode(buf));
        if (!parsed.ok) {
          return { ok: false, count: 0, lines: parsed.raw, files: [], note: 'es输出不是JSON，原文截一段', reason: 'es-bad-json' };
        }
        rendered = formatRows(parsed.rows, limit);
      }
      const { count, lines, files } = rendered;
      const rawBody = lines.join('\n');
      const bodyTruncated = rawBody.length > OUT_MAX;
      const timeoutSuffix = multiTimedOut ? `｜已达时间预算(${budgetMs}ms)提前停止，返回部分目录结果` : '';
      const partialFailSuffix = multiDirFailCount > 0 ? `｜${multiDirFailCount} 个目录查询失败已跳过` : '';
      const cappedHint = count >= limit
        ? `｜已到上限 ${limit} 条(上限 ${NUM_MAX})，可能还有更多（用 offset=${offset + limit} 分批翻页或收窄 query/ext/path）`
        : (multiSubCapped ? `｜部分目录触顶 ${Math.min(NUM_MAX, offset + limit)} 条，建议缩小 path 或用 offset 分批` : '');
      // 单查模式 OUT_MAX=6000 正文截断联动 truncated: true
      const done = count
        ? {
            ok: true,
            count,
            lines: bodyTruncated ? rawBody.slice(0, OUT_MAX) + '\n……（截断）' : rawBody,
            files,
            note: `es=${es}${cappedHint}${partialFailSuffix}${timeoutSuffix}`,
            total: multiTotal ?? count,
            truncated: bodyTruncated || multiTimedOut || (multiTotal !== null ? (offset + count < multiTotal || multiSubCapped) : (count >= limit)),
            nextOffset: count >= limit ? offset + limit : offset + count,
          }
        : {
            ok: true,
            count: 0,
            lines: '',
            files: [],
            note: (multiTimedOut ? `已达时间预算(${budgetMs}ms)提前停止，未找到` : '没找到') + partialFailSuffix,
            total: 0,
            truncated: multiTimedOut,
            nextOffset: 0,
          };
      if (done.ok && !multiTimedOut) cacheSet(cacheKey, done);
      return done;
    } catch (err) {
      const msg = String(err?.message || err);
      const reason = RE_ES_IPC.test(msg) ? 'es-ipc' : 'es-error';
      return { ok: false, count: 0, lines: '', files: [], note: msg, reason };
    }
  }

  async function runBatch(safeArgs) {
    const norm = normalizeQueries(safeArgs.queries);
    if (!norm.ok) {
      return { ok: false, count: 0, lines: '', files: [], batch: [], reason: norm.reason, note: norm.note };
    }
    const limit = clampLimit(safeArgs.max);
    const isContentMode = String(safeArgs.mode || '').toLowerCase() === 'content';
    const rawBudget = Number(safeArgs.timeBudgetMs ?? config?.batchTimeBudgetMs);
    const batchBudgetMs = Number.isFinite(rawBudget) && rawBudget > 0
      ? Math.max(1, Math.min(BATCH_TIME_BUDGET_CAP_MS, Math.trunc(rawBudget)))
      : BATCH_TIME_BUDGET_MS;
    const batchDeadline = Date.now() + batchBudgetMs;
    const seenMap = new Map();
    const allDeduped = [];
    const displayedFiles = [];
    const batch = [];
    const groupLines = [];
    let anySubTruncated = false;
    let batchTimedOut = false;
    let succeeded = 0;
    let firstErr = null;
    let fatalSubRes = null;

    // 批量 queries 受控并发执行(最多 4 路), 按原始索引顺序合并去重并输出 batch 统计
    const results = new Array(norm.queries.length);
    const concurrency = Math.min(4, norm.queries.length);
    let cursor = 0;
    const workers = Array.from({ length: concurrency }, async () => {
      while (true) {
        const i = cursor++;
        if (i >= norm.queries.length || fatalSubRes) break;
        const q = norm.queries[i];
        const contentMatch = /^content:(.*)$/i.exec(q);
        const isContentSub = Boolean(contentMatch) || isContentMode;
        const remainingBatchMs = batchDeadline - Date.now();
        if (remainingBatchMs <= 0) {
          batchTimedOut = true;
          anySubTruncated = true;
          results[i] = { q, isContentSub, skipped: true };
          continue;
        }
        let subRes;
        if (contentMatch) {
          const remainingMs = Math.max(1, batchDeadline - Date.now());
          subRes = await customSearchContent({ ...safeArgs, queries: undefined, query: undefined, content: contentMatch[1].trim(), offset: 0, max: limit, timeBudgetMs: remainingMs });
        } else if (isContentMode) {
          const remainingMs = Math.max(1, batchDeadline - Date.now());
          subRes = await customSearchContent({ ...safeArgs, queries: undefined, query: undefined, content: q, offset: 0, max: limit, timeBudgetMs: remainingMs });
        } else {
          const remainingMs = Math.max(1, batchDeadline - Date.now());
          subRes = await runFilenameQuery({ ...safeArgs, queries: undefined, content: undefined, query: q, offset: 0, max: limit }, remainingMs);
        }
        if (!subRes.ok && FATAL_BATCH_REASONS.has(subRes.reason)) {
          fatalSubRes = subRes;
          break;
        }
        results[i] = { q, isContentSub, subRes };
      }
    });
    await Promise.all(workers);

    if (fatalSubRes) {
      return { ...fatalSubRes, files: [], batch };
    }

    for (let i = 0; i < norm.queries.length; i += 1) {
      const slot = results[i];
      const q = norm.queries[i];
      if (!slot || slot.skipped) {
        batchTimedOut = true;
        anySubTruncated = true;
        batch.push({ query: q, count: 0, truncated: true, error: `已达批量时间预算(${batchBudgetMs}ms)跳过` });
        groupLines.push(`[${i + 1}/${norm.queries.length}] query=${JSON.stringify(q)} (跳过: 批量时间预算耗尽)`);
        continue;
      }
      const { subRes, isContentSub } = slot;
      if (!subRes.ok) {
        if (!firstErr) firstErr = subRes;
        batch.push({ query: q, count: 0, truncated: false, error: subRes.note || subRes.reason || 'failed' });
        groupLines.push(`[${i + 1}/${norm.queries.length}] query=${JSON.stringify(q)} (失败: ${subRes.note || subRes.reason})`);
        continue;
      }

      succeeded += 1;
      const subTrunc = Boolean(subRes.truncated);
      if (subTrunc) anySubTruncated = true;
      batch.push({ query: q, count: subRes.count, truncated: subTrunc });

      const subFiles = Array.isArray(subRes.files) ? subRes.files : [];
      const groupAdded = [];
      let dedupAddedCount = 0;
      for (const f of subFiles) {
        if (!f || !f.path) continue;
        const baseKey = dedupFileKey(f.path);
        const key = (isContentSub && f.line !== undefined) ? (baseKey + '#' + f.line) : baseKey;
        const existing = seenMap.get(key);
        if (existing) {
          if (existing.line === undefined && f.line !== undefined) {
            existing.line = f.line;
            if (f.preview !== undefined) existing.preview = f.preview;
          }
          continue;
        }
        const entry = { ...f };
        seenMap.set(key, entry);
        allDeduped.push(entry);
        dedupAddedCount += 1;
        if (displayedFiles.length < limit) {
          displayedFiles.push(entry);
          groupAdded.push(entry);
        }
      }

      const dupSuffix = dedupAddedCount !== subFiles.length ? `，去重新增 ${dedupAddedCount} 条` : '';
      groupLines.push(`[${i + 1}/${norm.queries.length}] query=${JSON.stringify(q)} (${subRes.count} 条${dupSuffix})`);
      for (const item of groupAdded) {
        groupLines.push(formatFileLine(item));
      }
    }

    if (succeeded === 0 && firstErr) {
      return {
        ok: false,
        count: 0,
        lines: '',
        files: [],
        batch,
        reason: firstErr.reason || 'batch-failed',
        note: firstErr.note || '批量查询全部失败',
      };
    }

    const rawBody = groupLines.join('\n');
    const textTruncated = rawBody.length > OUT_MAX;
    const lines = textTruncated ? rawBody.slice(0, OUT_MAX) + '\n……（截断）' : rawBody;
    const truncated = anySubTruncated || batchTimedOut || allDeduped.length > displayedFiles.length || textTruncated;
    const budgetSuffix = batchTimedOut
      ? `（已达批量时间预算 ${batchBudgetMs}ms 提前停止）`
      : (truncated ? `（已达上限 ${limit} 条或部分截断，建议拆批或收窄 query/ext/path）` : '');
    const note = displayedFiles.length
      ? `批量 ${norm.queries.length} 组查询，去重后 ${displayedFiles.length}/${allDeduped.length} 条${budgetSuffix}`
      : `批量 ${norm.queries.length} 组查询，均未命中${budgetSuffix}`;

    return {
      ok: true,
      count: displayedFiles.length,
      total: allDeduped.length,
      lines,
      files: displayedFiles,
      batch,
      truncated,
      nextOffset: displayedFiles.length,
      note,
    };
  }

  // 直传已编译JSON Schema给ctx.tools.register(避免模块级TLA导致bundle启用失败)
  const disposeTool = ctx.tools.register({
    name: 'dsh_find',
    description: '本机文件检索(Everything索引,只读):按名字/正则找文件、按内容词检索、看某目录里有什么、按修改时间或大小排序;并列词建议用|合并查完,如query:"foo|bar"或content:"foo|bar",literal:false;支持queries:["q1","q2"]批量检索(最多10条,按路径去重并附batch统计);多目录传paths:["dirA","dirB"](不拆分号);内容检索必须给path或paths,走受限本地扫描(maxFiles/maxBytesPerFile可调),不会全盘扫;结果统一返回结构化files:[{path,size?,mtime?,line?,preview?}]可直接喂宿主read;结果可翻页(offset/nextOffset);连不上Everything会明确报ok=false,别把报错当「没找到」;不删、不改、不打开文件',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {
        query: { type: 'string', description: '搜索词，支持Everything语法：ext:py、空格=与、|=或（如foo|bar）、!=非、path:、size:>10mb' },
        queries: { type: 'array', items: { type: 'string' }, description: `批量搜索词数组（最多 ${BATCH_QUERIES_MAX} 条；默认文件名检索，配合 mode:"content" 或 "content:词" 走批量内容检索，按路径去重并附 batch[] 统计）` },
        path: { type: 'string', description: '限定单个目录，例如E:/Dev；留空＝全盘' },
        paths: { type: 'array', items: { type: 'string' }, description: '限定多个目录数组，如["E:/Dev/a","E:/Dev/b"]（不拆分号）' },
        max: { type: 'number', description: '返回条数，默认 20，上限 128' },
        mode: { type: 'string', description: 'name=按名字（默认）／path=匹配全路径／regex=正则／content=按内容（配合 queries 批量内容检索）' },
        dirs: { type: 'string', description: 'no=只要文件（默认）／only=只要文件夹／both=都要' },
        sort: { type: 'string', description: 'path=按路径（默认）／date=按修改时间／size=按大小' },
        desc: { type: 'boolean', description: 'sort 为 date 或 size 时是否倒序（默认正序）' },
        content: { type: 'string', description: '内容检索词（给了就走内容检索，必须同时给path或paths；多词合并传content:"a|b",literal:false）' },
        ext: { type: 'string', description: '扩展名过滤，逗号分隔，如 ts,md（名字/路径/正则/内容检索均生效）' },
        offset: { type: 'number', description: '结果游标（翻页用）' },
        maxFiles: { type: 'number', description: '内容检索最多扫多少个文件，默认 2000，上限 20000' },
        maxBytesPerFile: { type: 'number', description: '单文件最大字节，默认 1MB，上限 8MB' },
        caseSensitive: { type: 'boolean', description: '内容检索区分大小写，默认否' },
        literal: { type: 'boolean', description: '内容检索按定串匹配，默认是；false 走正则' },
        depth: { type: 'number', description: '内容检索最大递归目录深度' },
        maxMatchesPerFile: { type: 'number', description: '内容检索单文件最多返回命中行数' },
        maxMatchesChars: { type: 'number', description: '内容检索命中片段总字符上限' },
        timeBudgetMs: { type: 'number', description: '内容检索或批量检索的总时间预算（毫秒）' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'count', 'lines', 'note'],
        properties: {
          ok: { type: 'boolean' },
          count: { type: 'number' },
          lines: { type: 'string' },
          note: { type: 'string' },
          reason: { type: 'string' },
          total: { type: 'number' },
          truncated: { type: 'boolean' },
          nextOffset: { type: 'number' },
          files: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: true,
              required: ['path'],
              properties: {
                path: { type: 'string' },
                size: { type: 'number' },
                mtime: { type: 'string' },
                line: { type: 'number' },
                preview: { type: 'string' },
              },
            },
          },
          batch: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['query', 'count'],
              properties: {
                query: { type: 'string' },
                count: { type: 'number' },
                truncated: { type: 'boolean' },
                error: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok
          ? `dsh_find｜${value.count} 条｜${value.lines}${value.note ? '｜' + value.note : ''}`
          : `dsh_find｜失败：${value.note}`,
      }],
    },
    async execute(args) {
      const safeArgs = (args && typeof args === 'object') ? args : {};
      if (safeArgs.queries !== undefined) {
        return runBatch(safeArgs);
      }
      let contentQuery = String(safeArgs.content || '').trim();
      const rawQ = String(safeArgs.query || '').trim();
      const contentPrefix = /^content:(.*)$/i.exec(rawQ);
      const isContentMode = String(safeArgs.mode || '').toLowerCase() === 'content';
      if (!contentQuery) {
        if (contentPrefix) contentQuery = contentPrefix[1].trim();
        else if (isContentMode && rawQ) contentQuery = rawQ;
      }
      if (contentPrefix || isContentMode) {
        if (!contentQuery) {
          return { ok: false, count: 0, lines: '', files: [], reason: 'invalid-args', note: '内容检索缺少关键词(content/query 不能为空)' };
        }
        return customSearchContent({ ...safeArgs, content: contentQuery });
      }
      if (contentQuery) return customSearchContent({ ...safeArgs, content: contentQuery });
      // 单查路径透传 timeBudgetMs 给 runFilenameQuery
      return runFilenameQuery(safeArgs, safeArgs.timeBudgetMs);
    },
    presentCall: (args) => ({ card: 'generic', title: 'dsh_find 检索', kind: 'other', rawInput: args }),
  });

  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => {
      CACHE.clear();
      if (typeof disposeTool === 'function') disposeTool();
    });
  }

  logger.info?.(`[dsh-everything] dsh_find registered (es=${es || '未找到'})`);
  return { enabled: true, es };
}
