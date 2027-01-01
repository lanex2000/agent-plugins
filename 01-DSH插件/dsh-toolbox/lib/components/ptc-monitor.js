/**
 * 做什么:components/ptc-monitor.js —— PTC 批量调用监控、读截断/删移提醒、search-guard 绕闸观察窗与 post-execute 编排
 * 入口:noteInnerReadRepeat、noteSearchEvasion、collectPostExecHints、trackInnerPostExecute、finishRunCodePostExecute、runPostExecute
 * 判据:node --check;test/guards.cases.mjs 与 test/output-guard.cases.mjs 全绿
 * 变更:2026-12-20(Gemini 4 Neon): 自 lib/guards/index.js 拆出;REMOVE_TOOLS 改用 shared 单一真源;读截断提示限 READ_TOOLS 且只看结构化字段/文本块;run_code 收口先按 toolName 判定再清 rootSubCalls;[poll-hint] 接入 trackInnerPostExecute 写入 rootHintStash;hasLongJsSleepWithPoll 先 stripComments 并扫全部 setTimeout(支持逗号回调/数字分隔符);30 步重置清 ptcHintedPaths;FALLBACK_POLL_HISTORY 改 boundedMap(128);默认关闭单子调用/0-inner [ptc-hint] 噪音(PTC_HINT_SINGLE=1 可恢复)
 * ⚠ 踩过:内层写失效必须覆盖 ops_batch/apply_patch,避免 PTC 重复读误报
 */
import { resolveRootCallId } from "../../../_shared/core/obs-writer.mjs";
import { resolveSessionId } from "../../../_shared/core/session-id.mjs";
import { addBoundedSet, boundedMap } from "./guard-state.js";
import * as outputGuard from "./output-guard.js";
import * as readCache from "./read-cache.js";
import * as searchGuard from "./search-guard.js";
import {
  READ_TOOLS,
  REMOVE_TOOLS,
  SHELL_TOOLS,
  WRITE_INVALIDATE_TOOLS,
  extractReadPaths,
  extractWritePaths,
  normPath,
  stripComments,
  toolName,
  trimMap,
} from "./shared.js";

const ALL_INVALIDATE_TOOLS = new Set([...WRITE_INVALIDATE_TOOLS, ...REMOVE_TOOLS, ...SHELL_TOOLS]);

// === 常量与轮询检测 ===
const MAX_PTC_HINTS_PER_WINDOW = 8;
const PTC_HINT_RESET_TURNS = 30;
const PTC_READ_HOT_TURNS = 12;
const EVASION_WINDOW_MS = 90_000;
const POLL_WINDOW_MS = 60_000;
const POLL_TOOLS = new Set(["list_agents", "team_task_list"]);
const POLL_RESET_TOOLS = new Set(["spawn_teammate", "team_task_create", "team_task_update", "send_message"]);
const SINGLE_SHOT_EXEMPT = new Set(["maid_ask", "ask_user_question", "exit_plan_mode", "maid_session"]);
const SEARCH_LEGIT_TOOLS = new Set(["dsh_find", "read_image", ...READ_TOOLS]);
const FALLBACK_POLL_HISTORY = boundedMap(128);

