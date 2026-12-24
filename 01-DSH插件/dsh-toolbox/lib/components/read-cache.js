/**
 * 做什么:components/read-cache.js —— 顶层直调与PTC内层重复读短路缓存(P0降噪保窗,防与dedupe折旧撞车)
 * 入口:NAME、READ_CACHE_META、READ_CACHE_TOOLS、WRITE_INVALIDATE_TOOLS、DEFAULT_HOT_WINDOW、noteTopCall、invalidateWrite、invalidateSession、maybeShortCircuit、maybeInnerShortCircuit、reset、clear、extractWritePaths
 * 判据:node --check本文件;node test/read-cache.cases.mjs末行CASES PASS;红=同revision未短路/写后未失效/超热窗误短路/二次逃生失效/破坏PTC内层value契约
 * 变更:2026-12-20(Gemini 4 Neon) 收敛:顶层热窗18(<dedupe 24)、写盘失效、escapeHits默认1(短路1次后第2次命中放行,可配)及REPEAT_OK=1逃生;复用shared.js工具表与路径提取;ops_read_files支持逐项部分短路;内层PTC严守value契约并通过不可枚举Symbol(READ_CACHE_META)旁路挂载元数据,不向res.value注入未声明字段;安全区间包含fail-closed(<8192无截断才标真full)
 * ⚠ 踩过:顶层post-execute返回可读短提示,PTC内层execute严禁替换res.value剥离data/items[].content或注入额外字段;短路时不刷新lastTurn,保证原文出热窗后必放行重读
 */
import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { resolveSessionId } from '../../../_shared/core/session-id.mjs';
import {
  READ_TOOLS,
  REMOVE_TOOLS,
  SHELL_TOOLS,
  WRITE_INVALIDATE_TOOLS,
  extractWritePaths,
  hasOkFlag,
  resolveAnyPath,
  toolName,
  trimMap,
} from './shared.js';

const ALL_INVALIDATE_TOOLS = new Set([...WRITE_INVALIDATE_TOOLS, ...REMOVE_TOOLS, ...SHELL_TOOLS]);

export { READ_TOOLS as READ_CACHE_TOOLS, WRITE_INVALIDATE_TOOLS, extractWritePaths };

// === 常量与会话桶 ===
export const NAME = 'read-cache';
export const READ_CACHE_META = Symbol.for('dsh.readCache.meta');
export const DEFAULT_HOT_WINDOW = 18;
const MAX_HOT_WINDOW = 23;
const MAX_SESSIONS = 64;
const MAX_ENTRIES_PER_SESSION = 128;
const TRUE_FULL_MAX_CHARS = 8192;

const SESSIONS = new Map();

function getSession(sessionId) {
  const sid = String(sessionId || 'global');
  let st = SESSIONS.get(sid);
  if (!st) {
    st = {
      turn: 0,
      buckets: {
        top: { entries: new Map(), hitCounts: new Map() },
        inner: { entries: new Map(), hitCounts: new Map() },
      },
    };
    SESSIONS.set(sid, st);
    trimMap(SESSIONS, MAX_SESSIONS);
  } else {
    SESSIONS.delete(sid);
    SESSIONS.set(sid, st);
  }
  return st;
}

function getBucket(st, scope) {
  return scope === 'inner' ? st.buckets.inner : st.buckets.top;
}

// === 参数规范化与版本 ===
const IGNORED_EXTRA_KEYS = new Set([
  'path', 'file_path', 'filePath', 'AbsolutePath', 'target_file',
  'offset', 'start_line', 'startLine', 'StartLine',
  'limit', 'lines', 'line_count', 'max_lines', 'num_lines',
  'end_line', 'endLine', 'EndLine',
  'view', 'mode', 'cwd', 'workdir', 'files', 'REPEAT_OK', 'repeat_ok', 'no_truncate',
]);

function stableJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
}

