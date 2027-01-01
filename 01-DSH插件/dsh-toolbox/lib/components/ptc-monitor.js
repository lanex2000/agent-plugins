/**
 * 做什么:components/ptc-monitor.js —— PTC 批量调用监控、读截断/删移提醒、search-guard 绕闸观察窗与 post-execute 编排
 * 入口:registerRunCodeTurn、consumeEvidenceReadBudget、noteInnerReadRepeat、settleInnerReadReservation、noteSearchEvasion、collectPostExecHints、trackInnerPostExecute、finishRunCodePostExecute、runPostExecute
 * 判据:node --check;test/guards.cases.mjs 与 test/output-guard.cases.mjs 全绿
 * 变更:2026-12-20(Gemini 4 Neon): 自 lib/guards/index.js 拆出;REMOVE_TOOLS 改用 shared 单一真源;读截断提示限 READ_TOOLS 且只看结构化字段/文本块;run_code 收口先按 toolName 判定再清 rootSubCalls;[poll-hint] 接入 trackInnerPostExecute 写入 rootHintStash;hasLongJsSleepWithPoll 先 stripComments 并扫全部 setTimeout(支持逗号回调/数字分隔符);30 步重置清 ptcHintedPaths;FALLBACK_POLL_HISTORY 改 boundedMap(128);默认关闭单子调用/0-inner [ptc-hint] 噪音(PTC_HINT_SINGLE=1 可恢复);2027-01-01:session_event_read加每会话每用户轮真执行10次硬预算(第11次入口抛错),PTC内层同run_code同规范路径第二次读入口硬拒并由内层写盘失效放行重读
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
  cmdText,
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
const EVIDENCE_READ_BUDGET_MAX = 10;
let _getUserTurnSeq = () => 0;
try {
  const _div = await import("../../../maid-agent-team-dsh/lib/modules/division.js");
  if (typeof _div?.getUserTurnSeq === "function") _getUserTurnSeq = _div.getUserTurnSeq;
} catch { /* 可吞:独立运行 dsh-toolbox 时回退外层run_code轮次登记或session累计 */ }

function evidenceRootKey(normExec) {
  return String(normExec?._rootCallId || resolveRootCallId(normExec) || "");
}

/** 顶层run_code过闸时登记真实turnId与会话,供同root的内层session_event_read共享用户轮预算;空值或等同rootCallId视为不稳定 */
export function registerRunCodeTurn(normExec, sid, state) {
  if (normExec?._tool !== "run_code" || normExec?.parent != null) return null;
  const rootKey = evidenceRootKey(normExec);
  const turnId = String(normExec?._turnId || "");
  if (!rootKey || !turnId || turnId === rootKey) return null;
  state.runCodeTurnByRoot.set(rootKey, { sid, turnId });
  return { sid, turnId };
}

/** session_event_read每会话每用户轮真执行预算;seq>0优先,其次外层run_code登记的真实turnId,取不到则回退session级累计上限;仅即将调用next前扣次 */
export function consumeEvidenceReadBudget(normExec, sid, state) {
  if (normExec?._tool !== "session_event_read") return null;
  const prev = state.evidenceReadBudget.get(sid);
  let turnKey = "";
  try {
    const seq = Number(_getUserTurnSeq(sid) || 0);
    if (Number.isFinite(seq) && seq > 0) turnKey = "user-turn:" + seq;
  } catch { /* 可吞:取不到共享轮次时回退外层登记 */ }
  const rootKey = evidenceRootKey(normExec);
  if (!turnKey) {
    const owner = rootKey ? state.runCodeTurnByRoot.get(rootKey) : null;
    if (owner && owner.sid === sid && owner.turnId) turnKey = "root-turn:" + owner.turnId;
  }
  if (!turnKey && normExec?.parent == null) {
    const ownTurn = String(normExec?._turnId || "");
    if (ownTurn && ownTurn !== rootKey) turnKey = "exec-turn:" + ownTurn;
  }
  if (!turnKey) turnKey = prev && prev.turnKey ? prev.turnKey : "session-cumulative";
  const used = prev && prev.turnKey === turnKey ? Number(prev.used || 0) : 0;
  if (used >= EVIDENCE_READ_BUDGET_MAX) return { blocked: true, used, limit: EVIDENCE_READ_BUDGET_MAX, turnKey };
  state.evidenceReadBudget.set(sid, { turnKey, used: used + 1 });
  return { blocked: false, used: used + 1, limit: EVIDENCE_READ_BUDGET_MAX, turnKey };
}

