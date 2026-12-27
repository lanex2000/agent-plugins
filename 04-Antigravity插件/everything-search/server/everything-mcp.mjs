#!/usr/bin/env node
/**
 * 做什么: everything-search —— Antigravity 侧 MCP 服务端，将 DSH dsh_find 检索能力移植过来(只读)
 * 入口: node everything-mcp.mjs (stdio MCP); content.mjs 与 DSH 同源，core.mjs 基于 DSH 裁剪并扩展熔断/自拉互斥/deadline
 * 判据: node --check server/everything-mcp.mjs; tools/call query 或 ext 回 ok:true; content 检索带 path 或 paths 回命中; es 缺失回 reason=es-missing
 * 变更: 2026-12-04 初始同步补全参数; 2026-12-14 终审返工: 同步 core/content、补 depth、多目录逐目录分页、OUT_MAX 置 truncated; 2026-12-17 P0-9(Gemini 4 Neon): deadline 透传、批量去重键 path#line、允许 ext-only、补时间预算/匹配上限 schema 与 es-circuit-open 映射
 */
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { buildArgs, renderRows, formatRows, formatFileLine, runEsWithRevive, decode, esPath, cacheGet, cacheSet, normalizeQueries, BATCH_TIME_BUDGET_MS, FATAL_BATCH_REASONS } from './core.mjs';
import { searchContent } from './content.mjs';

// === 常量与MCP工具定义 ===
const NUM_MAX = 128;
const OUT_MAX = 6000;
// 多目录逐目录翻页时单目录最多预取的条数(足够覆盖常见offset窗口;防极端offset无限拉取)
const INTERNAL_MULTI_FETCH_MAX = 2048;
const CONCURRENCY_LIMIT = 4;
const TIMEOUT_MS = 8000;

const TOOL_DEF = {
  name: 'everything_find',
  description: '本机文件检索（Everything 索引，只读）：按名字/正则找文件、按内容词检索、看某目录里有什么、按修改时间或大小排序；并列词或多词合并用|一次查完；多目录传 paths:["dirA","dirB"]；内容检索必须给 path 或 paths；结果可翻页（offset/nextOffset）',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: [],
    properties: {
      query: { type: 'string', description: '搜索词，支持 Everything 语法：ext:py、空格=与、|=或、! = 非、size:>10mb' },
      queries: { type: 'array', items: { type: 'string' }, description: '批量搜索词数组（最多 10 条，一次查完并按路径去重，附 batch 统计）' },
      path: { type: 'string', description: '限定单个目录，例如 E:/Dev；留空为全盘检索' },
      paths: { type: 'array', items: { type: 'string' }, description: '限定多个目录数组，如["E:/Dev/a","E:/Dev/b"]（不拆分号）' },
      max: { type: 'integer', description: '返回条数上限，默认 20，最大 128' },
      mode: { type: 'string', enum: ['name', 'path', 'regex'], description: 'name=按名字(默认) / path=匹配全路径 / regex=正则' },
      dirs: { type: 'string', enum: ['no', 'only', 'both'], description: 'no=只要文件(默认) / only=只要文件夹 / both=都要' },
      sort: { type: 'string', enum: ['path', 'date', 'size'], description: 'path=按路径(默认) / date=按修改时间 / size=按大小' },
      desc: { type: 'boolean', description: 'sort 为 date 或 size 时是否倒序（默认 false）' },
      content: { type: 'string', description: '内容检索词（给了就走内容检索，必须同时给 path 或 paths）' },
      ext: { type: 'string', description: '扩展名过滤，逗号分隔，如 ts,md' },
      offset: { type: 'integer', description: '结果游标（翻页用）' },
      maxFiles: { type: 'integer', description: '内容检索最多扫多少个文件，默认 2000，上限 20000' },
      maxBytesPerFile: { type: 'integer', description: '单文件最大字节，默认 1MB，上限 8MB' },
      caseSensitive: { type: 'boolean', description: '内容检索区分大小写，默认否' },
      literal: { type: 'boolean', description: '内容检索按定串匹配，默认是；false 走正则' },
      depth: { type: 'integer', description: '内容检索目录递归深度，默认 8，上限 32' },
      // 显式声明时间预算与内容匹配上限入参，避免 additionalProperties:false 拒收
      timeBudgetMs: { type: 'integer', description: `单次检索时间预算（毫秒），默认 ${TIMEOUT_MS}，上限 30000（单次 es.exe 调用上限 ${TIMEOUT_MS}）` },
      maxMatchesPerFile: { type: 'integer', description: '内容检索单文件最多返回命中行数，默认 50，上限 200' },
      maxMatchesChars: { type: 'integer', description: '内容检索所有命中预览总字符上限，默认 16000，上限 64000' },
    },
  },
};