function extraParamsHash(rawItem, topExtra = null) {
  const merged = {};
  let has = false;
  for (const src of [topExtra, rawItem]) {
    if (!src || typeof src !== 'object') continue;
    for (const k of Object.keys(src)) {
      if (IGNORED_EXTRA_KEYS.has(k) || src[k] === undefined) continue;
      merged[k] = src[k];
      has = true;
    }
  }
  if (!has) return '';
  try {
    return createHash('sha256').update(stableJson(merged)).digest('hex').slice(0, 16);
  } catch {
    return createHash('sha256').update(String(merged)).digest('hex').slice(0, 16);
  }
}

function normPathKey(rawPath, base = '') {
  const resolved = resolveAnyPath(rawPath, base);
  if (!resolved) return { resolved: '', norm: '', lexicalNorm: '' };
  const lexicalNorm = resolved.replace(/\\/g, '/').toLowerCase();
  let real = resolved;
  try { real = realpathSync(resolved); } catch { /* 路径尚未落盘或无权限时退回词法路径 */ }
  return {
    resolved: real,
    norm: real.replace(/\\/g, '/').toLowerCase(),
    lexicalNorm,
  };
}

function normalizeSpecItem(rawItem, base, topExtra = null) {
  if (!rawItem || typeof rawItem !== 'object') return null;
  const rawPath = rawItem.path ?? rawItem.file_path ?? rawItem.filePath ?? rawItem.AbsolutePath ?? rawItem.target_file ?? '';
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const { resolved, norm, lexicalNorm } = normPathKey(rawPath.trim(), base);
  if (!norm) return null;
  const offsetRaw = rawItem.offset ?? rawItem.start_line ?? rawItem.startLine ?? rawItem.StartLine ?? '';
  const limitRaw = rawItem.limit ?? rawItem.lines ?? rawItem.line_count ?? rawItem.max_lines ?? rawItem.num_lines ?? '';
  const endRaw = rawItem.end_line ?? rawItem.endLine ?? rawItem.EndLine ?? '';
  const offset = offsetRaw === '' || offsetRaw === undefined || offsetRaw === null ? '' : String(offsetRaw);
  let limit = limitRaw === '' || limitRaw === undefined || limitRaw === null ? '' : String(limitRaw);
  if (!limit && endRaw !== '' && endRaw !== undefined && endRaw !== null) {
    const s = Number(offsetRaw || 1);
    const e = Number(endRaw);
    if (Number.isFinite(s) && Number.isFinite(e) && e >= s) limit = String(e - s + 1);
    else limit = 'end:' + String(endRaw);
  }
  const view = String(rawItem.view ?? rawItem.mode ?? '').trim().toLowerCase();
  const rangeDesc = offset || limit
    ? ('offset=' + (offset || '1') + ',limit=' + (limit || 'all') + (view ? ',view=' + view : ''))
    : (view ? ('full,view=' + view) : 'full');
  const extraHash = extraParamsHash(rawItem, topExtra);
  const tail = extraHash ? ('|' + extraHash) : '';
  return {
    displayPath: rawPath.trim(),
    resolvedPath: resolved,
    normPath: norm,
    lexicalNorm,
    offset,
    limit,
    view,
    rangeDesc,
    key: norm + '|' + offset + '|' + limit + '|' + view + tail,
    fullKey: norm + '|||' + view + tail,
  };
}

function extractReadSpecs(tool, exec) {
  const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
  const base = String(args.cwd || args.workdir || exec?.cwd || '');
  if (tool === 'ops_read_files') {
    if (!Array.isArray(args.files) || args.files.length === 0) return [];
    const specs = [];
    for (const f of args.files) {
      const sp = normalizeSpecItem(f, base, args);
      if (!sp) return [];
      specs.push(sp);
    }
    return specs;
  }
  const sp = normalizeSpecItem(args, base);
  return sp ? [sp] : [];
}

function statFallbackRevision(resolvedPath) {
  if (!resolvedPath) return '';
  try {
    const st = statSync(resolvedPath, { bigint: true });
    if (!st.isFile() || st.mtimeNs <= 0n) return '';
    return String(st.mtimeNs) + ':' + String(st.size);
  } catch {
    try {
      const st = statSync(resolvedPath);
      if (!st.isFile() || !Number.isFinite(st.mtimeMs) || st.mtimeMs <= 0) return '';
      return String(st.mtimeMs) + ':' + String(st.size);
    } catch {
      /* 可吞:测试虚拟路径或无权限文件无法stat时回落结构化revision */
      return '';
    }
  }
}

