/**
 * 做什么:components/read-cache.js —— 顶层直调与 PTC 内层重复读短路缓存(P0降噪保窗,防与dedupe折旧撞车)
 * 入口:NAME、READ_CACHE_TOOLS、WRITE_INVALIDATE_TOOLS、DEFAULT_HOT_WINDOW、noteTopCall、invalidateWrite、invalidateSession、maybeShortCircuit、maybeInnerShortCircuit、reset、extractWritePaths
 * 判据:node --check本文件;node test/read-cache.cases.mjs末行CASES PASS;红=同revision未短路/写后未失效/超热窗误短路/二次逃生失效/破坏PTC内层value契约
 * 变更:2026-12-07(Gemini 4 Neon): 新建顶层重复读短路组件(热窗18<dedupe 24、写盘失效、连续第2次/REPEAT_OK=1逃生放行)
 * 2026-12-12(Gemini 4 Neon): 复用shared.js的READ_TOOLS/WRITE_INVALIDATE_TOOLS/extractWritePaths与hasOkFlag(兼容repeat_ok=1/'1')
 * 2026-12-12: 新增 maybeInnerShortCircuit(exec, res) 支持 PTC 内层结构化短路({cached:true,unchanged:true,revision,path,hint}),严守宿主 value 对象契约
 * ⚠ 踩过:顶层 post-execute 返回可读短提示,PTC 内层 execute 短路必须保留 value 对象结构(严禁改为纯文本);短路时不刷新lastTurn,保证原文出热窗后必放行重读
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

const SESSIONS = new Map();

function getSession(sessionId) {
  const sid = String(sessionId || 'global');
  let st = SESSIONS.get(sid);
  if (!st) {
    st = { turn: 0, entries: new Map() };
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

function evaluateCache({ sessionId, tool, exec, result, blocks, config = {} }) {
  const tn = String(tool || exec?._tool || toolName(exec) || '').toLowerCase();
  if (!READ_TOOLS.has(tn)) return { hit: false, tn };
  if (result && typeof result === 'object' && result.isError === true) return { hit: false, tn };

  const specs = extractReadSpecs(tn, exec);
  if (!specs.length) return { hit: false, tn };

  const st = getSession(sessionId);
  const rawWin = Number(config?.hotWindow);
  const hotWindow = Number.isFinite(rawWin) && rawWin >= 1
    ? Math.min(MAX_HOT_WINDOW, Math.trunc(rawWin))
    : DEFAULT_HOT_WINDOW;
  const escapeOk = hasOkFlag('REPEAT_OK', exec?.arguments);

  const resolvedSpecs = [];
  for (let i = 0; i < specs.length; i += 1) {
    const rev = extractRevision(specs[i], i, specs.length, result, blocks);
    if (!rev) return { hit: false, tn };
    resolvedSpecs.push({ ...specs[i], revision: rev });
  }

  let allHit = !escapeOk;
  if (allHit) {
    for (const sp of resolvedSpecs) {
      const entry = st.entries.get(sp.key);
      if (!entry || entry.revision !== sp.revision || (st.turn - entry.lastTurn) > hotWindow || entry.consecutiveHits >= 1) {
        allHit = false;
        break;
      }
    }
  }

  if (allHit) {
    for (const sp of resolvedSpecs) {
      const entry = st.entries.get(sp.key);
      entry.consecutiveHits += 1;
      // 注意:短路不刷新lastTurn,保证原文出热窗(18<dedupe 24)后必放行重读
      st.entries.delete(sp.key);
      st.entries.set(sp.key, entry);
    }
    return { hit: true, tn, resolvedSpecs };
  }

  // 放行全文:记录/刷新各区间缓存并归零连续短路计数
  for (const sp of resolvedSpecs) {
    st.entries.delete(sp.key);
    st.entries.set(sp.key, {
      normPath: sp.normPath,
      revision: sp.revision,
      lastTurn: st.turn,
      consecutiveHits: 0,
    });
    trimMap(st.entries, MAX_ENTRIES_PER_SESSION);
  }
  return { hit: false, tn, resolvedSpecs };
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
  if (!st || st.entries.size === 0) return 0;
  const paths = extractWritePaths(exec);
  if (paths.length === 0) {
    const n = st.entries.size;
    st.entries.clear();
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
  return removed;
}

export function invalidateSession(sessionId) {
  SESSIONS.delete(String(sessionId || 'global'));
}

/**
 * 顶层直调 post-execute 出口判定是否短路重复读
 * @returns {{ shortCircuited: boolean, blocks?: Array<{type:string,text:string}>, detail?: string, fixHint?: string }}
 */