// === 检索排序与批量聚合 ===
function resolveEs() {
  const agy = String(process.env.AGY_EVERYTHING_ES || '').trim();
  if (agy) return existsSync(agy) ? agy : '';
  return esPath({});
}

function cmpNum(x, y) {
  try {
    const bx = BigInt(x ?? 0), by = BigInt(y ?? 0);
    return bx < by ? -1 : (bx > by ? 1 : 0);
  } catch {
    const nx = Number(x || 0), ny = Number(y || 0);
    return nx < ny ? -1 : (nx > ny ? 1 : 0);
  }
}

function pathKey(p) {
  let s = String(p || '').replace(/\\/g, '/');
  if (/^(?:[A-Za-z]:\/|\/\/)/.test(s)) s = s.toLowerCase();
  return s;
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  let stopped = false;
  const runOne = async () => {
    while (!stopped) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      const res = await worker(items[idx], idx, () => { stopped = true; });
      results[idx] = res;
    }
  };
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => runOne());
  await Promise.all(workers);
  return results;
}

async function findBatch(safe) {
  if (String(safe.content || '').trim()) {
    return { ok: false, count: 0, lines: '', files: [], batch: [], reason: 'invalid-args', note: 'queries 批量模式不支持同时传顶层 content；请把 content:<词> 放入 queries 数组，或移除 queries 走单条内容检索' };
  }
  const norm = normalizeQueries(safe.queries);
  if (!norm.ok) return { ok: false, count: 0, lines: '', files: [], batch: [], reason: norm.reason, note: norm.note };
  const rawMax = Number(safe.max ?? 20);
  const limit = Number.isFinite(rawMax) ? Math.max(1, Math.min(NUM_MAX, Math.trunc(rawMax))) : 20;
  const deadline = Date.now() + BATCH_TIME_BUDGET_MS;
  const seen = new Map();
  const allDeduped = [];
  const displayed = [];
  const batch = [];
  const groupLines = [];
  let firstErr = null;
  let succeeded = 0;
  let anySubTruncated = false;
  let budgetHit = false;
  let fatalAbort = null;
  const slots = await runWithConcurrency(norm.queries, CONCURRENCY_LIMIT, async (q, _idx, stop) => {
    const remain = deadline - Date.now();
    if (remain <= 0) {
      stop();
      return { skipped: true, q };
    }
    const sub = await find({ ...safe, queries: undefined, query: q, content: undefined, offset: 0, max: limit, timeBudgetMs: Math.max(1, remain) });
    if (sub && sub.ok === false && FATAL_BATCH_REASONS.has(sub?.reason)) {
      stop();
    }
    return { skipped: false, q, sub };
  });
  for (let i = 0; i < norm.queries.length; i += 1) {
    const q = norm.queries[i];
    const slot = slots[i];
    if (!slot || slot.skipped) {
      budgetHit = true;
      anySubTruncated = true;
      batch.push({ query: q, count: 0, truncated: true, error: `已达批量时间预算(${BATCH_TIME_BUDGET_MS}ms)跳过` });
      groupLines.push(`[${i + 1}/${norm.queries.length}] query=${JSON.stringify(q)} (跳过: 批量时间预算耗尽)`);
      continue;
    }
    const sub = slot.sub;
    if (!sub || sub.ok === false) {
      const errNote = sub?.note || sub?.reason || 'failed';
      if (FATAL_BATCH_REASONS.has(sub?.reason)) {
        batch.push({ query: q, count: 0, truncated: false, error: errNote });
        fatalAbort = { ...sub, ok: false, count: 0, lines: '', files: [], batch, note: errNote };
        break;
      }
      if (!firstErr) firstErr = sub || { ok: false, reason: 'batch-failed', note: errNote };
      batch.push({ query: q, count: 0, truncated: false, error: errNote });
      groupLines.push(`[${i + 1}/${norm.queries.length}] query=${JSON.stringify(q)} (失败: ${errNote})`);
      continue;
    }
    succeeded += 1;
    const subTrunc = Boolean(sub.truncated);
    if (subTrunc) anySubTruncated = true;
    batch.push({ query: q, count: sub.count, truncated: subTrunc });
    const subFiles = Array.isArray(sub.files) ? sub.files : [];
    const groupAdded = [];
    let dupAdded = 0;
    for (const f of subFiles) {
      if (!f || !f.path) continue;
      const baseKey = pathKey(f.path);
      const key = f.line !== undefined ? `${baseKey}#${f.line}` : baseKey;
      const existing = seen.get(key);
      if (existing) {
        if (existing.line === undefined && f.line !== undefined) {
          existing.line = f.line;
          if (f.preview !== undefined) existing.preview = f.preview;
        }
        continue;
      }
      const entry = { ...f };
      seen.set(key, entry);
      allDeduped.push(entry);
      dupAdded += 1;
      if (displayed.length < limit) {
        displayed.push(entry);
        groupAdded.push(entry);
      }
    }
    const dupSuffix = dupAdded !== subFiles.length ? `，去重新增 ${dupAdded} 条` : '';
    groupLines.push(`[${i + 1}/${norm.queries.length}] query=${JSON.stringify(q)} (${sub.count} 条${dupSuffix})`);
    for (const item of groupAdded) {
      groupLines.push(formatFileLine(item));
    }
  }
  if (fatalAbort) return fatalAbort;
  if (succeeded === 0 && firstErr) {
    return { ...firstErr, ok: false, count: 0, lines: '', files: [], batch, reason: firstErr.reason || 'batch-failed', note: firstErr.note || '批量查询全部失败' };
  }
  const rawBody = groupLines.join('\n');
  const textTruncated = rawBody.length > OUT_MAX;
  const lines = textTruncated ? rawBody.slice(0, OUT_MAX) + '\n……（截断）' : rawBody;
  const truncated = Boolean(anySubTruncated || textTruncated || allDeduped.length > displayed.length);
  const note = displayed.length
    ? `批量 ${norm.queries.length} 组查询，去重后 ${displayed.length}/${allDeduped.length} 条${budgetHit ? '（已达批量时间预算提前停止）' : (truncated ? '（已达上限或部分截断；批量结果不分页）' : '')}`
    : `批量 ${norm.queries.length} 组查询，均未命中`;
  return { ok: true, count: displayed.length, total: allDeduped.length, lines, files: displayed, batch, truncated, nextOffset: 0, note };
}