function extractRevision(spec, idx, totalSpecs, result) {
  const fromStat = statFallbackRevision(spec.resolvedPath);
  if (fromStat) return fromStat;
  const val = result && typeof result === 'object' ? result.value : null;
  if (totalSpecs > 1 || (val?.data && Array.isArray(val.data.items)) || (result?.data && Array.isArray(result.data.items))) {
    const itemRev = val?.data?.items?.[idx]?.revision ?? result?.data?.items?.[idx]?.revision;
    if (typeof itemRev === 'string' && itemRev.trim()) return itemRev.trim();
  }
  if (totalSpecs === 1) {
    const direct = val?.data?.revision ?? val?.revision ?? result?.data?.revision ?? result?.revision;
    if (typeof direct === 'string' && direct.trim()) return direct.trim();
  }
  return '';
}

function hasTruncationMarker(text) {
  if (typeof text !== 'string' || !text) return false;
  return /complete=false/i.test(text)
    || /"truncated"\s*:\s*true/i.test(text)
    || /TruncatedBy:\s*(?!none\b)/i.test(text);
}

function objHasTruncationFlag(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (obj.truncated === true || obj.complete === false) return true;
  if (typeof obj.truncatedBy === 'string') {
    const tb = obj.truncatedBy.trim().toLowerCase();
    if (tb && tb !== 'none') return true;
  }
  return false;
}

function joinTextBlocks(blocks) {
  if (!Array.isArray(blocks)) return null;
  let found = false;
  const parts = [];
  for (const b of blocks) {
    if (b && b.type === 'text' && typeof b.text === 'string') {
      found = true;
      parts.push(b.text);
    }
  }
  return found ? parts.join('\n') : null;
}

/**
 * 安全区间包含(fail-closed):仅当未传offset/limit、无截断标记且正文<8192字符时标真full
 */
function isTrueFullResult(spec, idx, totalSpecs, result, blocks) {
  if (spec.offset || spec.limit) return false;
  const val = result && typeof result === 'object' ? result.value : null;
  if (
    objHasTruncationFlag(result)
    || objHasTruncationFlag(val)
    || objHasTruncationFlag(val?.data)
    || objHasTruncationFlag(result?.data)
  ) {
    return false;
  }

  const item = val?.data?.items?.[idx] ?? result?.data?.items?.[idx] ?? null;
  if (objHasTruncationFlag(item)) return false;

  const blockText = joinTextBlocks(blocks || result?.content);
  if (item && typeof item.content === 'string') {
    if (hasTruncationMarker(item.content) || item.content.length >= TRUE_FULL_MAX_CHARS) return false;
    if (totalSpecs === 1 && blockText !== null && hasTruncationMarker(blockText)) return false;
    return true;
  }

  if (totalSpecs === 1) {
    const directBody = typeof val?.data?.content === 'string'
      ? val.data.content
      : (typeof val?.content === 'string'
        ? val.content
        : (typeof result?.content === 'string' ? result.content : blockText));
    if (typeof directBody !== 'string') return false;
    if (hasTruncationMarker(directBody) || directBody.length >= TRUE_FULL_MAX_CHARS) return false;
    if (blockText !== null && blockText !== directBody && hasTruncationMarker(blockText)) return false;
    return true;
  }

  // 多文件但缺少对应item.content时fail-closed不标真full
  return false;
}

// === 缓存查找与评估 ===
function findMatchingEntry(bucket, turn, sp, hotWindow) {
  const exact = bucket.entries.get(sp.key);
  if (exact && exact.revision === sp.revision && (turn - exact.lastTurn) <= hotWindow) {
    return { entryKey: sp.key, entry: exact };
  }
  if (sp.key !== sp.fullKey) {
    const fullEntry = bucket.entries.get(sp.fullKey);
    if (fullEntry && fullEntry.isFull === true && fullEntry.revision === sp.revision && (turn - fullEntry.lastTurn) <= hotWindow) {
      return { entryKey: sp.fullKey, entry: fullEntry };
    }
  }
  return null;
}