/** 括号/引号感知提取 setTimeout 第 2 个顶层参数,支持含逗号回调与数字分隔符 */
function splitTopArgs(body) {
  const args = [];
  let cur = "";
  let depth = 0;
  let q = "";
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (q) {
      cur += ch;
      if (ch === "\\" && i + 1 < body.length) { i += 1; cur += body[i]; continue; }
      if (ch === q) q = "";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { q = ch; cur += ch; continue; }
    if (ch === "(" || ch === "{" || ch === "[") { depth += 1; cur += ch; continue; }
    if (ch === ")" || ch === "}" || ch === "]") { depth = Math.max(0, depth - 1); cur += ch; continue; }
    if (ch === "," && depth === 0) {
      args.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) args.push(cur.trim());
  return args;
}

function hasLongJsSleepWithPoll(exec) {
  const raw = String(exec?.arguments?.code ?? exec?.arguments?.script ?? "");
  if (!raw) return false;
  const code = stripComments(raw);
  if (!/(?:list_agents|team_task_list|statSync|maid_team|maid_session)/.test(code)) return false;
  const re = /\bsetTimeout\s*\(/g;
  let m;
  while ((m = re.exec(code))) {
    let i = m.index + m[0].length;
    let depth = 1;
    let q = "";
    while (i < code.length && depth > 0) {
      const ch = code[i];
      if (q) {
        if (ch === "\\" && i + 1 < code.length) { i += 2; continue; }
        if (ch === q) q = "";
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") { q = ch; i += 1; continue; }
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      i += 1;
    }
    const callBody = code.slice(m.index + m[0].length, depth === 0 ? i - 1 : i);
    const topArgs = splitTopArgs(callBody);
    if (topArgs.length < 2) continue;
    const delayExpr = topArgs[1].replace(/_/g, "").trim();
    if (!/^\d+(?:\s*\*\s*\d+)*$/.test(delayExpr)) continue;
    const nums = delayExpr.split("*").map((s) => Number(s.trim()));
    if (nums.some((n) => !Number.isFinite(n))) continue;
    const ms = nums.reduce((acc, n) => acc * n, 1);
    if (ms >= 5000) return true;
  }
  return false;
}

function notePollHint(tn, postSid, state, nowMs, rootKey = "") {
  const store = state?.pollHistory || FALLBACK_POLL_HISTORY;
  if (POLL_RESET_TOOLS.has(tn)) {
    store.delete(postSid);
    return null;
  }
  if (!POLL_TOOLS.has(tn)) return null;
  const prev = store.get(postSid);
  const cutoff = nowMs - POLL_WINDOW_MS;
  const recent = (Array.isArray(prev) ? prev : [])
    .map((x) => (typeof x === "number" ? { ts: x, rootKey: "" } : x))
    .filter((x) => x && x.ts >= cutoff);
  // 同一 rootCallId 内 250ms 内的并发检查只计 1 次, 避免同轮并查多目标误报; 间隔>=1s 的串行轮询仍正常计次
  const alreadyCountedSameRoot = Boolean(rootKey) && recent.some((x) => x.rootKey && x.rootKey === rootKey && Math.abs(nowMs - x.ts) < 250);
  if (!alreadyCountedSameRoot) {
    recent.push({ ts: nowMs, rootKey: rootKey || "" });
  }
  store.set(postSid, recent);
  if (!alreadyCountedSameRoot && recent.length >= 3) {
    return "[poll-hint] 同会话 60s 内已连续 " + recent.length + " 次 " + tn + " 轮询且期间无派单或改卡;建议先等子格汇报或合并检查";
  }
  return null;
}

// === 执行前后监控 ===
/** 顶层 run_code 的内层读操作按 rootCallId 归组计次 */
export function noteInnerReadRepeat(exec, normExec, state) {
  if (!(exec && exec.parent && READ_TOOLS.has(normExec._tool))) return;
  const rk0 = String(normExec?._rootCallId || resolveRootCallId(exec) || "");
  const paths0 = rk0 ? extractReadPaths(exec.arguments) : [];
  if (!paths0.length) return;
  const m0 = state.readRepeat.ensure(rk0, () => new Map());
  for (const p0 of paths0) {
    m0.set(p0, (m0.get(p0) || 0) + 1);
    trimMap(m0, 64);
  }
}

/** search-guard拦截后1-2步绕闸观察窗(仅WARN留痕) */
export function noteSearchEvasion(normExec, sid, state, emit) {
  const sb = state.lastSearchBlock.get(sid);
  if (!sb) return;
  if (SEARCH_LEGIT_TOOLS.has(normExec._tool) || (normExec._ts - sb.ts) > EVASION_WINDOW_MS) {
    state.lastSearchBlock.delete(sid);
    return;
  }
  // run_code经tools.dsh_find合规取证只清误报观察窗；不豁免search-guard拦截本身
  if (normExec._tool === "run_code") {
    const code = String(normExec._cmd || normExec._rootCmd || "");
    if (/tools\.dsh_find\s*\(/.test(code)) {
      state.lastSearchBlock.delete(sid);
      return;
    }
  }
  sb.steps += 1;
  if (searchGuard.EXEC_TOOLS.has(normExec._tool) && sb.steps <= 2) {
    emit({
      source: "search-guard:evasion",
      detail: "WARN SEARCH_GUARD_EVASION_SUSPECT step=" + sb.steps + " tool=" + normExec._tool + " cmd=" + normExec._cmd.replace(/\s+/g, " ").slice(0, 80),
    });
  }
  if (sb.steps >= 2) state.lastSearchBlock.delete(sid);
}

/** 执行后收集读截断与删/移文件提醒;仅看读工具结果的结构化截断字段与 content 文本块,不再对任意输出全量 JSON.stringify 扫词 */
function readResultTruncated(res) {
  if (!res) return false;
  if (typeof res === "string") {
    return /complete=false/i.test(res) || /"truncated"\s*:\s*true/i.test(res) || /TruncatedBy:\s*(?!none\b)/i.test(res);
  }
  const seen = new Set();
  const stack = [res];
  let visited = 0;
  while (stack.length && visited < 64) {
    const cur = stack.pop();
    if (!cur || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);
    visited += 1;
    if (cur.truncated === true || cur.complete === false) return true;
    if (typeof cur.truncatedBy === "string") {
      const tb = cur.truncatedBy.trim().toLowerCase();
      if (tb && tb !== "none") return true;
    }
    for (const key of ["value", "structuredContent", "data", "result", "output", "meta"]) {
      const v = cur[key];
      if (v && typeof v === "object" && !Array.isArray(v)) stack.push(v);
    }
    if (Array.isArray(cur.content)) {
      for (const b of cur.content) {
        if (!b || typeof b.text !== "string") continue;
        if (/complete=false/i.test(b.text) || /"truncated"\s*:\s*true/i.test(b.text) || /TruncatedBy:\s*(?!none\b)/i.test(b.text)) return true;
      }
    }
  }
  return false;
}

export function collectPostExecHints(normExec, res, emit) {
  const hints = [];
  try {
    if (READ_TOOLS.has(normExec._tool) && readResultTruncated(res)) {
      emit({ source: "read-truncated", detail: "READ_TRUNCATED tool=" + normExec._tool });
      hints.push("[read-truncated] 当前读取已截断(仅返回部分行),请勿对未读内容下结论");
    }
  } catch { /* 可吞:提示失败不影响返回 */ }

  const rmText = normExec._cmd;
  if (REMOVE_TOOLS.has(normExec._tool) || /SendToRecycleBin|Remove-Item|DeleteFile|\brm\s+-[rf]|\bgit\s+rm\b/.test(rmText)) {
    const a = normExec.arguments;
    const argPath = a.path ?? a.file_path ?? (Array.isArray(a.paths) ? a.paths[0] : null);
    const target = String(argPath ?? rmText).slice(0, 120);
    emit({ source: "file-removal", detail: "FILE_REMOVAL tool=" + normExec._tool + " target=" + target });
    hints.push("[file-removal] 本步在删或移文件：" + target + "；若属正式件，越权即停、先复原再报");
  }

  return hints;
}

// === post-execute 编排 ===
function readSliceKey(normP, args) {
  if (!normP) return "";
  const a = args && typeof args === "object" ? args : {};
  const off = a.offset ?? a.start_line ?? a.startLine ?? a.from_line ?? a.fromLine ?? a.line;
  const lim = a.limit ?? a.end_line ?? a.endLine ?? a.to_line ?? a.toLine ?? a.lines ?? a.count;
  const hasOff = off !== undefined && off !== null && off !== "";
  const hasLim = lim !== undefined && lim !== null && lim !== "";
  if (!hasOff && !hasLim) return normP;
  return normP + "#" + (hasOff ? String(off).trim() : "") + ":" + (hasLim ? String(lim).trim() : "");
}

/** post-execute 内层调用统计:记录写失效、跨轮重复读、子调用数与提示暂存 */
export function trackInnerPostExecute(exec, rootKey, ownHints, state) {
  const innerSid = resolveSessionId(exec);
  const innerTool = toolName(exec);
  if (ALL_INVALIDATE_TOOLS.has(innerTool)) {
    const writeExec = { _tool: innerTool, arguments: exec?.arguments || {}, cwd: exec?.cwd };
    readCache.invalidateWrite(innerSid, writeExec);
    const sReads = state.ptcRecentReads.get(innerSid);
    if (sReads) {
      for (const wt of extractWritePaths(writeExec, { tools: ALL_INVALIDATE_TOOLS })) {
        sReads.delete(wt);
        const prefix = wt + "#";
        for (const k of sReads.keys()) {
          if (k.startsWith(prefix)) sReads.delete(k);
        }
      }
    }
  } else if (READ_TOOLS.has(innerTool)) {
    const sReads = state.ptcRecentReads.ensure(innerSid, () => new Map());
    const topTurn = state.ptcHintCounts.get(innerSid + "|turn") || 0;
    for (const rawP of extractReadPaths(exec?.arguments || {})) {
      const normP = normPath(rawP);
      if (!normP) continue;
      const sliceKey = readSliceKey(normP, exec?.arguments);
      const prevTurn = sReads.get(sliceKey);
      if (prevTurn !== undefined && (topTurn - prevTurn) <= PTC_READ_HOT_TURNS && rootKey) {
        addBoundedSet(state.rootPtcReadRepeats.ensure(rootKey, () => new Set()), rawP, 32);
      }
      sReads.set(sliceKey, topTurn);
      trimMap(sReads, 128);
    }
  }
  if (rootKey) {
    state.rootSubCalls.set(rootKey, (state.rootSubCalls.get(rootKey) || 0) + 1);
    if (SINGLE_SHOT_EXEMPT.has(innerTool)) state.rootInteractive.set(rootKey, 1);
  }
  // 内层 PTC 调用同步接入 [poll-hint] 与重置,写入 rootHintStash 随外层回传
  const innerPollHint = notePollHint(innerTool, innerSid, state, typeof exec?._ts === "number" ? exec._ts : Date.now(), rootKey);
  const stashed = innerPollHint ? [...ownHints, innerPollHint] : ownHints;
  if (stashed.length && rootKey) {
    const cur = state.rootHintStash.get(rootKey) || [];
    state.rootHintStash.set(rootKey, [...cur, ...stashed].slice(-8));
  }
}

/** post-execute 顶层 run_code 收口:产出 batch:n、read:repeat 与 [ptc-hint] */
export function finishRunCodePostExecute(exec, rootKey, postSid, state, emit) {
  if (toolName(exec) !== "run_code") return null;
  const subCalls = rootKey ? (state.rootSubCalls.get(rootKey) || 0) : 0;
  if (rootKey) state.rootSubCalls.delete(rootKey);

  emit({ source: "batch:n", detail: "run_code subCalls=" + subCalls });
  const rmap = rootKey ? state.readRepeat.get(rootKey) : null;
  if (rmap) {
    state.readRepeat.delete(rootKey);
    for (const [rp, rn] of [...rmap.entries()].filter(([, n]) => n >= 2).slice(0, 3)) {
      emit({ source: "read:repeat", detail: "同一轮内重复读 " + rn + " 次: " + rp });
    }
  }
  const sawInteractive = state.rootInteractive.get(rootKey) === 1;
  if (rootKey) state.rootInteractive.delete(rootKey);
  const curTurn = (state.ptcHintCounts.get(postSid + "|turn") || 0) + 1;
  state.ptcHintCounts.set(postSid + "|turn", curTurn);
  // 每 30 步冷却窗口重置配额,避免长会话早期耗尽后静默失效
  const lastReset = state.ptcHintCounts.get(postSid + "|reset") || 0;
  let usedHints = state.ptcHintCounts.get(postSid) || 0;
  if (curTurn - lastReset >= PTC_HINT_RESET_TURNS) {
    usedHints = 0;
    state.ptcHintCounts.set(postSid, 0);
    state.ptcHintCounts.set(postSid + "|reset", curTurn);
    state.ptcHintedPaths.delete(postSid);
  }
  const ptcHints = [];
  const repSet = rootKey ? state.rootPtcReadRepeats.get(rootKey) : null;
  if (rootKey) state.rootPtcReadRepeats.delete(rootKey);
  if (repSet && repSet.size > 0 && usedHints < MAX_PTC_HINTS_PER_WINDOW) {
    const hintedSet = state.ptcHintedPaths.ensure(postSid, () => new Set());
    const fresh = [...repSet].filter((p) => !hintedSet.has(p)).slice(0, 2);
    if (fresh.length) {
      for (const p of fresh) addBoundedSet(hintedSet, p, 64);
      ptcHints.push("重复读:" + fresh.join(", "));
    }
  }
  // 0-inner 纯 Node 计算不清零单发连续计数;连续 >=4 次纯脚本碎步默认关闭提示
  if (sawInteractive || subCalls > 1) {
    state.shellStreaks.set(postSid, 0);
    state.ptcHintCounts.set(postSid + "|zeroInner", 0);
  } else if (subCalls === 1) {
    state.ptcHintCounts.set(postSid + "|zeroInner", 0);
    const n = (state.shellStreaks.get(postSid) || 0) + 1;
    state.shellStreaks.set(postSid, n);
    if (n >= 2) {
      state.shellStreaks.set(postSid, 0);
      // 默认关闭单子调用 [ptc-hint] 噪音, 只保留同文件>=2次(12轮内)重读提示; PTC_HINT_SINGLE=1 可恢复
      if (process.env.PTC_HINT_SINGLE === '1' && usedHints < MAX_PTC_HINTS_PER_WINDOW) ptcHints.push("连续2次run_code仅1个子调用,只读探测/解压比对/多步检查请用Promise.all或单脚本合并");
    }
  } else if (subCalls === 0) {
    const z = (state.ptcHintCounts.get(postSid + "|zeroInner") || 0) + 1;
    state.ptcHintCounts.set(postSid + "|zeroInner", z);
    if (z >= 4) {
      state.ptcHintCounts.set(postSid + "|zeroInner", 0);
      if (process.env.PTC_HINT_SINGLE === '1' && usedHints < MAX_PTC_HINTS_PER_WINDOW) ptcHints.push("连续4次run_code纯脚本碎步(0子调用),建议合并为单次脚本一次算完");
    }
  }
  const softLines = [];
  if (hasLongJsSleepWithPoll(exec)) {
    softLines.push("[wait-hint] 检测到 run_code 内 setTimeout(>=5000ms) 伴随状态轮询;建议改事件驱动或合并单次检查");
  }
  if (ptcHints.length && usedHints < MAX_PTC_HINTS_PER_WINDOW) {
    state.ptcHintCounts.set(postSid, usedHints + 1);
    softLines.unshift("[ptc-hint] " + ptcHints.join("｜"));
  }
  return softLines.length ? softLines.join("\n") : null;
}

/** post-execute 顶层主处理:串联 output-guard、read-cache 与 PTC/提示回填 */
export function runPostExecute(exec, result, downstream, { state, outCfg, rcCfg, getModes, emit }) {
  if (downstream && typeof downstream === "object" && (downstream.kind === "block" || Object.hasOwn(downstream, "value"))) return downstream;
  const rootKey = resolveRootCallId(exec) || "";
  const scopedEmit = (hit) => emit({ ...(rootKey ? { rootCallId: rootKey } : {}), ...hit });
  const ownHints = state.takePendingHints(exec);
  if (exec?.parent !== undefined && exec?.parent !== null) {
    trackInnerPostExecute(exec, rootKey, ownHints, state);
    return downstream;
  }

  const base = (downstream && Array.isArray(downstream.content) ? downstream.content : null)
    || (result && Array.isArray(result.content) ? result.content : null);
  if (!base) return downstream;
  const pm = getModes();
  const postMode = pm[outputGuard.NAME] || outCfg.mode || "block";
  const tn = toolName(exec) || String(exec?.toolName || "").toLowerCase();
  const postSid = resolveSessionId(exec);
  readCache.noteTopCall(postSid);

  let blocks = base;
  let shortCircuited = false;
  const rcMode = pm[readCache.NAME] || rcCfg.mode || "block";
  if (rcCfg.enabled !== false && process.env.READ_CACHE_OFF !== "1" && rcMode !== "off" && READ_TOOLS.has(tn)) {
    const rcHit = readCache.maybeShortCircuit({ sessionId: postSid, tool: tn, exec, result, blocks: base, config: rcCfg });
    if (rcHit?.shortCircuited && Array.isArray(rcHit.blocks)) {
      blocks = rcHit.blocks;
      shortCircuited = true;
      scopedEmit({
        source: readCache.NAME,
        detail: rcHit.detail || ("SHORT_CIRCUIT " + tn),
        shortCircuit: true,
        ...(rcHit.fixHint ? { fixHint: rcHit.fixHint } : {}),
      });
    }
  }

  if (!shortCircuited && outCfg.enabled !== false && postMode !== "off") {
    const guarded = outputGuard.guardResult({ _tool: tn, arguments: exec?.arguments ?? {} }, base, { ...outCfg, mode: postMode, emit: scopedEmit });
    if (Array.isArray(guarded)) blocks = guarded;
  }

  const trailingTexts = [];
  const hints = [...(state.rootHintStash.get(rootKey) || []), ...ownHints];
  if (rootKey) state.rootHintStash.delete(rootKey);
  if (hints.length) trailingTexts.push(hints.join("\n"));
  const pollHint = notePollHint(tn, postSid, state, typeof exec?._ts === "number" ? exec._ts : Date.now(), rootKey);
  if (pollHint) trailingTexts.push(pollHint);
  const ptcLine = finishRunCodePostExecute(exec, rootKey, postSid, state, scopedEmit);
  if (ptcLine) trailingTexts.push(ptcLine);
  if (trailingTexts.length) blocks = [...blocks, ...trailingTexts.map((text) => ({ type: "text", text }))];

  const changed = blocks !== base && blocks.length !== base.length ? true : blocks.some((b, i) => b !== base[i]);
  if (!changed) return downstream;
  return { kind: "accept", content: blocks, ...(downstream && downstream.additionalContexts ? { additionalContexts: downstream.additionalContexts } : {}) };
}
