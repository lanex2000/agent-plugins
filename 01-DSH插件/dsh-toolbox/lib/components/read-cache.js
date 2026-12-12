/**
 * 做什么:components/read-cache.js —— 顶层直调与 PTC 内层重复读短路缓存(P0降噪保窗,防与dedupe折旧撞车)
 * 入口:NAME、READ_CACHE_TOOLS、WRITE_INVALIDATE_TOOLS、DEFAULT_HOT_WINDOW、noteTopCall、invalidateWrite、invalidateSession、maybeShortCircuit、maybeInnerShortCircuit、reset、extractWritePaths
 * 判据:node --check本文件;node test/read-cache.cases.mjs末行CASES PASS;红=同revision未短路/写后未失效/超热窗误短路/二次逃生失效/破坏PTC内层value.data.items[].content契约
 * 变更:2026-12-07(Gemini 4 Neon): 新建顶层重复读短路组件(热窗18<dedupe 24、写盘失效、连续第2次/REPEAT_OK=1逃生放行)
 * 2026-12-12(Gemini 4 Neon): 复用shared.js的READ_TOOLS/WRITE_INVALIDATE_TOOLS/extractWritePaths与hasOkFlag(兼容repeat_ok=1/'1')
 * 2026-12-12: 新增 maybeInnerShortCircuit(exec, res) 支持 PTC 内层结构化标记,严守宿主 value 对象契约
 * 2026-12-12: P0修复——内层PTC仅附加非破坏性统计标记绝不剥离data.items[].content;安全区间包含(fail-closed,<8192无截断才标真full)并保留按请求键consecutiveHits逃生阀;顶层ops_read_files支持逐项部分短路
 * ⚠ 踩过:顶层 post-execute 返回可读短提示,PTC 内层 execute 严禁替换 res.value 剥离 data/items[].content(否则脚本 x.content.split('\n') 抛 TypeError);短路时不刷新lastTurn,保证原文出热窗后必放行重读
 */
import { statSync } from 'node:fs';
import { resolveSessionId } from '../../../_shared/core/session-id.mjs';
import {
  READ_TOOLS,
  WRITE_INVALIDATE_TOOLS,
  extractWritePaths,
  hasOkFlag,
  resolveAnyPath,
  toolName,
  trimMap,
} from './shared.js';

export { READ_TOOLS as READ_CACHE_TOOLS, WRITE_INVALIDATE_TOOLS, extractWritePaths };

export const NAME = 'read-cache';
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
    st = { turn: 0, entries: new Map(), hitCounts: new Map() };
    SESSIONS.set(sid, st);
    trimMap(SESSIONS, MAX_SESSIONS);
  } else {
    SESSIONS.delete(sid);
    SESSIONS.set(sid, st);
  }
  return st;
}

function normPathKey(rawPath, base = '') {
  const resolved = resolveAnyPath(rawPath, base);
  if (!resolved) return { resolved: '', norm: '' };
  return {
    resolved,
    norm: resolved.replace(/\\/g, '/').toLowerCase(),
  };
}

function normalizeSpecItem(rawItem, base) {
  if (!rawItem || typeof rawItem !== 'object') return null;
  const rawPath = rawItem.path ?? rawItem.file_path ?? rawItem.filePath ?? rawItem.AbsolutePath ?? rawItem.target_file ?? '';
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const { resolved, norm } = normPathKey(rawPath.trim(), base);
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
  return {
    displayPath: rawPath.trim(),
    resolvedPath: resolved,
    normPath: norm,
    offset,
    limit,
    view,
    rangeDesc,
    key: norm + '|' + offset + '|' + limit + '|' + view,
    fullKey: norm + '|||' + view,
  };
}

function extractReadSpecs(tool, exec) {
  const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
  const base = String(args.cwd || args.workdir || exec?.cwd || '');
  if (tool === 'ops_read_files') {
    if (!Array.isArray(args.files) || args.files.length === 0) return [];
    const specs = [];
    for (const f of args.files) {
      const sp = normalizeSpecItem(f, base);
      if (!sp) return [];
      specs.push(sp);
    }
    return specs;
  }
  const sp = normalizeSpecItem(args, base);
  return sp ? [sp] : [];
}