function recordMiss(bucket, turn, sp) {
  bucket.hitCounts.delete(sp.key);
  bucket.hitCounts.set(sp.key, 0);
  trimMap(bucket.hitCounts, MAX_ENTRIES_PER_SESSION * 2);
  if (!sp.revision) return;
  bucket.entries.delete(sp.key);
  bucket.entries.set(sp.key, {
    normPath: sp.normPath,
    lexicalNorm: sp.lexicalNorm || sp.normPath,
    view: sp.view,
    revision: sp.revision,
    lastTurn: turn,
    isFull: Boolean(sp.isFull),
  });
  trimMap(bucket.entries, MAX_ENTRIES_PER_SESSION);
}

function recordHit(bucket, sp, matched) {
  const prevHits = bucket.hitCounts.get(sp.key) || 0;
  bucket.hitCounts.delete(sp.key);
  bucket.hitCounts.set(sp.key, prevHits + 1);
  trimMap(bucket.hitCounts, MAX_ENTRIES_PER_SESSION * 2);
  // 注意:短路不刷新lastTurn,保证原文出热窗(18<dedupe 24)后必放行重读
  if (matched && bucket.entries.has(matched.entryKey)) {
    bucket.entries.delete(matched.entryKey);
    bucket.entries.set(matched.entryKey, matched.entry);
  }
}

function evaluateCache({ sessionId, tool, exec, result, blocks, config = {}, allowPartial = false, scope = 'top' }) {
  const tn = String(tool || exec?._tool || toolName(exec) || '').toLowerCase();
  if (!READ_TOOLS.has(tn)) return { hit: false, partialHit: false, tn };
  if (result && typeof result === 'object' && result.isError === true) return { hit: false, partialHit: false, tn };

  const specs = extractReadSpecs(tn, exec);
  if (!specs.length) return { hit: false, partialHit: false, tn };

  const st = getSession(sessionId);
  const bucket = getBucket(st, scope);
  const rawWin = Number(config?.hotWindow);
  const hotWindow = Number.isFinite(rawWin) && rawWin >= 1
    ? Math.min(MAX_HOT_WINDOW, Math.trunc(rawWin))
    : DEFAULT_HOT_WINDOW;
  const escapeOk = hasOkFlag('REPEAT_OK', exec?.arguments);
  // 逃生阀默认短路1次后第2次命中放行(可配 escapeHits)
  const rawEscape = Number(config?.escapeHits);
  const escapeHits = Number.isFinite(rawEscape) && rawEscape >= 1 ? Math.trunc(rawEscape) : 1;

  const resolvedSpecs = [];
  for (let i = 0; i < specs.length; i += 1) {
    const rev = extractRevision(specs[i], i, specs.length, result);
    if (!rev && !allowPartial) return { hit: false, partialHit: false, tn };
    const isFull = rev ? isTrueFullResult(specs[i], i, specs.length, result, blocks) : false;
    resolvedSpecs.push({ ...specs[i], revision: rev, isFull });
  }

  const escaped = new Array(resolvedSpecs.length).fill(false);
  const itemMatches = resolvedSpecs.map((sp, idx) => {
    if (escapeOk || !sp.revision) return null;
    const prevHits = bucket.hitCounts.get(sp.key) || 0;
    if (prevHits >= escapeHits) {
      const m = findMatchingEntry(bucket, st.turn, sp, hotWindow);
      if (m) escaped[idx] = true;
      return null;
    }
    return findMatchingEntry(bucket, st.turn, sp, hotWindow);
  });

  const hitCount = itemMatches.filter(Boolean).length;
  const allHit = hitCount === resolvedSpecs.length && hitCount > 0;
  const partialHit = allowPartial && !allHit && hitCount > 0;

  if (allHit) {
    const seenHitKeys = new Set();
    for (let i = 0; i < resolvedSpecs.length; i += 1) {
      if (seenHitKeys.has(resolvedSpecs[i].key)) continue;
      seenHitKeys.add(resolvedSpecs[i].key);
      recordHit(bucket, resolvedSpecs[i], itemMatches[i]);
    }
    return { hit: true, partialHit: false, tn, resolvedSpecs, itemHits: itemMatches.map(() => true) };
  }

  if (partialHit) {
    return {
      hit: false,
      partialHit: true,
      tn,
      resolvedSpecs,
      itemHits: itemMatches.map(Boolean),
      commitPartial() {
        const seenHitKeys = new Set();
        for (let i = 0; i < resolvedSpecs.length; i += 1) {
          if (itemMatches[i]) {
            if (seenHitKeys.has(resolvedSpecs[i].key)) continue;
            seenHitKeys.add(resolvedSpecs[i].key);
            recordHit(bucket, resolvedSpecs[i], itemMatches[i]);
          } else {
            recordMiss(bucket, st.turn, resolvedSpecs[i]);
          }
        }
      },
      commitAllMiss() {
        for (let i = 0; i < resolvedSpecs.length; i += 1) {
          recordMiss(bucket, st.turn, resolvedSpecs[i]);
        }
      },
    };
  }

  // 放行全文并归零 hitCounts(含逃生放行后重置循环)
  for (let i = 0; i < resolvedSpecs.length; i += 1) {
    recordMiss(bucket, st.turn, resolvedSpecs[i]);
  }
  return { hit: false, partialHit: false, tn, resolvedSpecs, itemHits: resolvedSpecs.map(() => false) };
}

