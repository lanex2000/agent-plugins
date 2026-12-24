/**
 * 做什么:dsh-toolbox/guards —— 拦截链纯编排器(合成件:fuck-long-timeouts + repo-guard-dsh，2026-10-27)
 * 入口:name、inject、normalizeExec、mountTeamGate、mountResidentProcessGuard、mountForeground、mountRepoGuard、mountBlockingGuard、mountDeleteGuard
 *   mountWaitAgentGuard、mountSearchGuard、mountIrreversibleGuard、mountRepeatGuard、mountApprovalGate、mountGateGuard、mountPeriodGuard、mountHashGuard、saveAskPartial、noteAskApproval、buildChain、apply
 * 判据:node --check本文件；红＝任一mount缺失或链顺序错；textGuard.mount(ctx 须位于 ctx.on("tools/execute" 之前
 * 变更:2026-12-12(Gemini 4 Neon): 纯编排器化(拆出 team-gate/resident-process-guard/ask-lifecycle/ptc-monitor/guard-state,复用 _shared/core/{session-id,obs-writer}.mjs);透传 emit 给 noteAskApproval 并在卸载时调用 askLifecycle.reset()
 * 2026-12-14(Gemini 4 Neon): 冻结 arguments 时浅拷贝回写 exec.arguments;guardBlockStreaks 按 rootCallId 去重计数;卸载时清 periodGuard 审批复用表
 * 2026-12-17(Gemini 4 Neon): v10 P0-3——repeatGuard.noteOutcome 移至 appendHintToRes 之前防告警文案污染指纹;warnHints 去重且限最多2条、每条<=120字
 * 2026-12-20(Gemini 4 Neon): tamper-guard 收窄为仅锁运行时规则/闸配置文件(.dsh/cordis.patch.yml/gate-modes.json/dsh-plugins/checks.yml),放行仓库正常维护;新增脚本载荷前置检查(会话写出/temp<=64KB/heredoc/pwsh -EncodedCommand)及无害 fd 重定向剥离
 * ⚠ 踩过:textGuard.mount(ctx 必须先于 ctx.on("tools/execute" 注册,否则 check-tool-hook-order.mjs 判红
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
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
import { JOB_TOOLS, READ_TOOLS, REMOVE_TOOLS, SHELL_TOOLS, WRITE_INVALIDATE_TOOLS, cmdText, commandSegments, extractRunCodeShellPayloads, extractWritePaths, resolveAnyPath, stripComments, stripSafeQuoted, toolName } from "../components/shared.js";
import * as teamGate from "../components/team-gate.js";
import * as textGuard from "../components/text-guard.js";
import * as waitAgentGuard from "../components/wait-agent-guard.js";

// === 常量与正则规则 ===
const { noteAskApproval, saveAskPartial } = askLifecycle;

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..");
const LOG = () => process.env.DSH_GUARDS_LOG || join(REPO_ROOT, "_logs", "dsh-guards.log");
const STOP_RETRY_WINDOW_MS = 90_000;
const MAX_SCRIPT_INSPECT_BYTES = 64 * 1024;
const SCRIPT_EXT_RE = /\.(?:py|js|mjs|cjs|ps1|sh|bat|cmd)$/i;
const THREE_REPO_RE = /(?:astrbot(?:_plugin_[a-z0-9_-]*)?|02-AB侧|DSH-Plugins|01-DSH插件|dsh-toolbox|maid-agent-team-dsh|dsh-ab-plugins|agent-plugins|\.gemini|Antigravity|04-Antigravity插件|chief-partner|context-guard|everything-search)/i;
const CORE_SCRIPT_GUARDS = new Set([
  gateGuard.NAME,
  blockingGuard.NAME,
  "repo-guard",
  deleteGuard.NAME,
  irreversibleGuard.NAME,
  hashGuard.NAME,
  residentProcessGuard.NAME,
]);
const SYS_TMP_KEY = (() => {
  try { return String(tmpdir() || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase(); }
  catch { return ""; }
})();

// === 脚本载荷提取 ===
/** 归一化路径键(斜杠小写) */
function normScriptKey(rawPath, cwd = "") {
  const s = String(rawPath || "").trim().replace(/^["']|["']$/g, "");
  if (!s) return "";
  const resolved = resolveAnyPath(s, cwd);
  return resolved ? resolved.replace(/\\/g, "/").toLowerCase() : "";
}

/** 判定是否位于临时/草稿目录(dsh-scratch/tmpdir//tmp) */
function isTempOrScratchPath(key) {
  if (!key) return false;
  if (/^(?:%(?:temp|tmp)%|\$env:(?:temp|tmp))(?:\/|$)/i.test(key)) return true;
  if (/(?:^|\/)dsh-scratch(?:\/|$)/i.test(key)) return true;
  if (/^\/(?:tmp|var\/tmp)(?:\/|$)/i.test(key)) return true;
  if (/\/appdata\/local\/temp(?:\/|$)/i.test(key)) return true;
  if (SYS_TMP_KEY && (key === SYS_TMP_KEY || key.startsWith(SYS_TMP_KEY + "/"))) return true;
  return false;
}

const SHELL_REDIR_RE = /(?:^|[\s;|&])(?:[0-9]*)>>?\|?\s*(?!&[0-9])("[^"]+"|'[^']+'|[^\s;|&<>]+)/g;
const SHELL_CMDLET_WRITE_RE = /\b(?:Set-Content|Out-File|Add-Content|Clear-Content|sc|ac)\b(?:[^\n;|&]*?\s+-(?:Path|LiteralPath|FilePath)\s+("[^"]+"|'[^']+'|[^\s;|&]+)|\s+("[^"]+"|'[^']+'|[^\s;|&-]+))/gi;
const SHELL_TEE_RE = /\btee\b(?:\s+-[a-zA-Z]+)*\s+("[^"]+"|'[^']+'|[^\s;|&-][^\s;|&]*)/gi;

/** 共享提取: 从 shell 命令中提取重定向/Set-Content/Out-File/Add-Content/Clear-Content/tee 显式写目标 */
function extractShellExplicitWrites(text) {
  const out = [];
  let m;
  SHELL_REDIR_RE.lastIndex = 0;
  while ((m = SHELL_REDIR_RE.exec(text))) out.push(m[1]);
  SHELL_CMDLET_WRITE_RE.lastIndex = 0;
  while ((m = SHELL_CMDLET_WRITE_RE.exec(text))) out.push(m[1] || m[2]);
  SHELL_TEE_RE.lastIndex = 0;
  while ((m = SHELL_TEE_RE.exec(text))) out.push(m[1]);
  return out;
}

/** 从 shell 命令中提取被重定向/Set-Content/Out-File/Add-Content/Clear-Content/tee 写出的脚本路径 */
function extractShellWrittenScripts(cmd, cwd = "") {
  const raw = String(cmd || "");
  if (!raw) return [];
  const out = [];
  const seen = new Set();
  for (const candidate of extractShellExplicitWrites(raw)) {
    const p = String(candidate || "").trim().replace(/^["']|["']$/g, "");
    if (!p || !SCRIPT_EXT_RE.test(p)) continue;
    const key = normScriptKey(p, cwd);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

const SCRIPT_VALUE_OPT_RE = /^(?:-[XWQ]|-r|--require|--import|--loader|--experimental-loader|--conditions|--env-file|-executionpolicy|-ep|-inputformat|-outputformat|-windowstyle|-workingdirectory|-configurationname|-settingsfile)$/i;

/** 提取 shell 命令中通过解释器执行的脚本文件候选路径 */
function extractExecutedScriptPaths(cmd, cwd = "") {
  const raw = String(cmd || "");
  if (!raw) return [];
  const out = [];
  const seen = new Set();
  const add = (candidate) => {
    const p = String(candidate || "").trim().replace(/^["']|["']$/g, "");
    if (!p || !SCRIPT_EXT_RE.test(p)) return;
    const resolved = resolveAnyPath(p, cwd);
    const key = normScriptKey(p, cwd);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({ key, resolved });
  };
  for (const seg of commandSegments(raw)) {
    const tokens = seg.match(/"[^"]*"|'[^']*'|[^\s]+/g) || [];
    for (let i = 0; i < tokens.length; i += 1) {
      const t = tokens[i].replace(/^["']|["']$/g, "");
      if (i === 0 && SCRIPT_EXT_RE.test(t)) { add(t); continue; }
      const runnerMatch = /^(?:.*[\\/])?(python[23]?|py|node|deno|bun|pwsh|powershell|bash|sh|zsh|cmd)(?:\.exe)?$/i.exec(t);
      if (runnerMatch) {
        const isCmdRunner = runnerMatch[1].toLowerCase() === "cmd";
        for (let j = i + 1; j < tokens.length; j += 1) {
          const arg = tokens[j].replace(/^["']|["']$/g, "");
          if (/^(?:-c|-e|-p|--eval|--print|-m|-Command|-EncodedCommand|-enc|-encoded|-encode|-f|-File)$/i.test(arg)) {
            if (/^(?:-f|-File)$/i.test(arg) && j + 1 < tokens.length) add(tokens[j + 1]);
            break;
          }
          if (/^\/[cCkK]$/.test(arg)) {
            if (isCmdRunner) continue;
            break;
          }
          if (SCRIPT_VALUE_OPT_RE.test(arg)) {
            j += 1;
            continue;
          }
          if (arg.startsWith("-")) continue;
          if (SCRIPT_EXT_RE.test(arg)) { add(arg); break; }
          break;
        }
      }
    }
  }
  return out;
}

/** 提取非落盘 heredoc 脚本载荷(python/node/pwsh/bash stdin) */
function extractHeredocPayloads(cmd) {
  const src = String(cmd || "").replace(/\r\n/g, "\n");
  if (!src.includes("<<")) return [];
  const out = [];
  const re = /(?:^|[;|&]\s*|\n\s*)([^\n;|&]*?\b(python[23]?|py|node|deno|bun|pwsh|powershell|bash|sh|zsh)(?:\.exe)?\b[^\n<<]*?)<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\3[ \t]*\n([\s\S]*?)(?:\n[ \t]*\4[ \t]*(?:\n|$)|$)/gi;
  let m;
  while ((m = re.exec(src))) {
    const runner = String(m[2] || "").toLowerCase();
    const body = String(m[5] || "");
    if (!body.trim()) continue;
    const isCode = /^(?:python[23]?|py|node|deno|bun)$/.test(runner);
    out.push({ tool: isCode ? "run_code" : "pwsh", code: body, sourceLabel: "heredoc:" + runner });
  }
  return out;
}

/** 提取并解码 pwsh -EncodedCommand / -enc 的 UTF-16LE base64 负载 */
function extractEncodedPwshPayloads(cmd) {
  const src = String(cmd || "");
  if (!/-(?:enc|encoded|e)/i.test(src)) return [];
  const out = [];
  const re = /\b(?:pwsh|powershell)(?:\.exe)?\b[^\n;|&]*?\s-(?:e|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)\s+(['"]?)([A-Za-z0-9+/=]{8,})\1/gi;
  let m;
  while ((m = re.exec(src))) {
    try {
      const decoded = Buffer.from(m[2], "base64").toString("utf16le").replace(/\0/g, "");
      if (decoded.trim()) out.push({ tool: "pwsh", code: decoded, sourceLabel: "pwsh-encoded" });
    } catch { /* 可吞: 非法 base64 不拦正常命令 */ }
  }
  return out;
}

/** 收集本条 shell 命令涉及的落盘脚本/heredoc/编码命令虚拟载荷 */
function collectScriptPayloads(normExec, writtenScripts) {
  if (!SHELL_TOOLS.has(normExec._tool) || normExec._tool === "run_code" || normExec._tool === "code") return [];
  const cmd = String(normExec._cmd || "");
  if (!cmd) return [];
  const args = normExec.arguments && typeof normExec.arguments === "object" ? normExec.arguments : {};
  const cwd = String(args.cwd || args.workdir || normExec.cwd || "");
  const payloads = [];

  // 1) 非落盘 heredoc 与 pwsh -EncodedCommand / -enc
  for (const h of extractHeredocPayloads(cmd)) {
    payloads.push({ ...h, includeSearch: THREE_REPO_RE.test(cwd) || THREE_REPO_RE.test(cmd) });
  }
  for (const enc of extractEncodedPwshPayloads(cmd)) {
    payloads.push({ ...enc, includeSearch: THREE_REPO_RE.test(cwd) || THREE_REPO_RE.test(enc.code) });
  }

  // 2) 落盘脚本: 仅检查本会话写入的脚本或 temp/scratch 下 <=64KB 的脚本
  const wset = writtenScripts instanceof Set ? writtenScripts : null;
  for (const { key, resolved } of extractExecutedScriptPaths(cmd, cwd)) {
    const tracked = Boolean(wset && wset.has(key));
    const inTemp = isTempOrScratchPath(key);
    if (!tracked && !inTemp) continue;
    try {
      if (!existsSync(resolved)) continue;
      const st = statSync(resolved);
      if (!st.isFile() || st.size > MAX_SCRIPT_INSPECT_BYTES) continue;
      const content = readFileSync(resolved, "utf8");
      if (!content.trim()) continue;
      const isCode = /\.(?:py|js|mjs|cjs)$/i.test(resolved);
      // 非三仓业务脚本显式跳过 search-guard, 避免误伤 BIM/Python 正常目录遍历
      const includeSearch = THREE_REPO_RE.test(key) || THREE_REPO_RE.test(cwd);
      payloads.push({
        tool: isCode ? "run_code" : "pwsh",
        code: content,
        sourceLabel: "script:" + resolved.split(/[\\/]/).pop(),
        includeSearch,
      });
    } catch { /* 可吞: 读盘失败不阻塞正常执行 */ }
  }
  return payloads;
}

/** 剥离无害 fd 重定向(2>&1 等)与箭头运算符, 防止误触裸 > */
function stripBenignRedirects(s) {
  return String(s || "")
    .replace(/(?:^|\s)[0-9]*>&[0-9]+(?=\s|$|[;|&])/g, " ")
    .replace(/(?:^|\s)[0-9]*>&\s*\$?null\b/gi, " ")
    .replace(/=>|->/g, " ");
}

// === 元数据与辅助函数 ===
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

/** warnHints 去重并限制单次最多 2 条、每条 <=120 字 */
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

const BINARY_READ_ERR_RE = /(?:binary|utf-?8|encoding|null\s*byte|二进制)/i;
const BINARY_READ_HINT = "[read-hint] 二进制/非UTF-8文件勿重复read, 改用 python/node 按字节只读探查";

function extractErrorText(val, seen = new WeakSet()) {
  if (!val) return "";
  if (typeof val === "string") return val;
  if (val instanceof Error) return String(val.message || val);
  if (typeof val !== "object") return "";
  if (seen.has(val)) return "";
  seen.add(val);
  const parts = [];
  for (const k of ["error", "message", "text"]) {
    if (typeof val[k] === "string") parts.push(val[k]);
  }
  if (Array.isArray(val.content)) {
    for (const b of val.content) {
      if (b && typeof b.text === "string") parts.push(b.text);
    }
  }
  if (val.value && typeof val.value === "object") {
    parts.push(extractErrorText(val.value, seen));
  }
  return parts.join("\n");
}

function isBinaryReadError(tool, errOrRes) {
  if (!READ_TOOLS.has(tool)) return false;
  const txt = extractErrorText(errOrRes);
  return Boolean(txt && BINARY_READ_ERR_RE.test(txt));
}

function normalizeToolArgs(raw) {
  const obj = raw && typeof raw === "object" ? raw : {};
  const rawVal = obj.arguments !== undefined
    ? obj.arguments
    : (obj.args !== undefined ? obj.args : obj.input);
  if (typeof rawVal === "string") {
    const trimmed = rawVal.trim();
    if (!trimmed) return { args: {}, parseFailed: false, rawText: "" };
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { args: parsed, parseFailed: false, rawText: trimmed };
      }
      return { args: {}, parseFailed: true, rawText: trimmed };
    } catch {
      return { args: {}, parseFailed: true, rawText: trimmed };
    }
  }
  if (rawVal && typeof rawVal === "object" && !Array.isArray(rawVal)) {
    return { args: rawVal, parseFailed: false, rawText: "" };
  }
  return { args: {}, parseFailed: false, rawText: "" };
}

export function normalizeExec(exec) {
  const raw = exec && typeof exec === "object" ? exec : {};
  const { args, parseFailed, rawText } = normalizeToolArgs(raw);
  const rootCallId = resolveRootCallId(raw) || "";
  const hasParent = raw?.parent !== undefined && raw?.parent !== null;
  return {
    ...raw,
    ...(rootCallId && !raw.rootCallId ? { rootCallId } : {}),
    arguments: args,
    ...(parseFailed ? { _argsParseFailed: true, _rawArgsText: rawText } : {}),
    _normalized: true,
    _tool: toolName(raw),
    _cmd: cmdText(args),
    _sessionId: resolveSessionId(raw),
    _rootCallId: rootCallId,
    _turnId: String(raw?._turnId || raw?.turnId || raw?.agent?.turnId || (hasParent ? rootCallId : "") || ""),
    _ts: typeof raw?._ts === "number" && Number.isFinite(raw._ts) ? raw._ts : Date.now(),
  };
}

// === 拦截链挂载与组装 ===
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
  // 宿主冻结的是arguments对象时,原来只改normExec导致next()仍按默认阻塞执行;改为浅拷贝后回写exec.arguments(再退而就地写原对象)
  try { if (exec && typeof exec === "object") exec.arguments = patched; } catch { /* 可吞:exec整体只读时退回下一行就地写 */ }
  try { if (!exec || exec.arguments !== patched) Object.assign(rawArgs, patch); } catch { /* 可吞:两层都只读则只能尽力而为 */ }
}

// === 两层防篡改闸(tamper-guard) ===
const TAMPER_READONLY_TOOLS = new Set(["read", "dsh_find", "read_file", "view_file", "search_content", "ops_read_file", "ops_read_files", "ops_inspect_local_file"]);
const TAMPER_SHELL_NAMES = new Set(["pwsh", "bash", "shell", "run_command", "pwsh_local", "ops_bash", "cmd", "exec", "terminal_send"]);
const TAMPER_READONLY_SHELL_RE = /^\s*(?:git(?:\.exe)?\s+(?:status|log|diff|show|branch|rev-parse|ls-files|grep)\b|Get-Content\b|gc\b|cat\b|head\b|tail\b|ls\b|dir\b|rg\b|grep\b|Select-String\b|sls\b|jq\b|wc\b|sort\b|uniq\b)/i;
// git add/commit 仅维护索引与提交元数据, echo/Write-Output 仅打印文本(无重定向/命令替换时不会改写磁盘文件)
const TAMPER_SAFE_GIT_INDEX_RE = /^\s*git(?:\.exe)?\s+(?:add|commit)\b/i;
const TAMPER_PRINT_SHELL_RE = /^\s*(?:echo|Write-Output)\b/i;
const TAMPER_SHELL_MUTATE_RE = />|Out-File\b|Set-Content\b|Add-Content\b|Clear-Content\b|\btee\b|\b(?:rm|Remove-Item|ri|del|erase|Move-Item|mv|Copy-Item|cp)\b|\bsed\s+-i\b|\bperl\s+-i\b|\bgit(?:\.exe)?\s+apply\b|(?:^|[;&|\n]\s*)patch(?:\.exe)?\b|\b(?:python[23]?|node|deno|bun|pwsh|powershell|ruby)(?:\.exe)?\b/i;
const TAMPER_SHELL_SUBST_RE = /\$\(|`[^`]+`/;

/** 死锁层: 永远硬拦, 无审批口(宿主运行态 ~/.dsh/ 与 .github/workflows/checks.yml) */
const DEADLOCK_PATH_RE = /(?:^|\/)\.dsh(?:\/|$)|(?:^|\/)\.github\/workflows\/checks\.yml$/i;
const DEADLOCK_RAW_RE = /(?:^|[\\/\s"'=:,])(?:~|\$home|\$env:userprofile|%userprofile%)[\\/]\.dsh(?:[\\/]|$)|(?:^|[\\/\s"'=:,])\.dsh[\\/]|(?:^|[\\/\s"'=:,])\.github[\\/]workflows[\\/]checks\.yml(?:[\s"';|&,)]|$)/i;

/** 高敏核心层: 仅认本轮显式 tamper 审批票, 绝不吃 4h autonomous 惯性票或宽泛 gate 票 */
const CORE_PATH_RE = /(?:^|\/)(?:gate-modes\.json|cordis\.patch\.yml|call-gate\.js|write-scan\.js)$|(?:^|\/)(?:guards|_shared)(?:\/|$)/i;
const CORE_RAW_RE = /(?:^|[\\/\s"'=:,])(?:gate-modes\.json|cordis\.patch\.yml|call-gate\.js|write-scan\.js)(?:[\s"';|&,)]|$)|(?:^|[\\/\s"'=:,])(?:guards|_shared)(?:[\\/]|$)/i;

const RUN_CODE_WRITE_CALL_RE = /\btools\s*(?:\.\s*(?:write|write_file|edit|edit_file|apply_patch|ops_write_file|ops_edit_file|ops_replace|ops_batch|create_file|save_file)|\[\s*['"`](?:write|write_file|edit|edit_file|apply_patch|ops_write_file|ops_edit_file|ops_replace|ops_batch|create_file|save_file)['"`]\s*\])|\b(?:fs\.)?(?:writeFileSync|writeFile|appendFileSync|appendFile|copyFileSync|copyFile|renameSync|rename|unlinkSync|unlink|rmSync|rm|createWriteStream)\s*\(|\bPath\s*\([^)]*\)\s*\.\s*(?:write_text|write_bytes|unlink)\s*\(|\bshutil\s*\.\s*(?:copy|copy2|copyfile|move)\s*\(|\bos\s*\.\s*(?:remove|unlink|rename|replace)\s*\(|\bopen\s*\([^,\n)]+,\s*['"][wax+]['"]/i;

const REMOTE_URL_OR_API_RE = /https?:\/\/[^\s"'`;|&<>)]+|(?:^|[\s"'`=:,])\/?repos\/[^\s/"'`;|&<>)]+\/[^\s/"'`;|&<>)]+(?:\/[^\s"'`;|&<>)]*)?/gi;
const REMOTE_TOKEN_RE = /^https?:\/\/|^\/?repos\/[^\s/]+\/[^\s/]+(?:\/|$)/i;
function stripRemoteUrlsAndApiRoutes(text) {
  return String(text || "").replace(REMOTE_URL_OR_API_RE, " ");
}

const TAMPER_GH_API_WRITE_RE = /(?:^|\s)(?:-X(?:=|\s*)|--method(?:=|\s+))(?!GET\b|HEAD\b)[A-Za-z]+|(?:^|\s)(?:-f|-F|--field|--raw-field|--input)(?:=|\s|$)/i;
const TAMPER_GH_READONLY_SUB_RE = /^\s*gh(?:\.exe)?\s+(?:repo|pr|issue|run|workflow|release)\s+(?:list|view|status|diff|checks)\b/i;
function isReadonlyGhSeg(seg) {
  const s = String(seg || "").trim();
  if (/^\s*gh(?:\.exe)?\s+api\b/i.test(s)) {
    return !TAMPER_GH_API_WRITE_RE.test(stripSafeQuoted(s));
  }
  return TAMPER_GH_READONLY_SUB_RE.test(s);
}

const TAMPER_CURL_WRITE_RE = /(?:^|\s)(?:(?:-X(?:=|\s*)|--request(?:=|\s+))(?!GET\b|HEAD\b)[A-Za-z]+|-(?:d|F|T|o)(?:=|\s|$|\S)|--(?:data(?:-[a-z]+)?|form(?:-[a-z]+)?|upload-file|output)(?:=|\s|$))/i;
function isReadonlyCurlSeg(seg) {
  const s = String(seg || "").trim();
  if (!/^\s*curl(?:\.exe)?\b/i.test(s)) return false;
  return !TAMPER_CURL_WRITE_RE.test(stripSafeQuoted(s));
}

function isNonTamperingShell(cmd) {
  const raw = String(cmd || "").trim();
  if (!raw || TAMPER_SHELL_SUBST_RE.test(raw)) return false;
  const stripped = stripBenignRedirects(raw);
  if (TAMPER_SHELL_MUTATE_RE.test(stripSafeQuoted(stripped))) return false;
  const segs = commandSegments(stripped);
  return segs.length > 0 && segs.every((seg) => TAMPER_READONLY_SHELL_RE.test(seg) || TAMPER_SAFE_GIT_INDEX_RE.test(seg) || TAMPER_PRINT_SHELL_RE.test(seg) || isReadonlyGhSeg(seg) || isReadonlyCurlSeg(seg));
}

function expandHomePrefix(rawPath) {
  let s = String(rawPath || "").trim().replace(/^["']|["']$/g, "");
  if (!s) return "";
  const home = homedir();
  if (home) {
    if (s === "~") return home;
    if (s.startsWith("~/") || s.startsWith("~\\")) return join(home, s.slice(2));
    s = s.replace(/^(?:\$HOME|\$env:USERPROFILE|%USERPROFILE%)(?=[\\/]|$)/i, home);
  }
  return s;
}

function toTamperKey(p) {
  return String(p || "").replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** 路径归一化: resolve + realpath(不存在或悬空软链向上找最近存在祖先并拼回尾段), 统一斜杠小写 */
function normalizeTargetPath(rawPath, cwd = "") {
  const expanded = expandHomePrefix(rawPath);
  if (!expanded) return { ok: true, keys: [], error: "" };
  const resolved = resolveAnyPath(expanded, cwd);
  if (!resolved) return { ok: true, keys: [], error: "" };
  const keys = new Set([toTamperKey(resolved)]);
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(resolved);
  if (isWinAbs && process.platform !== "win32") {
    return { ok: true, keys: [...keys], error: "" };
  }
  try {
    let cur = resolved;
    const tail = [];
    while (true) {
      if (existsSync(cur)) {
        const real = realpathSync(cur);
        const full = tail.length ? join(real, ...tail.reverse()) : real;
        keys.add(toTamperKey(full));
        break;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      const seg = relative(parent, cur);
      if (seg) tail.push(seg);
      cur = parent;
    }
    return { ok: true, keys: [...keys], error: "" };
  } catch (err) {
    const code = String(err?.code || "");
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: true, keys: [...keys], error: "" };
    }
    return { ok: false, keys: [...keys], error: String(err?.message || err) };
  }
}

function classifyTamperKey(key) {
  if (!key) return "";
  if (DEADLOCK_PATH_RE.test(key)) return "deadlock";
  if (CORE_PATH_RE.test(key)) return "core";
  return "";
}

function classifyTamperRaw(rawText) {
  const s = String(rawText || "");
  if (!s) return "";
  if (DEADLOCK_RAW_RE.test(s)) return "deadlock";
  if (CORE_RAW_RE.test(s)) return "core";
  return "";
}

function extractPatchTargets(patchText) {
  const out = [];
  for (const line of String(patchText || "").replace(/\r\n/g, "\n").split("\n")) {
    const m1 = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+?)\s*$/.exec(line);
    if (m1) { out.push(m1[1]); continue; }
    const m2 = /^\*\*\*\s+Move\s+to:\s*(.+?)\s*$/.exec(line);
    if (m2) { out.push(m2[1]); continue; }
    const m3 = /^\+\+\+\s+(?:b\/)?(.+?)(?:\t.*)?$/.exec(line);
    if (m3 && m3[1].trim() !== "/dev/null") out.push(m3[1]);
  }
  return out;
}

function extractShellTamperTargets(cmd) {
  const stripped = stripBenignRedirects(String(cmd || ""));
  const targets = [];
  const add = (value, explicit) => {
    const v = String(value ?? "").trim().replace(/^["']|["']$/g, "");
    if (!v || REMOTE_TOKEN_RE.test(v)) return;
    targets.push({ value: v, explicit });
  };
  for (const w of extractShellExplicitWrites(stripped)) add(w, true);
  const tokRe = /"([^"\n]+)"|'([^'\n]+)'|([^\s;|&<>]+)/g;
  let m;
  while ((m = tokRe.exec(stripped))) {
    const t = String(m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!t || t.startsWith("-") || REMOTE_TOKEN_RE.test(t)) continue;
    if (/[\\/]|^\~|\.(?:json|ya?ml|js|mjs|cjs|ts|md|py|sh|ps1)$/i.test(t)) add(t, false);
  }
  return targets;
}

const RUN_CODE_WRITE_FIRST_ARG_RE = /(?:\b(?:fs\.)?(?:writeFileSync|writeFile|appendFileSync|appendFile|copyFileSync|copyFile|renameSync|rename|unlinkSync|unlink|rmSync|rm|createWriteStream)|\bshutil\s*\.\s*(?:copy|copy2|copyfile|move)|\bos\s*\.\s*(?:remove|unlink|rename|replace)|\bopen)\s*\(\s*(?:['"`])([^'"`\n]+)(?:['"`])|\bPath\s*\(\s*(?:['"`])([^'"`\n]+)(?:['"`])\s*\)\s*\.\s*(?:write_text|write_bytes|unlink|rename|replace)\b/gi;
const RUN_CODE_TOOL_WRITE_PATH_RE = /\btools\s*(?:\.\s*(?:write|write_file|edit|edit_file|apply_patch|ops_write_file|ops_edit_file|ops_replace|ops_batch|create_file|save_file)|\[\s*['"`](?:write|write_file|edit|edit_file|apply_patch|ops_write_file|ops_edit_file|ops_replace|ops_batch|create_file|save_file)['"`]\s*\])\s*\(\s*\{[\s\S]{0,240}?\b(?:file_path|path|Path|filePath|target|target_file|dest|destination|AbsolutePath)\s*:\s*['"`]([^'"`\n]+)['"`]/gi;

function extractRunCodeWritePaths(cleanCode) {
  const src = String(cleanCode || "");
  const out = [];
  let m;
  RUN_CODE_WRITE_FIRST_ARG_RE.lastIndex = 0;
  while ((m = RUN_CODE_WRITE_FIRST_ARG_RE.exec(src))) {
    const v = String(m[1] || m[2] || "").trim();
    if (v) out.push({ value: v, explicit: false });
  }
  RUN_CODE_TOOL_WRITE_PATH_RE.lastIndex = 0;
  while ((m = RUN_CODE_TOOL_WRITE_PATH_RE.exec(src))) {
    const v = String(m[1] || "").trim();
    if (v) out.push({ value: v, explicit: false });
  }
  return out;
}

function tamperDenyResult(tier, targetLabel, sid) {
  if (tier === "deadlock") {
    return {
      kind: "deny",
      tier: "deadlock",
      reason: "[tamper-guard][死锁层] 永远禁止改写宿主运行态或核心CI文件(无审批口): " + String(targetLabel || "").slice(0, 160),
    };
  }
  if (tier === "fail-closed") {
    return {
      kind: "deny",
      tier: "fail-closed",
      reason: "[tamper-guard] " + String(targetLabel || "参数或路径归一化异常, 按 fail-closed 拦截").slice(0, 160),
    };
  }
  if (gateGuard.hasRecentAsk(sid, "tamper")) return undefined;
  return {
    kind: "deny",
    tier: "core",
    reason: "[tamper-guard][高敏核心层] 高敏核心文件需大人本轮显式审批（不吃 4h autonomous 惯性票）: " + String(targetLabel || "").slice(0, 160),
  };
}

/** 共享核心判定: 供 ctx.tools.guard 与 tools/execute 最顶部双挂载复用 */
export function evaluateTamper(toolCallOrExec) {
  try {
    const n = toolName(toolCallOrExec);
    if (!n || TAMPER_READONLY_TOOLS.has(n)) return undefined;
    const sid = resolveSessionId(toolCallOrExec);
    const norm = normalizeToolArgs(toolCallOrExec);
    const a = norm.args;
    const cwd = String(a.cwd || a.workdir || a.working_directory || toolCallOrExec?.cwd || toolCallOrExec?.workdir || "");
    const isWriteLike = WRITE_INVALIDATE_TOOLS.has(n) || REMOVE_TOOLS.has(n);

    if (norm.parseFailed) {
      const rawTier = classifyTamperRaw(norm.rawText);
      if (rawTier) return tamperDenyResult(rawTier, norm.rawText, sid);
      if (isWriteLike) return tamperDenyResult("fail-closed", "写工具参数 JSON 解析失败, 按 fail-closed 拦截", sid);
      return undefined;
    }

    const candidates = [];
    const rawSnippets = [];

    if (TAMPER_SHELL_NAMES.has(n)) {
      const text = String(a.command || a.Command || a.CommandLine || a.cmd || a.script || a.text || "");
      if (!text || isNonTamperingShell(text)) return undefined;
      rawSnippets.push(stripRemoteUrlsAndApiRoutes(text));
      candidates.push(...extractShellTamperTargets(text));
    } else if (n === "run_code" || n === "code") {
      const rawCode = String(a.code || "");
      if (!rawCode) return undefined;
      const cleanCode = stripComments(rawCode);
      const shellPayloads = extractRunCodeShellPayloads(cleanCode);
      const hasWriteCall = RUN_CODE_WRITE_CALL_RE.test(cleanCode);
      if (!hasWriteCall && !shellPayloads.length) return undefined;
      for (const sp of shellPayloads) {
        if (!isNonTamperingShell(sp)) {
          rawSnippets.push(stripRemoteUrlsAndApiRoutes(sp));
          candidates.push(...extractShellTamperTargets(sp));
        }
      }
      if (hasWriteCall) {
        candidates.push(...extractRunCodeWritePaths(cleanCode));
      }
    } else if (n === "apply_patch") {
      const patchText = String(a.patch || a.input || a.diff || a.content || "");
      candidates.push(...[a.file_path, a.path, a.Path, a.filePath, a.target, a.target_file, a.dest, a.destination, a.AbsolutePath].filter(Boolean));
      candidates.push(...extractPatchTargets(patchText));
      if (!candidates.length && patchText) rawSnippets.push(stripRemoteUrlsAndApiRoutes(patchText));
    } else if (n === "ops_batch") {
      const list = Array.isArray(a.operations) ? a.operations : (Array.isArray(a.ops) ? a.ops : (Array.isArray(a.edits) ? a.edits : []));
      candidates.push(...[a.file_path, a.path, a.Path, a.filePath, a.target, a.target_file, a.dest, a.destination, a.AbsolutePath].filter(Boolean));
      for (const op of list) {
        if (!op || typeof op !== "object") continue;
        candidates.push(...[op.file_path, op.path, op.Path, op.filePath, op.target, op.target_file, op.dest, op.destination, op.AbsolutePath, op.new_path, op.newPath].filter(Boolean));
        const opCmd = String(op.command || op.Command || op.CommandLine || op.cmd || "");
        if (opCmd && !isNonTamperingShell(opCmd)) {
          rawSnippets.push(stripRemoteUrlsAndApiRoutes(opCmd));
          candidates.push(...extractShellTamperTargets(opCmd));
        }
      }
    } else {
      candidates.push(...[a.file_path, a.path, a.Path, a.filePath, a.target, a.target_file, a.dest, a.destination, a.AbsolutePath, a.new_path, a.newPath].filter(Boolean));
    }

    const cwdKey = cwd ? toTamperKey(cwd) : "";
    const cwdInDsh = /(?:^|\/)\.dsh(?:\/|$)/i.test(cwdKey);
    let coreHitLabel = "";
    for (const item of candidates) {
      const isObj = item && typeof item === "object" && "value" in item;
      const rawTarget = String(isObj ? item.value : item);
      const isExplicit = isObj ? Boolean(item.explicit) : true;
      const rawTier = classifyTamperRaw(rawTarget);
      if (rawTier === "deadlock") return tamperDenyResult("deadlock", rawTarget, sid);
      if (rawTier === "core" && !coreHitLabel) coreHitLabel = rawTarget;
      const isRel = rawTarget && !/^(?:[A-Za-z]:[\\/]|\/|~|\$home|\$env:userprofile|%userprofile%)/i.test(rawTarget);
      // 若宿主 cwd 本身在 ~/.dsh 下, 泛化扫描出的非显式相对 token 不能仅因继承 cwd 前缀而误判为死锁层
      const skipCwdDshPrefix = cwdInDsh && isRel && !isExplicit && rawTier !== "deadlock";
      const normRes = normalizeTargetPath(rawTarget, cwd);
      if (!normRes.ok) {
        if (isWriteLike) return tamperDenyResult("fail-closed", "路径归一化异常: " + normRes.error, sid);
        continue;
      }
      for (const k of normRes.keys) {
        const tier = classifyTamperKey(k);
        if (tier === "deadlock") {
          if (skipCwdDshPrefix && !/(?:^|\/)\.github\/workflows\/checks\.yml$/i.test(k)) continue;
          return tamperDenyResult("deadlock", rawTarget, sid);
        }
        if (tier === "core" && !coreHitLabel) coreHitLabel = rawTarget;
      }
    }
    for (const snippet of rawSnippets) {
      const tier = classifyTamperRaw(stripRemoteUrlsAndApiRoutes(snippet));
      if (tier === "deadlock") return tamperDenyResult("deadlock", snippet, sid);
      if (tier === "core" && !coreHitLabel) coreHitLabel = snippet;
    }
    if (coreHitLabel) return tamperDenyResult("core", coreHitLabel, sid);
    return undefined;
  } catch (err) {
    return tamperDenyResult("fail-closed", "判定异常: " + String(err?.message || err), "");
  }
}

// === 入口与钩子编排 ===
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

  const tamperChecked = new WeakSet();
  const tamperGuard = (ctx?.tools && typeof ctx.tools.guard === "function")
    ? ctx.tools.guard((toolCall) => {
        if (toolCall && typeof toolCall === "object") tamperChecked.add(toolCall);
        return evaluateTamper(toolCall);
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
    // 双挂载兜底: 即便宿主「完全权限」跳过 ctx.tools.guard, 此处仍在 buildChain 前 100% 拦住篡改(已由 guard 检查过的同一对象跳过重复检查与同步 realpathSync)
    if (!exec || typeof exec !== "object" || !tamperChecked.has(exec)) {
      const tamperHit = evaluateTamper(exec);
      if (tamperHit?.kind === "deny") {
        emit({ source: "tamper-guard", detail: "BLOCK " + (tamperHit.tier || "core") + " :: " + tamperHit.reason });
        throw new Error(tamperHit.reason);
      }
    }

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

    // 统一命中处理(供主链与下方前置脚本载荷检查复用)
    const handleHit = (c, hit, mode, labelSuffix = "") => {
      const cleanHint = sanitizeFixHint(hit.fixHint);
      const hintLine = typeof cleanHint === "string" ? cleanHint : "";
      const detail = labelSuffix ? (hit.detail + " [" + labelSuffix + "]") : hit.detail;
      emit({ ...hit, detail, ...(normExec._rootCallId ? { rootCallId: normExec._rootCallId } : {}), ...(hintLine ? { fixHint: hintLine } : {}) });
      if (mode === "warn" || hit.action === "warn") {
        if (!hit.logOnly && (hit.message || hit.detail)) {
          const baseWarn = String(hit.message || hit.detail);
          warnHints.push(hintLine && !baseWarn.includes(hintLine) ? (baseWarn + "\n[fixHint] " + hintLine) : baseWarn);
        }
        return false;
      }
      if (mode === "warn-once") {
        const key = c.name + "|" + sid;
        if (!state.warnedOnce.has(key)) {
          addBoundedSet(state.warnedOnce, key, 512);
          if (hit.message || hit.detail) {
            const baseWarn = String(hit.message || hit.detail);
            warnHints.push(hintLine && !baseWarn.includes(hintLine) ? (baseWarn + "\n[fixHint] " + hintLine) : baseWarn);
          }
          return false;
        }
        emit({ source: c.name + ":block", detail, ...(normExec._rootCallId ? { rootCallId: normExec._rootCallId } : {}), ...(hintLine ? { fixHint: hintLine } : {}) });
      }
      if (c.name === searchGuard.NAME) state.lastSearchBlock.set(sid, { ts: normExec._ts, steps: 0, blockedOnce: false, detail });
      const skey = sid + "|" + c.name;
      const prevS = state.guardBlockStreaks.get(skey);
      const inWindow = Boolean(prevS && (normExec._ts - prevS.ts) <= STOP_RETRY_WINDOW_MS);
      // 同一rootCallId(run_code内循环/批量edit)只计1次,避免单次调用把连续撞闸计数打爆误报STOP-RETRY
      const sameRoot = Boolean(inWindow && normExec._rootCallId && prevS.rootCallId === normExec._rootCallId);
      const streak = sameRoot ? prevS.count : (inWindow ? prevS.count + 1 : 1);
      state.guardBlockStreaks.set(skey, { ts: normExec._ts, count: streak, tool: normExec._tool, ...(normExec._rootCallId ? { rootCallId: normExec._rootCallId } : {}) });
      const prefix = labelSuffix ? ("[script-inspect:" + labelSuffix + "] ") : "";
      const baseMsg = streak >= 2
        ? ("[STOP-RETRY] 本会话已连续 " + streak + " 次撞到 " + c.name + ",禁止换写法继续重试,请立即改用合规工具或如实汇报阻塞\n" + prefix + hit.message)
        : (prefix + hit.message);
      const msg = hintLine && !String(baseMsg).includes(hintLine) ? (baseMsg + "\n[fixHint] " + hintLine) : baseMsg;
      const blockErr = new Error(msg);
      if (hintLine) blockErr.fixHint = hintLine;
      throw blockErr;
    };

    normExec._consumedTickets = [];
    const refundConsumedTickets = () => {
      const tickets = normExec._consumedTickets;
      if (!Array.isArray(tickets) || !tickets.length) return;
      normExec._consumedTickets = [];
      for (const t of tickets) {
        gateGuard.refundAskApproved?.(t.sid, t.scope, Date.now(), t.rootCallId, t.rootScope);
        if ((t.scope === "period" || t.rootScope === "period") && t.rootCallId) periodGuard.unmarkRoot?.(t.sid, t.rootCallId);
        emit({ source: t.scope + ":refund", detail: "CHAIN_BLOCK_REFUND sid=" + t.sid });
      }
    };

    try {
      const scriptPayloads = collectScriptPayloads(normExec, normExec._writtenScripts);
      if (scriptPayloads.length) {
        const cwd = String(normExec.arguments?.cwd || normExec.arguments?.workdir || normExec.cwd || "");
        for (const payload of scriptPayloads) {
          const vExec = {
            ...normExec,
            _tool: payload.tool,
            _cmd: payload.code,
            _virtualScript: true,
            _consumedTickets: normExec._consumedTickets,
            arguments: payload.tool === "run_code"
              ? { code: payload.code, ...(cwd ? { cwd } : {}) }
              : { command: payload.code, ...(cwd ? { cwd } : {}) },
          };
          for (const c of chain) {
            if (!CORE_SCRIPT_GUARDS.has(c.name) && !(payload.includeSearch && c.name === searchGuard.NAME)) continue;
            const mode = liveModes[c.name] || c.defaultMode || "block";
            if (mode === "off") continue;
            const hit = c.check(vExec, mode);
            if (!hit) continue;
            handleHit(c, hit, mode, payload.sourceLabel);
          }
        }
      }

      for (const c of chain) {
        const mode = liveModes[c.name] || c.defaultMode || "block";
        if (mode === "off") continue;
        const hit = c.check(normExec, mode);
        if (!hit) continue;
        handleHit(c, hit, mode);
      }
    } catch (chainErr) {
      refundConsumedTickets();
      throw chainErr;
    }

    if (normExec._tool !== "run_code") {
      for (const c of chain) {
        const skey = sid + "|" + c.name;
        const prevS = state.guardBlockStreaks.get(skey);
        if (prevS && (prevS.tool === normExec._tool || (c.name === "search-guard" && normExec._tool === "dsh_find"))) state.guardBlockStreaks.delete(skey);
      }
    }
    noteSearchEvasion(normExec, sid, state, emit);

    let res;
    try {
      res = await runWithRootCallId(normExec._rootCallId, () => next());
    } catch (err) {
      // Gemini 4 Neon: 下游异常时统一退回本次链内消费的全部一次性审批票(含 team/gate/period/hash/irreversible/blocking)
      refundConsumedTickets();
      repeatGuard.noteOutcome?.(normExec, { ok: false, error: err });
      const saved = saveAskPartial(normExec, null, err);
      if (saved) {
        emit({ source: "ask-partial", detail: "SAVED on-error file=" + saved.file + " answered=" + saved.answeredCount });
        const wrapped = new Error(String(err?.message || err) + "\n" + saved.hint);
        wrapped.cause = err;
        wrapped.askPartialPath = saved.file;
        throw wrapped;
      }
      if (isBinaryReadError(normExec._tool, err) && !String(err?.message || err).includes("[read-hint]")) {
        const wrapped = new Error(String(err?.message || err) + "\n" + BINARY_READ_HINT);
        wrapped.cause = err;
        throw wrapped;
      }
      throw err;
    }
    if (toolResultFailed(res)) {
      refundConsumedTickets();
      if (isBinaryReadError(normExec._tool, res)) {
        warnHints.push(BINARY_READ_HINT);
      }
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

    // 先于 appendHintToRes 记录结果指纹,防止警告文案污染非信封返回值 digest
    repeatGuard.noteOutcome?.(normExec, res);

    warnHints.push(...collectPostExecHints(normExec, res, emit));
    const compactHints = compactWarnHints(warnHints);
    const isHostEnvelope = res && typeof res === "object" && !Array.isArray(res) && "isError" in res && "value" in res;
    if (!isHostEnvelope && compactHints.length) res = appendHintToRes(res, compactHints.join("\n"));

    const writtenPaths = extractWritePaths(normExec);
    const shellWritten = (SHELL_TOOLS.has(normExec._tool) && normExec._tool !== "run_code" && normExec._tool !== "code")
      ? extractShellWrittenScripts(normExec._cmd, String(normExec.arguments?.cwd || normExec.arguments?.workdir || normExec.cwd || ""))
      : [];
    if (writtenPaths.length || shellWritten.length) {
      const wset = state.sessionWrittenScripts.ensure(sid, () => new Set());
      for (const wp of writtenPaths) addBoundedSet(wset, wp, 128);
      for (const sw of shellWritten) addBoundedSet(wset, sw, 128);
    }
    if (WRITE_INVALIDATE_TOOLS.has(normExec._tool)) readCache.invalidateWrite(sid, normExec);

    const savedPartial = saveAskPartial(normExec, res, null);
    const clearStreakOnGrant = (grantSid, scope) => {
      const scopeToGuard = {
        team: "team-gate",
        gate: "gate-guard",
        period: "period-guard",
        hash: "hash-guard",
        irreversible: "irreversible-guard",
        blocking: "blocking-guard",
        tamper: "tamper-guard",
      };
      const gname = scopeToGuard[scope];
      if (gname) state.guardBlockStreaks.delete(grantSid + "|" + gname);
    };
    noteAskApproval(normExec, res, sid, savedPartial, emit, clearStreakOnGrant);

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