// === 单条与内容检索分发 ===
async function find(args) {
  const safe = (args && typeof args === 'object') ? args : {};
  if (Array.isArray(safe.queries)) return findBatch(safe);
  let contentQuery = String(safe.content || '').trim();
  if (!contentQuery) {
    const m = /^content:(.*)$/i.exec(String(safe.query || '').trim());
    if (m) contentQuery = m[1].trim();
  }
  if (contentQuery) return searchContent({ ...safe, content: contentQuery });

  let built;
  try { built = buildArgs(safe); } catch (e) {
    return { ok: false, count: 0, lines: '', note: String(e?.message ?? e), reason: 'invalid-args' };
  }
  const { argv, limit, offset, query, paths, exts } = built;
  if (!query && !exts.length) return { ok: false, count: 0, lines: '', note: '搜索词为空（名字检索给 query 或 ext，内容检索给 content+path/paths）' };
  const es = resolveEs();
  if (!es) return { ok: false, count: 0, lines: '', note: '没找到 es.exe；用 AGY_EVERYTHING_ES / DSH_EVERYTHING_ES 指定', reason: 'es-missing' };

  const cacheKey = es + '\u0000' + argv.join('\u0001') + '\u0002' + (paths || []).join('\u0003') + '\u0002' + offset + '\u0002' + String(Boolean(safe.desc));
  const cached = cacheGet(cacheKey);
  if (cached) return cached;
  const rawBudget = Number(safe.timeBudgetMs);
  const budgetMs = Number.isFinite(rawBudget) && rawBudget > 0 ? Math.min(30000, Math.max(1, Math.trunc(rawBudget))) : TIMEOUT_MS;
  const deadline = Date.now() + budgetMs;
  try {
    let count = 0, lines = [], files = [], multiTotal, multiSubCapped = false, budgetHit = false;
    if (Array.isArray(paths) && paths.length > 1) {
      const merged = [];
      const seenFile = new Set();
      const want = Math.min(INTERNAL_MULTI_FETCH_MAX, offset + limit);
      const dirResults = await runWithConcurrency(paths, CONCURRENCY_LIMIT, async (dir, _idx, stop) => {
        // 逐目录按 128 条分页预取到 offset+limit, 避免被 NUM_MAX=128 截断导致 offset>=128 断页
        const dirRows = [];
        let subOffset = 0;
        let dirBudgetHit = false;
        while (dirRows.length < want) {
          if (Date.now() >= deadline) { dirBudgetHit = true; stop(); break; }
          const chunk = Math.min(NUM_MAX, want - dirRows.length);
          const sub = buildArgs({ ...safe, path: dir, paths: undefined, offset: subOffset, max: chunk });
          const rawText = decode(await runEsWithRevive(es, sub.argv, deadline)).trim();
          if (!rawText) break;
          let parsed;
          try { parsed = JSON.parse(rawText); } catch {
            stop();
            return { badJson: true, rawText };
          }
          if (!Array.isArray(parsed) || parsed.length === 0) break;
          dirRows.push(...parsed);
          if (parsed.length < chunk) break;
          subOffset += parsed.length;
          if (subOffset >= INTERNAL_MULTI_FETCH_MAX) break;
        }
        return { badJson: false, dirRows, dirBudgetHit };
      });
      for (const dr of dirResults) {
        if (!dr) { budgetHit = true; continue; }
        if (dr.badJson) {
          return { ok: false, count: 0, lines: dr.rawText.slice(0, OUT_MAX), note: 'es 输出不是 JSON，原文截一段', reason: 'es-bad-json' };
        }
        if (dr.dirBudgetHit) budgetHit = true;
        if (dr.dirRows.length >= want) multiSubCapped = true;
        for (const row of dr.dirRows) {
          const fn = String(row?.filename || '');
          const fnKey = fn ? pathKey(fn) : '';
          if (fnKey && seenFile.has(fnKey)) continue;
          if (fnKey) seenFile.add(fnKey);
          merged.push(row);
        }
      }
      const sortMode = String(safe.sort || 'path').toLowerCase();
      // 与单目录 core.mjs:346 对齐: path/size/date 均支持 desc 倒序 (path-descending)
      const dirMul = safe.desc === true ? -1 : 1;
      merged.sort((a, b) => {
        if (sortMode === 'size') return cmpNum(a?.size, b?.size) * dirMul;
        if (sortMode === 'date') return cmpNum(a?.date_modified, b?.date_modified) * dirMul;
        return String(a?.filename || '').localeCompare(String(b?.filename || '')) * dirMul;
      });
      const rendered = formatRows(merged.slice(offset, offset + limit), limit);
      count = rendered.count;
      lines = rendered.lines;
      files = rendered.files;
      multiTotal = merged.length;
    } else {
      if (Date.now() >= deadline) {
        return { ok: true, count: 0, lines: '', files: [], total: 0, truncated: true, nextOffset: 0, note: `已达查询时间预算(${budgetMs}ms)提前停止;可收窄path/ext/query` };
      }
      const rendered = renderRows(decode(await runEsWithRevive(es, argv, deadline)), limit);
      count = rendered.count;
      lines = rendered.lines;
      files = rendered.files || [];
    }
    if (count < 0) return { ok: false, count: 0, lines: lines[0] ?? '', files: [], note: 'es 输出不是 JSON，原文截一段', reason: 'es-bad-json' };
    const body = lines.join('\n');
    const textTruncated = body.length > OUT_MAX;
    const done = count
      ? {
          ok: true, count,
          lines: textTruncated ? body.slice(0, OUT_MAX) + '\n……（截断）' : body,
          files,
          note: (count >= limit ? 'es=' + es + '｜已到上限 ' + limit + ' 条，可能还有更多' : 'es=' + es) + (budgetHit ? `｜已达查询时间预算(${budgetMs}ms)提前停止` : ''),
          total: typeof multiTotal === 'number' ? multiTotal : count,
          // OUT_MAX 截断正文时 truncated 必须置 true
          truncated: Boolean(textTruncated || budgetHit || (typeof multiTotal === 'number' ? (offset + count < multiTotal || multiSubCapped) : (count >= limit))),
          nextOffset: count >= limit ? offset + limit : offset + count,
        }
      : { ok: true, count: 0, lines: '', files: [], note: budgetHit ? `已达查询时间预算(${budgetMs}ms)提前停止;可收窄path/ext/query` : '没找到', total: 0, truncated: Boolean(budgetHit), nextOffset: 0 };
    if (done.ok && !budgetHit) cacheSet(cacheKey, done);
    return done;
  } catch (err) {
    const msg = String(err?.message || err);
    // 熔断冷却中映射为 es-circuit-open，命中 FATAL_BATCH_REASONS 立即中止批量查询
    const reason = /熔断冷却中/.test(msg)
      ? 'es-circuit-open'
      : (/IPC not found|Error 8/i.test(msg) ? 'es-ipc' : 'es-error');
    return { ok: false, count: 0, lines: '', note: msg, reason };
  }
}