function extractRevisionFromText(blocks) {
  if (!Array.isArray(blocks)) return '';
  for (const b of blocks) {
    if (!b || b.type !== 'text' || typeof b.text !== 'string') continue;
    const m = /["']?revision["']?\s*[:=]\s*["']?([A-Za-z0-9_.:@/-]{4,128})["']?/i.exec(b.text);
    if (m && m[1]) return m[1];
  }
  return '';
}

function statFallbackRevision(resolvedPath) {
  if (!resolvedPath) return '';
  try {
    const st = statSync(resolvedPath);
    if (!st.isFile()) return '';
    return String(st.mtimeMs) + ':' + String(st.size);
  } catch {
    /* 可吞:测试虚拟路径或无权限文件无法stat时退回不缓存 */
    return '';
  }
}

function extractRevision(spec, idx, totalSpecs, result, blocks) {
  const val = result && typeof result === 'object' ? result.value : null;
  if (totalSpecs > 1 || (val?.data && Array.isArray(val.data.items)) || (result?.data && Array.isArray(result.data.items))) {
    const itemRev = val?.data?.items?.[idx]?.revision ?? result?.data?.items?.[idx]?.revision;
    if (typeof itemRev === 'string' && itemRev.trim()) return itemRev.trim();
  }
  if (totalSpecs === 1) {
    const direct = val?.data?.revision ?? val?.revision ?? result?.data?.revision ?? result?.revision;
    if (typeof direct === 'string' && direct.trim()) return direct.trim();
    const fromText = extractRevisionFromText(blocks || result?.content);
    if (fromText) return fromText;
  }
  return statFallbackRevision(spec.resolvedPath);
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

function findMatchingEntry(st, sp, hotWindow) {
  const exact = st.entries.get(sp.key);
  if (exact && exact.revision === sp.revision && (st.turn - exact.lastTurn) <= hotWindow) {
    return { entryKey: sp.key, entry: exact };
  }
  if (sp.key !== sp.fullKey) {
    const fullEntry = st.entries.get(sp.fullKey);
    if (fullEntry && fullEntry.isFull === true && fullEntry.revision === sp.revision && (st.turn - fullEntry.lastTurn) <= hotWindow) {
      return { entryKey: sp.fullKey, entry: fullEntry };
    }
  }
  return null;
}

function recordMiss(st, sp) {
  st.hitCounts.delete(sp.key);
  st.hitCounts.set(sp.key, 0);
  trimMap(st.hitCounts, MAX_ENTRIES_PER_SESSION * 2);
  if (!sp.revision) return;
  st.entries.delete(sp.key);
  st.entries.set(sp.key, {
    normPath: sp.normPath,
    view: sp.view,
    revision: sp.revision,
    lastTurn: st.turn,
    isFull: Boolean(sp.isFull),
  });
  trimMap(st.entries, MAX_ENTRIES_PER_SESSION);
}

function recordHit(st, sp, matched) {
  const prevHits = st.hitCounts.get(sp.key) || 0;
  st.hitCounts.delete(sp.key);
  st.hitCounts.set(sp.key, prevHits + 1);
  trimMap(st.hitCounts, MAX_ENTRIES_PER_SESSION * 2);
  // 注意:短路不刷新lastTurn,保证原文出热窗(18<dedupe 24)后必放行重读
  if (matched && st.entries.has(matched.entryKey)) {
    st.entries.delete(matched.entryKey);
    st.entries.set(matched.entryKey, matched.entry);
  }
}

function evaluateCache({ sessionId, tool, exec, result, blocks, config = {}, allowPartial = false }) {
  const tn = String(tool || exec?._tool || toolName(exec) || '').toLowerCase();
  if (!READ_TOOLS.has(tn)) return { hit: false, partialHit: false, tn };
  if (result && typeof result === 'object' && result.isError === true) return { hit: false, partialHit: false, tn };

  const specs = extractReadSpecs(tn, exec);
  if (!specs.length) return { hit: false, partialHit: false, tn };

  const st = getSession(sessionId);
  const rawWin = Number(config?.hotWindow);
  const hotWindow = Number.isFinite(rawWin) && rawWin >= 1
    ? Math.min(MAX_HOT_WINDOW, Math.trunc(rawWin))
    : DEFAULT_HOT_WINDOW;
  const escapeOk = hasOkFlag('REPEAT_OK', exec?.arguments);

  const resolvedSpecs = [];
  for (let i = 0; i < specs.length; i += 1) {
    const rev = extractRevision(specs[i], i, specs.length, result, blocks);
    if (!rev && !allowPartial) return { hit: false, partialHit: false, tn };
    const isFull = rev ? isTrueFullResult(specs[i], i, specs.length, result, blocks) : false;
    resolvedSpecs.push({ ...specs[i], revision: rev, isFull });
  }

  const itemMatches = resolvedSpecs.map((sp) => {
    if (escapeOk || !sp.revision) return null;
    const prevHits = st.hitCounts.get(sp.key) || 0;
    if (prevHits >= 1) return null;
    return findMatchingEntry(st, sp, hotWindow);
  });

  const hitCount = itemMatches.filter(Boolean).length;
  const allHit = hitCount === resolvedSpecs.length && hitCount > 0;
  const partialHit = allowPartial && !allHit && hitCount > 0;

  if (allHit) {
    for (let i = 0; i < resolvedSpecs.length; i += 1) {
      recordHit(st, resolvedSpecs[i], itemMatches[i]);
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
        for (let i = 0; i < resolvedSpecs.length; i += 1) {
          if (itemMatches[i]) recordHit(st, resolvedSpecs[i], itemMatches[i]);
          else recordMiss(st, resolvedSpecs[i]);
        }
      },
      commitAllMiss() {
        for (const sp of resolvedSpecs) recordMiss(st, sp);
      },
    };
  }

  // 放行全文:记录/刷新各区间缓存并归零连续短路计数
  for (const sp of resolvedSpecs) recordMiss(st, sp);
  return { hit: false, partialHit: false, tn, resolvedSpecs, itemHits: resolvedSpecs.map(() => false) };
}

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

/** 每次顶层工具调用出口递增会话热窗计数 */
export function noteTopCall(sessionId) {
  const st = getSession(sessionId);
  st.turn += 1;
  return st.turn;
}

/** 写盘后失效对应路径(无明确路径时全会话兜底失效) */
export function invalidateWrite(sessionId, exec) {
  const name = exec?._tool || toolName(exec);
  if (!WRITE_INVALIDATE_TOOLS.has(name)) return 0;
  const sid = String(sessionId || 'global');
  const st = SESSIONS.get(sid);
  if (!st || (st.entries.size === 0 && st.hitCounts.size === 0)) return 0;
  const paths = extractWritePaths(exec);
  if (paths.length === 0) {
    const n = st.entries.size;
    st.entries.clear();
    st.hitCounts.clear();
    return n;
  }
  const pathSet = new Set(paths);
  let removed = 0;
  for (const [k, v] of st.entries.entries()) {
    if (pathSet.has(v.normPath)) {
      st.entries.delete(k);
      removed += 1;
    }
  }
  for (const k of st.hitCounts.keys()) {
    const sep = k.indexOf('|');
    const np = sep >= 0 ? k.slice(0, sep) : k;
    if (pathSet.has(np)) st.hitCounts.delete(k);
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
  // 非破坏性浅合并:完整保留 origVal.data / data.items[].content,仅附加缓存命中统计字段
  const preservedValue = (origVal && typeof origVal === 'object' && !Array.isArray(origVal))
    ? { ...origVal, ...meta }
    : origVal;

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
    nextRes = preservedValue;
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