// === 短路响应构造 ===
function shortItemMessage(sp) {
  return '[read-cache 重复读短路] 文件未变(' + sp.displayPath + ', 行段:' + sp.rangeDesc + ', revision:' + sp.revision + '); 内容仍在近期上下文热区内; 若确需重看再读一次将放行全文';
}

function buildPartialBlocks(resolvedSpecs, itemHits, result, blocks) {
  if (Array.isArray(blocks) && blocks.length === resolvedSpecs.length && blocks.every((b) => b && b.type === 'text' && typeof b.text === 'string')) {
    return blocks.map((b, i) => (itemHits[i] ? { type: 'text', text: shortItemMessage(resolvedSpecs[i]) } : b));
  }
  if (Array.isArray(blocks) && blocks.length === 1 && blocks[0]?.type === 'text' && typeof blocks[0].text === 'string') {
    try {
      const parsed = JSON.parse(blocks[0].text);
      if (parsed && typeof parsed === 'object') {
        if (Array.isArray(parsed.data?.items) && parsed.data.items.length === resolvedSpecs.length) {
          const nextItems = parsed.data.items.map((it, i) => (itemHits[i]
            ? {
              path: resolvedSpecs[i].displayPath,
              revision: resolvedSpecs[i].revision,
              cached: true,
              unchanged: true,
              hint: shortItemMessage(resolvedSpecs[i]),
            }
            : it));
          return [{ type: 'text', text: JSON.stringify({ ...parsed, data: { ...parsed.data, items: nextItems } }) }];
        }
        if (Array.isArray(parsed.items) && parsed.items.length === resolvedSpecs.length) {
          const nextItems = parsed.items.map((it, i) => (itemHits[i]
            ? {
              path: resolvedSpecs[i].displayPath,
              revision: resolvedSpecs[i].revision,
              cached: true,
              unchanged: true,
              hint: shortItemMessage(resolvedSpecs[i]),
            }
            : it));
          return [{ type: 'text', text: JSON.stringify({ ...parsed, items: nextItems }) }];
        }
      }
    } catch { /* 可吞:非JSON正文继续尝试结构化items */ }
  }
  const rawItems = result?.value?.data?.items ?? result?.data?.items;
  if (Array.isArray(rawItems) && rawItems.length === resolvedSpecs.length) {
    return resolvedSpecs.map((sp, i) => {
      if (itemHits[i]) return { type: 'text', text: shortItemMessage(sp) };
      const it = rawItems[i];
      const text = typeof it?.content === 'string' ? it.content : JSON.stringify(it ?? {});
      return { type: 'text', text };
    });
  }
  return null;
}