/** PTC内层读硬闸:同rootCallId+规范路径+完全相同分片暂占待确认;命中任一在途/已确认键即拒,首次成功返回后才确认 */
export function noteInnerReadRepeat(exec, normExec, state) {
  if (!(exec && exec.parent && READ_TOOLS.has(normExec._tool))) return null;
  const rk0 = String(normExec?._rootCallId || resolveRootCallId(exec) || "");
  if (!rk0) return null;
  const rawPaths = extractReadPaths(exec.arguments);
  if (!rawPaths.length) return null;
  const args = exec.arguments && typeof exec.arguments === "object" ? exec.arguments : {};
  const base = String(args.cwd || args.workdir || exec?.cwd || "");
  const itemByRaw = new Map();
  if (Array.isArray(args.files)) {
    for (const item of args.files) {
      if (!item || typeof item !== "object") continue;
      const rawItemPath = item.path ?? item.file_path ?? item.filePath ?? item.AbsolutePath ?? item.target_file ?? "";
      if (typeof rawItemPath === "string" && rawItemPath.trim()) itemByRaw.set(rawItemPath.trim(), item);
    }
  }
  const keys = [...new Set(rawPaths.map((rawPath) => {
    const norm = normPath(rawPath, base);
    if (!norm) return "";
    const item = itemByRaw.get(rawPath);
    return readSliceKey(norm, item || args);
  }).filter(Boolean))];
  if (!keys.length) return null;
  const m0 = state.readRepeat.ensure(rk0, () => new Map());
  const dup = keys.find((k) => m0.has(k));
  if (dup) return { blocked: true, path: dup, tool: normExec._tool };
  const token = {};
  for (const k of keys) m0.set(k, { token, confirmed: false });
  trimMap(m0, 64);
  return { blocked: false, reservation: { map: m0, keys, token } };
}

