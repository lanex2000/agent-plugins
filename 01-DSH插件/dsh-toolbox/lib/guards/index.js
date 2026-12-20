/**
 * 做什么:dsh-toolbox/guards —— 拦截链纯编排器(合成件:fuck-long-timeouts + repo-guard-dsh，2026-10-27)
 * 入口:name、inject、normalizeExec、mountTeamGate、mountResidentProcessGuard、mountForeground、mountRepoGuard、mountBlockingGuard、mountDeleteGuard
 *   mountWaitAgentGuard、mountSearchGuard、mountIrreversibleGuard、mountRepeatGuard、mountApprovalGate、mountGateGuard、mountPeriodGuard、mountHashGuard、saveAskPartial、noteAskApproval、buildChain、apply
 * 判据:node --check本文件；红＝任一mount缺失或链顺序错；textGuard.mount(ctx 须位于 ctx.on("tools/execute" 之前
 * 变更:2026-12-12[Neon小姐](方案3): 纯编排器化——拆出 team-gate、resident-process-guard、ask-lifecycle、ptc-monitor、guard-state，复用 _shared/core/{session-id,obs-writer}.mjs
 * 2026-12-12: 透传 emit 给 noteAskApproval 记录同轮自答拒绝日志，并在卸载清理回调中调用 askLifecycle.reset()
 * 变更:2026-12-14: 修P1-9冻结arguments时浅拷贝回写exec.arguments;修P1-6 guardBlockStreaks按rootCallId去重计数;卸载时清periodGuard审批复用表
 * 2026-12-17(Gemini 4 Neon): v10 P0-3——repeatGuard.noteOutcome移至appendHintToRes之前防告警文案污染指纹;warnHints去重且限最多2条、每条<=120字
 * ⚠ 踩过:textGuard.mount(ctx 必须先于 ctx.on("tools/execute" 注册，否则 check-tool-hook-order.mjs 判红
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bjTimestamp, resolveRootCallId, runWithRootCallId, sanitizeFixHint } from "../../../_shared/core/obs-writer.mjs";
import { resolveSessionId } from "../../../_shared/core/session-id.mjs";
import { gateSection } from "../../../_shared/gate-modes.mjs";
import * as approvalGate from "../components/approval-gate.js";
import * as askLifecycle from "../components/ask-lifecycle.js";
import * as blockingGuard from "../components/blocking-guard.js";
import * as deleteGuard from "../components/delete-guard.js";
import * as foreground from "../components/foreground.js";
import * as gateGuard from "../components/gate-guard.js";
import * as hashGuard from "../components/hash-guard.js";
import { addBoundedSet, appendHintToRes, createGuardState } from "../components/guard-state.js";
import * as irreversibleGuard from "../components/irreversible-guard.js";
import * as outputGuard from "../components/output-guard.js";
import * as periodGuard from "../components/period-guard.js";
import { collectPostExecHints, noteInnerReadRepeat, noteSearchEvasion, runPostExecute } from "../components/ptc-monitor.js";
import * as readCache from "../components/read-cache.js";
import * as repeatGuard from "../components/repeat-guard.js";
import * as repoGuard from "../components/repo-guard.js";
import * as residentProcessGuard from "../components/resident-process-guard.js";
import * as searchGuard from "../components/search-guard.js";
import { JOB_TOOLS, READ_TOOLS, WRITE_INVALIDATE_TOOLS, cmdText, extractWritePaths, toolName } from "../components/shared.js";
import * as teamGate from "../components/team-gate.js";
import * as textGuard from "../components/text-guard.js";
import * as waitAgentGuard from "../components/wait-agent-guard.js";

const { noteAskApproval, saveAskPartial } = askLifecycle;

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..");
const LOG = () => process.env.DSH_GUARDS_LOG || join(REPO_ROOT, "_logs", "dsh-guards.log");
const STOP_RETRY_WINDOW_MS = 90_000;

export const name = "dsh-guards";
/** 声明inject:['tools']与everything对齐:宿主热重载重构tools服务时自动随tools重挂,避免guards静默失活 */
export const inject = ["tools"];

export { saveAskPartial, noteAskApproval };

function sharedGateModes() { return gateSection("dsh-guards"); }

function emit(hit) {
  try {
    const p = LOG();
    mkdirSync(dirname(p), { recursive: true });
    const extras = [];
    if (hit?.rootCallId) extras.push("root=" + String(hit.rootCallId));
    if (hit?.shortCircuit) extras.push("shortCircuit=1");
    const fh = sanitizeFixHint(hit?.fixHint);
    if (typeof fh === "string") extras.push("fixHint=" + fh);
    const tail = extras.length ? (" | " + extras.join(" ")) : "";
    appendFileSync(p, bjTimestamp() + " [" + hit.source + "] " + hit.detail + tail + "\n");
  } catch { /* 可吞:留痕失败不许反过来挡住拦截 */ }
}