// === 对外接口与出口 ===
/** 每次顶层工具调用出口递增会话热窗计数 */
export function noteTopCall(sessionId) {
  const st = getSession(sessionId);
  st.turn += 1;
  return st.turn;
}

/** 写盘后按路径精确失效;无法静态提取路径时全会话兜底失效防脏读 */
export function invalidateWrite(sessionId, exec) {
  const name = String(exec?._tool || toolName(exec) || '').toLowerCase();
  if (!ALL_INVALIDATE_TOOLS.has(name)) return 0;
  const sid = String(sessionId || 'global');
  const st = SESSIONS.get(sid);
  if (!st) return 0;
  const base = String(exec?.arguments?.cwd || exec?.arguments?.workdir || exec?.cwd || '');
  const paths = extractWritePaths(exec);
  let pathSet = null;
  if (paths.length) {
    pathSet = new Set();
    for (const raw of paths) {
      const { norm } = normPathKey(raw, base);
      if (norm) pathSet.add(norm);
      const lex = resolveAnyPath(raw, base);
      if (lex) pathSet.add(lex.replace(/\\/g, '/').toLowerCase());
    }
    if (pathSet.size === 0) pathSet = null;
  }
  let removed = 0;
  for (const bucket of [st.buckets.top, st.buckets.inner]) {
    if (bucket.entries.size === 0 && bucket.hitCounts.size === 0) continue;
    if (!pathSet) {
      removed += bucket.entries.size;
      bucket.entries.clear();
      bucket.hitCounts.clear();
      continue;
    }
    for (const [k, v] of bucket.entries.entries()) {
      if (pathSet.has(v.normPath) || (v.lexicalNorm && pathSet.has(v.lexicalNorm))) {
        bucket.entries.delete(k);
        removed += 1;
      }
    }
    for (const k of bucket.hitCounts.keys()) {
      const sep = k.indexOf('|');
      const np = sep >= 0 ? k.slice(0, sep) : k;
      if (pathSet.has(np)) bucket.hitCounts.delete(k);
    }
  }
  return removed;
}

export function invalidateSession(sessionId) {
  SESSIONS.delete(String(sessionId || 'global'));
}

/**
 * 顶层直调 post-execute 出口判定是否短路重复读(ops_read_files 支持逐项部分短路)
 * @returns {{ shortCircuited: boolean, partial?: boolean, blocks?: Array<{type:string,text:string}>, detail?: string, fixHint?: string }}
 */
export function maybeShortCircuit({ sessionId, tool, exec, result, blocks, config = {} } = {}) {
  const tnPre = String(tool || exec?._tool || toolName(exec) || '').toLowerCase();
  const ev = evaluateCache({
    sessionId,
    tool,
    exec,
    result,
    blocks,
    config,
    allowPartial: tnPre === 'ops_read_files',
    scope: 'top',
  });
  if (ev.hit) {
    const { tn, resolvedSpecs } = ev;
    const msg = resolvedSpecs.length === 1
      ? shortItemMessage(resolvedSpecs[0])
      : '[read-cache 重复读短路] 以下' + resolvedSpecs.length + '个文件均未变且仍在近期上下文热区内; 若确需重看再读一次将放行全文\n'
        + resolvedSpecs.map((s) => '- ' + s.displayPath + ' (' + s.rangeDesc + ', revision:' + s.revision + ')').join('\n');
    return {
      shortCircuited: true,
      blocks: [{ type: 'text', text: msg }],
      detail: 'SHORT_CIRCUIT ' + tn + ' ' + resolvedSpecs.map((s) => s.displayPath).join(','),
      fixHint: '文件未变可直接复用上下文内容,确需重读请传 repeat_ok:true 或再读一次',
    };
  }
  if (ev.partialHit) {
    const { tn, resolvedSpecs, itemHits } = ev;
    const partialBlocks = buildPartialBlocks(resolvedSpecs, itemHits, result, blocks);
    if (!partialBlocks) {
      ev.commitAllMiss();
      return { shortCircuited: false };
    }
    ev.commitPartial();
    const hitSpecs = resolvedSpecs.filter((_, i) => itemHits[i]);
    return {
      shortCircuited: true,
      partial: true,
      blocks: partialBlocks,
      detail: 'PARTIAL_SHORT_CIRCUIT ' + tn + ' ' + hitSpecs.length + '/' + resolvedSpecs.length + ' ' + hitSpecs.map((s) => s.displayPath).join(','),
      fixHint: '未变文件已短路保留上下文,新增或已变文件已完整返回,确需重读传 repeat_ok:true 或再读一次',
    };
  }
  return { shortCircuited: false };
}