// === JSON-RPC协议处理 ===
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }

async function handle(req) {
  const { id, method, params } = req;
  if (method === 'notifications/initialized' || id === undefined) return;
  if (typeof method !== 'string' || !method) {
    send({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } });
    return;
  }
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'everything-search', version: '2.0.0' } } });
    return;
  }
  if (method === 'ping') { send({ jsonrpc: '2.0', id, result: {} }); return; }
  if (method === 'tools/list') { send({ jsonrpc: '2.0', id, result: { tools: [TOOL_DEF] } }); return; }
  if (method === 'tools/call') {
    if (params?.name !== 'everything_find') { send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown tool: ' + String(params?.name) } }); return; }
    const toolArgs = params?.arguments;
    if (toolArgs !== undefined && (toolArgs === null || typeof toolArgs !== 'object' || Array.isArray(toolArgs))) {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: arguments must be a plain object' } });
      return;
    }
    const res = await find(toolArgs || {});
    send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(res) }], isError: Boolean(res && res.ok === false) } });
    return;
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + String(method) } });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let inFlight = 0;
let stdinClosed = false;
let exiting = false;
function finishIfIdle() {
  if (stdinClosed && inFlight === 0 && !exiting) {
    exiting = true;
    process.stdout.end(() => { process.exitCode = 0; });
  }
}
rl.on('line', (line) => {
  const s = line.trim();
  if (!s) return;
  let req;
  try {
    req = JSON.parse(s);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (!req || typeof req !== 'object' || Array.isArray(req)) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
    return;
  }
  inFlight += 1;
  handle(req).catch((e) => {
    if (req.id !== undefined) send({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: String(e?.message || e) } });
  }).finally(() => {
    inFlight -= 1;
    finishIfIdle();
  });
});
rl.on('close', () => {
  stdinClosed = true;
  finishIfIdle();
});