/** 2026-12-17(Gemini 4 Neon): warnHints 去重并限制单次最多 2 条、每条 <=120 字 */
function compactWarnHints(hints, maxCount = 2, maxLen = 120) {
  const seen = new Set();
  const out = [];
  for (const raw of hints || []) {
    const s = String(raw || "").trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s.length > maxLen ? (s.slice(0, maxLen - 1) + "…") : s);
    if (out.length >= maxCount) break;
  }
  return out;
}

function toolResultFailed(res) {
  if (!res || typeof res !== "object") return false;
  if (res.isError === true || res.ok === false) return true;
  return Boolean(res.value && typeof res.value === "object" && (res.value.ok === false || res.value.isError === true));
}

export function normalizeExec(exec) {
  const raw = exec && typeof exec === "object" ? exec : {};
  const args = raw.arguments && typeof raw.arguments === "object" ? raw.arguments : {};
  const rootCallId = resolveRootCallId(raw) || "";
  const hasParent = raw?.parent !== undefined && raw?.parent !== null;
  return {
    ...raw,
    ...(rootCallId && !raw.rootCallId ? { rootCallId } : {}),
    arguments: args,
    _normalized: true,
    _tool: toolName(raw),
    _cmd: cmdText(args),
    _sessionId: resolveSessionId(raw),
    _rootCallId: rootCallId,
    _turnId: String(raw?._turnId || raw?.turnId || raw?.agent?.turnId || (hasParent ? rootCallId : "") || ""),
    _ts: typeof raw?._ts === "number" && Number.isFinite(raw._ts) ? raw._ts : Date.now(),
  };
}

/** 挂载顺序即拦截顺序 */
export function mountTeamGate(chain, config = {}) { return teamGate.mount(chain, config); }
export function mountResidentProcessGuard(chain, config = {}) { return residentProcessGuard.mount(chain, config); }
export function mountForeground(chain, config = {}) { return foreground.mount(chain, config); }
export function mountRepoGuard(chain, config = {}) { return repoGuard.mount(chain, config); }
export function mountIrreversibleGuard(chain, config = {}) { return irreversibleGuard.mount(chain, config); }
export function mountBlockingGuard(chain, config = {}) { return blockingGuard.mount(chain, config); }
export function mountRepeatGuard(chain, config = {}) { return repeatGuard.mount(chain, config); }
export function mountApprovalGate(chain, config = {}) { return approvalGate.mount(chain, config); }
export function mountDeleteGuard(chain, config = {}) { return deleteGuard.mount(chain, config); }
export function mountWaitAgentGuard(chain, config = {}) { return waitAgentGuard.mount(chain, config); }
export function mountSearchGuard(chain, config = {}) { return searchGuard.mount(chain, config); }
export function mountGateGuard(chain, config = {}) { return gateGuard.mount(chain, config); }
export function mountHashGuard(chain, config = {}) { return hashGuard.mount(chain, config); }
export function mountPeriodGuard(chain, config = {}) { return periodGuard.mount(chain, config); }

/** 组装拦截链(纯函数，供探针直接量顺序与启用态) */
export function buildChain(config = {}) {
  const chain = [];
  mountTeamGate(chain, config.teamGate || {});
  mountResidentProcessGuard(chain, config.residentProcessGuard || {});
  mountForeground(chain, config.foreground || {});
  mountIrreversibleGuard(chain, config.irreversibleGuard || {});
  mountBlockingGuard(chain, config.blockingGuard || {});
  mountRepoGuard(chain, config.repoGuard || {});
  mountDeleteGuard(chain, config.deleteGuard || {});
  mountApprovalGate(chain, config.approvalGate || {});
  mountWaitAgentGuard(chain, config.waitAgentGuard || {});
  mountSearchGuard(chain, config.searchGuard || {});
  mountGateGuard(chain, config.gateGuard || {});
  mountHashGuard(chain, config.hashGuard || {});
  mountPeriodGuard(chain, config.periodGuard || {});
  mountRepeatGuard(chain, config.repeatGuard || {});
  return chain;
}