/**
 * PTC 内层 execute 出口非破坏性标记:保留宿主 value 及 data.items[].content 原样返回,绝不剥离脚本所需正文
 * @returns {{ shortCircuited: boolean, res: any, value?: object, detail?: string, fixHint?: string }}
 */
export function maybeInnerShortCircuit(exec, res, opts = {}) {
  if (!exec || typeof exec !== 'object' || !res || typeof res !== 'object' || Array.isArray(res)) {
    return { shortCircuited: false, res };
  }
  const sid = opts.sessionId || exec._sessionId || resolveSessionId(exec);
  const ev = evaluateCache({
    sessionId: sid,
    tool: opts.tool || exec._tool || toolName(exec),
    exec,
    result: res,
    blocks: Array.isArray(res.content) ? res.content : null,
    config: opts.config || {},
    allowPartial: false,
    scope: 'inner',
  });
  if (!ev.hit) return { shortCircuited: false, res };

  const { tn, resolvedSpecs } = ev;
  const meta = {
    cached: true,
    unchanged: true,
    revision: resolvedSpecs.map((s) => s.revision).join(','),
    path: resolvedSpecs.map((s) => s.displayPath).join(','),
    hint: resolvedSpecs.length === 1
      ? '文件未变(revision:' + resolvedSpecs[0].revision + '),复用前文已读结果,确需重读传 repeat_ok:true 或再读一次'
      : '全部' + resolvedSpecs.length + '个文件未变,复用前文已读结果,确需重读传 repeat_ok:true 或再读一次',
  };

  const hasHostEnvelope = Object.hasOwn(res, 'isError') && Object.hasOwn(res, 'value');
  const origVal = Object.hasOwn(res, 'value') ? res.value : res;
  // 绝不向 res.value 注入未声明枚举字段(防宿主 Zod 校验报 INVALID_TOOL_OUTPUT);
  // 缓存命中元数据通过不可枚举 Symbol 旁路挂载供 obs-log 与观测消费
  const preservedValue = origVal;

  let nextRes;
  if (hasHostEnvelope) {
    nextRes = {
      ...res,
      value: preservedValue,
      ...(Array.isArray(res.content) ? { content: [{ type: 'text', text: JSON.stringify(meta) }] } : {}),
    };
  } else if (Object.hasOwn(res, 'value')) {
    nextRes = { ...res, value: preservedValue };
  } else {
    nextRes = (origVal && typeof origVal === 'object' && !Array.isArray(origVal)) ? { ...origVal } : origVal;
  }
  if (nextRes && typeof nextRes === 'object') {
    Object.defineProperty(nextRes, READ_CACHE_META, { value: meta, enumerable: false, configurable: true });
  }

  return {
    shortCircuited: true,
    res: nextRes,
    value: preservedValue,
    detail: 'INNER_SHORT_CIRCUIT ' + tn + ' ' + resolvedSpecs.map((s) => s.displayPath).join(','),
    fixHint: meta.hint,
  };
}

/** 探针/单测/热重载卸载清状态 */
export function reset(sessionId) {
  if (sessionId) SESSIONS.delete(String(sessionId));
  else SESSIONS.clear();
}
export const clear = reset;