/** 首次读成功返回才确认占键;抛错/失败结果释放,让后续重试可用;若期间已被写入失效清除则不再回填 */
export function settleInnerReadReservation(reservation, ok) {
  if (!reservation || !reservation.map || !Array.isArray(reservation.keys)) return;
  for (const k of reservation.keys) {
    const cur = reservation.map.get(k);
    if (!cur || cur.token !== reservation.token) continue;
    if (ok) cur.confirmed = true;
    else reservation.map.delete(k);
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

// === 内层shell明确写识别(shared无现成导出;只认写cmdlet/重定向/tee,引号内文本先遮罩防只读命令误判) ===
const INNER_SHELL_CMDLET_RE = /\b(?:Set-Content|Add-Content|Clear-Content|Out-File|Set-Item|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item|Tee-Object|Export-Csv|Export-Clixml|Start-Transcript|sc|ac)\b/i;
const INNER_SHELL_REDIR_RE = /(?:^|[\s;|&])(?:[0-9]*)>>?\|?\s*(?!&[0-9])("[^"]+"|'[^']+'|[^\s;|&<>]+)/g;
const INNER_SHELL_CMDLET_PATH_RE = /\b(?:Set-Content|Add-Content|Clear-Content|Out-File|Set-Item|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item|Tee-Object|Export-Csv|Export-Clixml|Start-Transcript|sc|ac)\b(?:[^\n;|&]*?\s+-(?:Path|LiteralPath|FilePath)\s+("[^"]+"|'[^']+'|[^\s;|&]+)|\s+("[^"]+"|'[^']+'|[^\s;|&-]+))/gi;
const INNER_SHELL_TEE_RE = /\btee\b(?:\s+-[a-zA-Z]+)*\s+("[^"]+"|'[^']+'|[^\s;|&-][^\s;|&]*)/gi;

function innerShellWriteEvidence(exec) {
  const args = exec?.arguments && typeof exec.arguments === "object" ? exec.arguments : {};
  const raw = cmdText(args);
  if (!raw) return { wrote: false, unknown: false, paths: [] };
  const cleaned = stripComments(raw);
  if (!cleaned.trim()) return { wrote: false, unknown: false, paths: [] };
  const masked = cleaned.replace(/'(?:[^']|'')*'/g, "Q").replace(/"(?:[^"]|"")*"/g, "Q");
  const detected = INNER_SHELL_CMDLET_RE.test(masked)
    || /(?:^|[\s;|&])(?:[0-9]*)>>?\|?\s*(?!&[0-9])\S/.test(masked)
    || /\btee\b/i.test(masked);
  if (!detected) return { wrote: false, unknown: false, paths: [] };
  const targets = [];
  let m;
  INNER_SHELL_REDIR_RE.lastIndex = 0;
  while ((m = INNER_SHELL_REDIR_RE.exec(cleaned))) targets.push(m[1]);
  INNER_SHELL_CMDLET_PATH_RE.lastIndex = 0;
  while ((m = INNER_SHELL_CMDLET_PATH_RE.exec(cleaned))) targets.push(m[1] || m[2]);
  INNER_SHELL_TEE_RE.lastIndex = 0;
  while ((m = INNER_SHELL_TEE_RE.exec(cleaned))) targets.push(m[1]);
  const cwd = String(args.cwd || args.workdir || exec?.cwd || "");
  const paths = new Set();
  let unknown = false;
  let nullOnly = false;
  for (const t of targets) {
    const p = String(t || "").trim().replace(/^["']|["']$/g, "");
    if (!p) continue;
    if (/^(?:\$null|null|nul|\/dev\/null)$/i.test(p)) { nullOnly = true; continue; }
    if (/[$*?{}\[\]]|\x60|%[^%\s]+%|^\(/.test(p)) { unknown = true; continue; }
    const key = normPath(p, cwd);
    if (key) paths.add(key); else unknown = true;
  }
  if (!paths.size && !unknown && !nullOnly) unknown = true;
  const wrote = paths.size > 0 || unknown;
  return { wrote, unknown, paths: [...paths] };
}

/** post-execute 内层调用统计:记录写失效、跨轮重复读、子调用数与提示暂存 */
export function trackInnerPostExecute(exec, rootKey, ownHints, state) {
  const innerSid = resolveSessionId(exec);
  const innerTool = toolName(exec);
  if (ALL_INVALIDATE_TOOLS.has(innerTool)) {
    const writeExec = { _tool: innerTool, arguments: exec?.arguments || {}, cwd: exec?.cwd };
    readCache.invalidateWrite(innerSid, writeExec);
    const seenReads = rootKey ? state.readRepeat.get(rootKey) : null;
    if (seenReads) {
      const written = extractWritePaths(writeExec, { tools: ALL_INVALIDATE_TOOLS });
      const isShell = SHELL_TOOLS.has(innerTool) && innerTool !== "run_code" && innerTool !== "code";
      const shellWrite = isShell ? innerShellWriteEvidence(writeExec) : { wrote: false, unknown: false, paths: [] };
      if (shellWrite.unknown) {
        // 明确识别到写入操作但目标为变量/通配等不可解析路径:清空该root门记录放行写后重读
        seenReads.clear();
      } else {
        // 仅删除明确识别出的写路径(普通只读pwsh/git status等无写路径时不动门记录);含该路径全部已读分片
        for (const wt of [...new Set([...written, ...shellWrite.paths])]) {
          seenReads.delete(wt);
          const prefix = wt + "#";
          for (const k of seenReads.keys()) if (k.startsWith(prefix)) seenReads.delete(k);
        }
      }
    }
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

/** post-execute 顶层 run_code 收口:产出 batch:n 与 [ptc-hint],并清理本次run_code内层读门记录(重复已由入口硬拒) */
export function finishRunCodePostExecute(exec, rootKey, postSid, state, emit) {
  if (toolName(exec) !== "run_code") return null;
  const subCalls = rootKey ? (state.rootSubCalls.get(rootKey) || 0) : 0;
  if (rootKey) state.rootSubCalls.delete(rootKey);

  emit({ source: "batch:n", detail: "run_code subCalls=" + subCalls });
  if (rootKey) {
    state.readRepeat.delete(rootKey);
    state.runCodeTurnByRoot.delete(rootKey);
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