export function maybeShortCircuit({ sessionId, tool, exec, result, blocks, config = {} } = {}) {
  const ev = evaluateCache({ sessionId, tool, exec, result, blocks, config });
  if (!ev.hit) return { shortCircuited: false };
  const { tn, resolvedSpecs } = ev;
  const msg = resolvedSpecs.length === 1
    ? '[read-cache 重复读短路] 文件未变(' + resolvedSpecs[0].displayPath + ', 行段:' + resolvedSpecs[0].rangeDesc + ', revision:' + resolvedSpecs[0].revision + '); 内容仍在近期上下文热区内; 若确需重看再读一次将放行全文'
    : '[read-cache 重复读短路] 以下' + resolvedSpecs.length + '个文件均未变且仍在近期上下文热区内; 若确需重看再读一次将放行全文\n'
      + resolvedSpecs.map((s) => '- ' + s.displayPath + ' (' + s.rangeDesc + ', revision:' + s.revision + ')').join('\n');
  return {
    shortCircuited: true,
    blocks: [{ type: 'text', text: msg }],
    detail: 'SHORT_CIRCUIT ' + tn + ' ' + resolvedSpecs.map((s) => s.displayPath).join(','),
    fixHint: '文件未变可直接复用上下文内容,确需重读请传 repeat_ok:true 或再读一次',
  };
}

/**
 * PTC 内层 execute 出口结构化短路:保留宿主 value 对象契约,严禁降级为纯文本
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
  });
  if (!ev.hit) return { shortCircuited: false, res };

  const { tn, resolvedSpecs } = ev;
  const compact = resolvedSpecs.length === 1
    ? {
      cached: true,
      unchanged: true,
      revision: resolvedSpecs[0].revision,
      path: resolvedSpecs[0].displayPath,
      hint: '文件未变(revision:' + resolvedSpecs[0].revision + '),复用前文已读结果,确需重读传 repeat_ok:true 或再读一次',
    }
    : {
      cached: true,
      unchanged: true,
      revision: resolvedSpecs.map((s) => s.revision).join(','),
      path: resolvedSpecs.map((s) => s.displayPath).join(','),
      hint: '全部' + resolvedSpecs.length + '个文件未变,复用前文已读结果,确需重读传 repeat_ok:true 或再读一次',
      items: resolvedSpecs.map((s) => ({
        cached: true,
        unchanged: true,
        revision: s.revision,
        path: s.displayPath,
        hint: '文件未变(revision:' + s.revision + '),复用前文已读结果',
      })),
    };

  const hasHostEnvelope = Object.hasOwn(res, 'isError') && Object.hasOwn(res, 'value');
  let nextRes;
  if (hasHostEnvelope) {
    nextRes = {
      ...res,
      value: compact,
      ...(Array.isArray(res.content) ? { content: [{ type: 'text', text: JSON.stringify(compact) }] } : {}),
    };
  } else if (Object.hasOwn(res, 'value')) {
    nextRes = { ...res, value: compact };
  } else {
    nextRes = compact;
  }

  return {
    shortCircuited: true,
    res: nextRes,
    value: compact,
    detail: 'INNER_SHORT_CIRCUIT ' + tn + ' ' + resolvedSpecs.map((s) => s.displayPath).join(','),
    fixHint: compact.hint,
  };
}

/** 探针/单测清状态 */
export function reset(sessionId) {
  if (sessionId) SESSIONS.delete(String(sessionId));
  else SESSIONS.clear();
}