function normalizeJobArgs(exec, normExec) {
  if (!JOB_TOOLS.has(normExec._tool)) return;
  const rawArgs = exec?.arguments;
  if (!rawArgs || typeof rawArgs !== "object" || rawArgs.wait !== undefined || rawArgs.wait_ms !== undefined || rawArgs.timeout_ms !== undefined) return;
  const isOps = normExec._tool === "ops_job_output";
  const patch = isOps ? { wait_ms: 0 } : { wait: false };
  const patched = { ...rawArgs, ...patch };
  normExec.arguments = patched;
  // 2026-12-14: 宿主冻结的是arguments对象时,原来只改normExec导致next()仍按默认阻塞执行;改为浅拷贝后回写exec.arguments(再退而就地写原对象)
  try { if (exec && typeof exec === "object") exec.arguments = patched; } catch { /* 可吞:exec整体只读时退回下一行就地写 */ }
  try { if (!exec || exec.arguments !== patched) Object.assign(rawArgs, patch); } catch { /* 可吞:两层都只读则只能尽力而为 */ }
}

export function apply(ctx, config = {}) {
  if (config.enabled === false) return { enabled: false, reason: "disabled" };
  if (typeof ctx?.on !== "function") return { enabled: false, reason: "no-on" };

  const profileModes = config.modes && typeof config.modes === "object" ? config.modes : {};
  const liveModesOf = () => ({ ...sharedGateModes(), ...profileModes });
  const modes = liveModesOf();
  const textCfg = config.textGuard && typeof config.textGuard === "object" ? config.textGuard : {};
  const textMode = () => (liveModesOf()["text-guard"] || textCfg.mode || "block");
  const tg = textCfg.enabled === false
    ? { enabled: false, reason: "text-guard-off" }
    : textGuard.mount(ctx, { ...textCfg, getMode: textMode });
  // 2026-12-20: P2-0.1 单调硬闸锁死插件/护栏自身与规则文件, 只返回 deny/undefined, 不可被覆盖为 allow
  // 2026-12-20 修: 去掉行尾$改边界匹配, 放行只读工具, 补全参数提取, disposer 挂 ctx.effect
  const TAMPER_RE = /(?:^|[\\/\s"'=])(?:\.dsh|cordis\.patch\.yml|gate-modes\.json|dsh-plugins|01-DSH插件)(?:[\\/\s"';|&]|$)/i;
  const READONLY_TOOLS = new Set(["read", "dsh_find", "read_file", "view_file", "search_content"]);
  const SHELL_NAMES = new Set(["pwsh", "bash", "shell", "run_command", "pwsh_local", "ops_bash", "cmd", "exec", "terminal_send"]);
  const tamperGuard = (ctx?.tools && typeof ctx.tools.guard === "function")
    ? ctx.tools.guard((toolCall) => {
        try {
          const n = String(toolCall?.name || "");
          if (READONLY_TOOLS.has(n)) return undefined;
          const a = toolCall?.args || {};
          const text = SHELL_NAMES.has(n)
            ? String(a.command || a.CommandLine || a.cmd || a.script || a.text || "")
            : (n === "run_code" || n === "code")
              ? String(a.code || "")
              : [a.file_path, a.path, a.Path, a.filePath, a.target, a.dest, a.destination, a.AbsolutePath].filter(Boolean).join(" ");
          if (!text) return undefined;
          if (TAMPER_RE.test(text)) return { kind: "deny", reason: "[tamper-guard] 禁止改写插件/护栏自身与规则文件: " + text.slice(0, 160) };
        } catch { /* 可吞: 判定异常不拦正常调用 */ }
        return undefined;
      })
    : null;
  if (tamperGuard && typeof ctx.effect === "function") ctx.effect(() => tamperGuard);
  const outCfg = config.outputGuard && typeof config.outputGuard === "object" ? config.outputGuard : {};
  const isOutEnabled = (m = liveModesOf()) => outCfg.enabled !== false && process.env.OUTPUT_GUARD_OFF !== "1" && (m[outputGuard.NAME] || outCfg.mode || "block") !== "off";
  const rcCfg = config.readCache && typeof config.readCache === "object" ? config.readCache : {};
  const isRcEnabled = (m = liveModesOf()) => rcCfg.enabled !== false && process.env.READ_CACHE_OFF !== "1" && (m[readCache.NAME] || rcCfg.mode || "block") !== "off";
  const chain = buildChain(config).filter((c) => c.enabled);
  for (const c of chain) if (modes[c.name] === undefined) modes[c.name] = c.defaultMode || "block";
  if (!chain.length && outCfg.enabled === false && rcCfg.enabled === false) {
    return { enabled: Boolean(tg?.enabled), reason: "all-components-off", components: tg?.enabled ? [textGuard.NAME] : [] };
  }

  const state = createGuardState();
  const stopOutCleanup = (outCfg.enabled !== false && process.env.OUTPUT_GUARD_OFF !== "1") ? outputGuard.startCleanupTimer(outCfg) : null;

  const offExecute = ctx.on("tools/execute", async (exec, next) => {
    const liveModes = liveModesOf();
    const normExec = { ...normalizeExec(exec), _requireAskTicket: true };
    if (normExec._rootCallId && exec && typeof exec === "object" && !exec.rootCallId) {
      try { exec.rootCallId = normExec._rootCallId; } catch { /* 可吞:宿主冻结exec时不强写 */ }
    }
    noteInnerReadRepeat(exec, normExec, state);
    normalizeJobArgs(exec, normExec);

    const sid = normExec._sessionId;
    normExec._writtenScripts = state.sessionWrittenScripts.get(sid) || null;
    const warnHints = [];

    for (const c of chain) {
      const mode = liveModes[c.name] || c.defaultMode || "block";
      if (mode === "off") continue;
      const hit = c.check(normExec, mode);
      if (!hit) continue;
      const cleanHint = sanitizeFixHint(hit.fixHint);
      const hintLine = typeof cleanHint === "string" ? cleanHint : "";
      emit({ ...hit, ...(normExec._rootCallId ? { rootCallId: normExec._rootCallId } : {}), ...(hintLine ? { fixHint: hintLine } : {}) });
      if (mode === "warn" || hit.action === "warn") {
        if (!hit.logOnly && (hit.message || hit.detail)) {
          const baseWarn = String(hit.message || hit.detail);
          warnHints.push(hintLine && !baseWarn.includes(hintLine) ? (baseWarn + "\n[fixHint] " + hintLine) : baseWarn);
        }
        continue;
      }
      if (mode === "warn-once") {
        const key = c.name + "|" + sid;
        if (!state.warnedOnce.has(key)) {
          addBoundedSet(state.warnedOnce, key, 512);
          if (hit.message || hit.detail) {
            const baseWarn = String(hit.message || hit.detail);
            warnHints.push(hintLine && !baseWarn.includes(hintLine) ? (baseWarn + "\n[fixHint] " + hintLine) : baseWarn);
          }
          continue;
        }
        emit({ source: c.name + ":block", detail: hit.detail, ...(normExec._rootCallId ? { rootCallId: normExec._rootCallId } : {}), ...(hintLine ? { fixHint: hintLine } : {}) });
      }
      if (c.name === searchGuard.NAME) state.lastSearchBlock.set(sid, { ts: normExec._ts, steps: 0, blockedOnce: false, detail: hit.detail });
      const skey = sid + "|" + c.name;
      const prevS = state.guardBlockStreaks.get(skey);
      const inWindow = Boolean(prevS && (normExec._ts - prevS.ts) <= STOP_RETRY_WINDOW_MS);
      // 2026-12-14: 同一rootCallId(run_code内循环/批量edit)只计1次,避免单次调用把连续撞闸计数打爆误报STOP-RETRY
      const sameRoot = Boolean(inWindow && normExec._rootCallId && prevS.rootCallId === normExec._rootCallId);
      const streak = sameRoot ? prevS.count : (inWindow ? prevS.count + 1 : 1);
      state.guardBlockStreaks.set(skey, { ts: normExec._ts, count: streak, ...(normExec._rootCallId ? { rootCallId: normExec._rootCallId } : {}) });
      const baseMsg = streak >= 2
        ? ("[STOP-RETRY] 本会话已连续 " + streak + " 次撞到 " + c.name + ",禁止换写法继续重试,请立即改用合规工具或如实汇报阻塞\n" + hit.message)
        : hit.message;
      const msg = hintLine && !String(baseMsg).includes(hintLine) ? (baseMsg + "\n[fixHint] " + hintLine) : baseMsg;
      const blockErr = new Error(msg);
      if (hintLine) blockErr.fixHint = hintLine;
      throw blockErr;
    }

    if (normExec._tool !== "run_code") {
      for (const c of chain) state.guardBlockStreaks.delete(sid + "|" + c.name);
    }
    noteSearchEvasion(normExec, sid, state, emit);
    const teamTicketConsumed = normExec._teamGateConsumed === true;

    let res;
    try {
      res = await runWithRootCallId(normExec._rootCallId, () => next());
    } catch (err) {
      if (teamTicketConsumed) {
        gateGuard.markAskApproved?.(sid, "team");
        emit({ source: "team-gate:refund", detail: "DOWNSTREAM_ERROR_REFUND sid=" + sid });
      }
      repeatGuard.noteOutcome?.(normExec, { ok: false, error: err });
      const saved = saveAskPartial(normExec, null, err);
      if (saved) {
        emit({ source: "ask-partial", detail: "SAVED on-error file=" + saved.file + " answered=" + saved.answeredCount });
        const wrapped = new Error(String(err?.message || err) + "\n" + saved.hint);
        wrapped.cause = err;
        wrapped.askPartialPath = saved.file;
        throw wrapped;
      }
      throw err;
    }
    if (teamTicketConsumed && toolResultFailed(res)) {
      gateGuard.markAskApproved?.(sid, "team");
      emit({ source: "team-gate:refund", detail: "DOWNSTREAM_REJECT_REFUND sid=" + sid });
    }

    const isInnerCall = exec?.parent !== undefined && exec?.parent !== null;
    if (isInnerCall && isRcEnabled(liveModes) && READ_TOOLS.has(normExec._tool)) {
      const innerRc = readCache.maybeInnerShortCircuit(normExec, res, { sessionId: sid, config: rcCfg });
      if (innerRc?.shortCircuited) {
        res = innerRc.res;
        emit({
          source: readCache.NAME,
          detail: innerRc.detail || ("INNER_SHORT_CIRCUIT " + normExec._tool),
          ...(normExec._rootCallId ? { rootCallId: normExec._rootCallId } : {}),
          shortCircuit: true,
          ...(innerRc.fixHint ? { fixHint: innerRc.fixHint } : {}),
        });
      }
    }

    // 2026-12-17(Gemini 4 Neon): 先于 appendHintToRes 记录结果指纹,防止警告文案污染非信封返回值 digest
    repeatGuard.noteOutcome?.(normExec, res);

    warnHints.push(...collectPostExecHints(normExec, res, emit));
    const compactHints = compactWarnHints(warnHints);
    const isHostEnvelope = res && typeof res === "object" && !Array.isArray(res) && "isError" in res && "value" in res;
    if (!isHostEnvelope && compactHints.length) res = appendHintToRes(res, compactHints.join("\n"));

    const writtenPaths = extractWritePaths(normExec);
    if (writtenPaths.length) {
      const wset = state.sessionWrittenScripts.ensure(sid, () => new Set());
      for (const wp of writtenPaths) addBoundedSet(wset, wp, 128);
    }
    if (WRITE_INVALIDATE_TOOLS.has(normExec._tool)) readCache.invalidateWrite(sid, normExec);

    const savedPartial = saveAskPartial(normExec, res, null);
    noteAskApproval(normExec, res, sid, savedPartial, emit);

    if (isHostEnvelope) {
      const hints = [...compactHints, savedPartial?.hint].filter(Boolean);
      if (hints.length) state.setPendingHints(exec, hints);
      return res;
    }
    if (savedPartial) {
      emit({ source: "ask-partial", detail: "SAVED on-return file=" + savedPartial.file + " answered=" + savedPartial.answeredCount });
      if (res && typeof res === "object" && !Array.isArray(res)) res = { ...res, askPartialPath: savedPartial.file, askPartialHint: savedPartial.hint };
      else if (typeof res === "string") res = appendHintToRes(res, savedPartial.hint);
    }
    return res;
  });

  let offPostExecute = null;
  let postWarned = false;
  try {
    offPostExecute = ctx.on("tools/post-execute", async (exec, result, next) => {
      const downstream = typeof next === "function" ? await next() : { kind: "accept" };
      try {
        return runPostExecute(exec, result, downstream, { state, outCfg, rcCfg, getModes: liveModesOf, emit });
      } catch (e) {
        if (!postWarned) { postWarned = true; emit({ source: "output-guard:err", detail: "post-execute 处理失败(已降级透传):" + String((e && e.message) || e) }); }
        return downstream;
      }
    });
  } catch (e) { emit({ source: "output-guard:err", detail: "post-execute 钩子未挂:" + String((e && e.message) || e) }); }

  if (typeof ctx?.effect === "function") {
    ctx.effect(() => () => {
      if (typeof offExecute === "function") offExecute();
      if (typeof stopOutCleanup === "function") stopOutCleanup();
      if (typeof offPostExecute === "function") offPostExecute();
      state.clearAll();
      readCache.reset?.();
      repeatGuard.reset?.();
      gateGuard.resetCounters?.();
      askLifecycle.reset?.();
      periodGuard.reset?.();
    });
  }

  const activeComponents = chain.filter((c) => (modes[c.name] || "block") !== "off").map((c) => c.name);
  if (isOutEnabled(modes)) activeComponents.push(outputGuard.NAME);
  if (isRcEnabled(modes)) activeComponents.push(readCache.NAME);
  return { enabled: true, modes, components: activeComponents.concat(tg?.enabled ? [textGuard.NAME] : []) };
}
