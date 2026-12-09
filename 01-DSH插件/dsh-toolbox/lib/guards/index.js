/**
 * 做什么:dsh-toolbox/guards —— 拦截链(合成件:fuck-long-timeouts + repo-guard-dsh，2026-10-27)
 * 入口:name、inject、normalizeExec、mountForeground、mountRepoGuard、mountDeleteGuard
 *   mountWaitAgentGuard、mountSearchGuard、mountIrreversibleGuard、mountRepeatGuard、mountApprovalGate、mountGateGuard、mountPeriodGuard、saveAskPartial、buildChain、apply
 * 判据:node --check本文件；红＝任一mount缺失或链顺序错
 * 变更:2026-10-28 样式梳理(task-28):补五段头与「可吞:」注释；行为未改
 * 2026-11-28(Gemini 4 Neon): 入口恢复config.enabled===false逃生口,并将repeat-guard移至链尾避免吞掉下游拦截重试(判据:guards.cases.mjs)
 * 2026-12-02(Gemini 4 Neon): vNext第2剪——彻底退役commit-lint与poll-guard及DEFAULT_OFF分支,恢复简洁mode查表
 * 2026-12-02(Gemini 4 Neon): vNext第4剪——在tools/execute返回处挂载output-guard写时落盘截断并接入ctx.effect清理
 * 2026-12-02: 挂approval-gate(审批闸)在delete-guard之后;warn阶段只记账,不改既有闸判定
 * 2026-12-03(Gemini 4 Neon): 透传_turnId/_ts、登记本会话写入脚本sessionWrittenScripts、接入repeatGuard.noteOutcome并加lastSearchBlock绕闸观察窗
 * 2026-12-03(Gemini 4 Neon): 挂载gate-guard与period-guard双硬闸,并给ask_user_question加超时/部分答案落盘dsh-scratch/ask-partial留存兜底(判据:gate-guard.cases.mjs/period-guard.cases.mjs)
 * 2026-12-08(Gemini 4 Neon): 松开team-gate(confirm=true记warn放行且放行standby切换)、修复ask_user_question通用确认签发gate票、温和化read-truncated提示
 * ⚠ 踩过:(暂无)
 */
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DSH_SCRATCH } from "../../../_shared/core/dsh-paths.mjs";
import { bjTimestamp } from "../obs/obs-writer.js";
import { JOB_TOOLS, cmdText, resolveAnyPath, toolName, trimMap } from "../components/shared.js";
import { gateSection } from "../../../_shared/gate-modes.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..");

/** 全机闸门唯一开关(2026-11-02 大人令:各种闸合到一起):读取器在 _shared/gate-modes.mjs */
function sharedGateModes() {
  // 2026-12-06(Neon P1-2): 与 call-gate 共用同一份读取器, 每次工具调用只 stat 一次
  return gateSection("dsh-guards");
}

import * as foreground from "../components/foreground.js";
import * as repoGuard from "../components/repo-guard.js";
import * as searchGuard from "../components/search-guard.js";
import * as irreversibleGuard from "../components/irreversible-guard.js";
import * as blockingGuard from "../components/blocking-guard.js";
import * as repeatGuard from "../components/repeat-guard.js";
import * as deleteGuard from "../components/delete-guard.js";
import * as waitAgentGuard from "../components/wait-agent-guard.js";
import * as textGuard from "../components/text-guard.js";
import * as outputGuard from "../components/output-guard.js";
import * as approvalGate from "../components/approval-gate.js";
import * as gateGuard from "../components/gate-guard.js";
import * as periodGuard from "../components/period-guard.js";
import * as readCache from "../components/read-cache.js";

export const name = "dsh-guards";
/** 不声明inject:拿不到tools服务时静默不挂，绝不拖垮启动。 */
export const inject = [];

const LOG = () => process.env.DSH_GUARDS_LOG || join(REPO_ROOT, "_logs", "dsh-guards.log");
const WRITE_TOOLS = new Set(["write", "write_file", "ops_write_file", "edit", "edit_file", "ops_edit_file", "ops_replace", "create_file", "save_file"]);
const ASK_PARTIAL_DIR = () => process.env.DSH_ASK_PARTIAL_DIR || join(DSH_SCRATCH, "ask-partial");
/**
 * 2026-12-06: 判定 maid_ask 的 answers 是否明确同意
 * 踩过: 初版用 /^Y$/ 只认裸字符串, 真机常传 JSON 串 {"q1":"Y"} 或对象
 *   ⇒ String(对象) 变 [object Object], 回「同意」也发不出重门禁通行票
 */
function parseAskApproval(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { obj = { _raw: raw }; }
  }
  const vals = obj && typeof obj === 'object' ? Object.values(obj) : [obj];
  // 2026-12-06 三修(Hydrogen/Neon V4 边界): 多题面板里一题同意一题拒绝时 some 会误发票;
  //   verdict 为空串时 `??` 不跳空导致漏判(改用 ||). 口径改成: 任一题明确拒绝即不放行, 其余只要有同意才放行
  let approved = false;
  for (const v of vals) {
    const s = typeof v === 'string' ? v : (v?.verdict || (Array.isArray(v?.choice) ? v.choice[0] : ''));
    const t = String(s || '').trim();
    if (/^(?:n|no|deny|reject|d|defer|later|拒绝|不同意|取消|否|稍后|延后)$/i.test(t)) return false;
    // 对称兼容 "N/拒绝" "D/稍后" 这类完整标签(ask.js 的默认选项文案)
    if (/^(?:n|no|deny|reject|d|defer)\s*[\/／,，]\s*(?:拒绝|不同意|取消|否|稍后|延后)$/i.test(t)) return false;
    if (/^(?:拒绝|不同意|取消|否|稍后|延后)\s*[\/／,，]\s*(?:n|no|deny|reject|d|defer)$/i.test(t)) return false;
    if (/^(?:y|yes|approve|同意|批准|确认)$/i.test(t)) { approved = true; continue; }
    // 兼容 "Y/同意" "同意/Y" 这类完整选项标签
    if (/^(?:y|yes|approve)\s*[\/／,，]\s*(?:同意|批准|确认)$/i.test(t)) { approved = true; continue; }
    if (/^(?:同意|批准|确认)\s*[\/／,，]\s*(?:y|yes|approve)$/i.test(t)) { approved = true; }
  }
  return approved;
}

// 2026-12-06(Neon P0): execute 侧拼给模型的提示会被宿主用原始 value 覆盖,
// 2026-12-07(Gemini 4 Neon): 优先按 callId 存进带上限 Map(无 callId 退回 WeakMap), 防止宿主 execute 与 post-execute 传不同对象引用导致提示丢失
const pendingHintsById = new Map();
const pendingHintsByObj = new WeakMap();
function setPendingHints(exec, hints) {
  const cid = String(exec?.callId || "");
  if (cid) {
    pendingHintsById.set(cid, hints);
    trimMap(pendingHintsById, 256);
  } else if (exec && typeof exec === "object") {
    pendingHintsByObj.set(exec, hints);
  }
}
function takePendingHints(exec) {
  const cid = String(exec?.callId || "");
  if (cid && pendingHintsById.has(cid)) {
    const h = pendingHintsById.get(cid) || [];
    pendingHintsById.delete(cid);
    return h;
  }
  if (exec && typeof exec === "object" && pendingHintsByObj.has(exec)) {
    const h = pendingHintsByObj.get(exec) || [];
    pendingHintsByObj.delete(exec);
    return h;
  }
  return [];
}
// 2026-12-06(Neon V5): PTC 内层子调用的提示按 rootCallId 攒着, 到顶层出口再交付(内层不进模型上下文)
const rootHintStash = new Map();
// 2026-12-06(Neon V6 第3层): 单壳连发软提醒——按顶层 run_code 统计内层子调用数, 连续三轮都只有 ≤1 个就轻敲一次
// 2026-12-06(Neon V8 复盘): 同一轮 run_code 内对同一文件重复读, 记一行 warn(不拦)
const READ_TARGET_TOOLS = new Set(["ops_inspect_local_file", "ops_read_files", "read", "ops_read_file"]);
const readRepeat = new Map();
function collectReadPaths(args) {
  const out = [];
  if (args && typeof args.path === "string" && args.path) out.push(args.path);
  if (args && Array.isArray(args.files)) for (const f of args.files) if (f && typeof f.path === "string" && f.path) out.push(f.path);
  // 2026-12-06(Neon V9): 单次调用里同一文件传多个行段只算 1 次, 否则会误报重复读
  return [...new Set(out)];
}
const rootSubCalls = new Map();
const rootInteractive = new Map();
// 2026-12-06(Neon V7): 连发计数按会话隔离, 免得开多窗/子代理串数
const shellStreaks = new Map();
// 2026-12-09(Gemini 4 Neon): 同闸二连熔断计数、每会话 ptc-hint 上限(<=8)与 12 轮跨轮 PTC 已读表
const guardBlockStreaks = new Map();
const ptcHintCounts = new Map();
const ptcHintedPaths = new Map();
const ptcRecentReads = new Map();
const rootPtcReadRepeats = new Map();
const MAX_PTC_HINTS_PER_SESSION = 8;
const PTC_READ_HOT_TURNS = 12;
const STOP_RETRY_WINDOW_MS = 90_000;
const SINGLE_SHOT_EXEMPT = new Set(["maid_ask", "ask_user_question", "exit_plan_mode", "session_send", "session_read"]);
const PTC_READ_TRACK_TOOLS = new Set(["ops_read_files", "ops_inspect_local_file", "read", "read_file", "ops_read_file"]);

const SEARCH_LEGIT_TOOLS = new Set(["dsh_find", "read", "read_file", "ops_read_file", "ops_read_files", "ops_inspect_local_file", "view_file", "read_image"]);
const EVASION_WINDOW_MS = 90_000;

/** 唯一写日志出口:失败不拦活(拦截本身不依赖留痕) */
function emit(hit) {
  try {
    const p = LOG();
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, bjTimestamp() + " [" + hit.source + "] " + hit.detail + "\n");
  } catch {
    /* 可吞:留痕失败不许反过来挡住拦截(系统边界:文件系统不可写时唯一能做的是继续) */
  }
}

/** 2026-12-01(Gemini 4 Neon): 入口统一字段归一化,避免各组件重复解析toolName/cmdText/sessionId,同时不破坏原始exec与组件独立单测 */
// 2026-12-07(Gemini 4 Neon): 统一 execute 与 post-execute 的 sessionId 口径
function sessionIdOf(exec) {
  return String(exec?.agent?.session?.id || exec?.sessionId || "global");
}

export function normalizeExec(exec) {
  const raw = exec && typeof exec === "object" ? exec : {};
  const args = raw.arguments && typeof raw.arguments === "object" ? raw.arguments : {};
  return {
    ...raw,
    arguments: args,
    _normalized: true,
    _tool: toolName(raw),
    _cmd: cmdText(args),
    _sessionId: sessionIdOf(raw),
    // 2026-12-03(Gemini 4 Neon):透传轮次ID与时间戳供repeat-guard B轨与观察窗使用
    _turnId: String(raw?._turnId || raw?.rootCallId || raw?.turnId || raw?.agent?.turnId || ""),
    _ts: typeof raw?._ts === "number" && Number.isFinite(raw._ts) ? raw._ts : Date.now(),
  };
}

function writtenTargetOf(normExec) {
  if (!WRITE_TOOLS.has(normExec._tool)) return "";
  const a = normExec.arguments || {};
  const raw = a.file_path ?? a.filePath ?? a.path ?? a.target_file ?? "";
  return raw ? resolveAnyPath(String(raw)).replace(/\\/g, "/").toLowerCase() : "";
}

/** 挂载顺序即拦截顺序:前台禁令在前，仓库守卫在后(与合成前的期望顺序一致)。 */
export function mountForeground(chain, config = {}) {
  return foreground.mount(chain, config);
}

export function mountRepoGuard(chain, config = {}) {
  return repoGuard.mount(chain, config);
}

/** 组装拦截链(纯函数，供探针直接量顺序与启用态) */
export function buildChain(config = {}) {
  const chain = [];
  mountForeground(chain, config.foreground || {});
  mountIrreversibleGuard(chain, config.irreversibleGuard || {});
  mountBlockingGuard(chain, config.blockingGuard || {});
  mountRepoGuard(chain, config.repoGuard || {});
  mountDeleteGuard(chain, config.deleteGuard || {});
  mountApprovalGate(chain, config.approvalGate || {});
  mountWaitAgentGuard(chain, config.waitAgentGuard || {});
  mountSearchGuard(chain, config.searchGuard || {});
  mountGateGuard(chain, config.gateGuard || {});
  mountPeriodGuard(chain, config.periodGuard || {});
  mountRepeatGuard(chain, config.repeatGuard || {});
  return chain;
}

/** 不可逆闸:删库/清表/格式化一律拦，要显式IRREVERSIBLE_OK(2026-11-25大人令) */
export function mountIrreversibleGuard(chain, config = {}) {
  return irreversibleGuard.mount(chain, config);
}

/** 长等待闸:一次调用里睡过一分钟或循环等待一律拦(2026-11-25大人令) */
export function mountBlockingGuard(chain, config = {}) {
  return blockingGuard.mount(chain, config);
}

/** 重复闸:同一调用连续第5次就拦;跨轮碎步压缩与空轮询硬闸 */
export function mountRepeatGuard(chain, config = {}) {
  return repeatGuard.mount(chain, config);
}

/** 审批闸:递归强删与库文件删除分类记账,warn只记不拦(2026-12-02 大人令:先跑三天warn) */
export function mountApprovalGate(chain, config = {}) {
  return approvalGate.mount(chain, config);
}

/** 删除闸:直删命令一律拦，要求走回收站(2026-11-01 大人令) */
export function mountDeleteGuard(chain, config = {}) {
  return deleteGuard.mount(chain, config);
}

/** 等待闸:禁wait_agent与阻塞job_output */
export function mountWaitAgentGuard(chain, config = {}) {
  return waitAgentGuard.mount(chain, config);
}

/** 搜索工具闸:4层防绕过,引导改走dsh_find/read */
export function mountSearchGuard(chain, config = {}) {
  return searchGuard.mount(chain, config);
}

/** 重门禁硬闸:拦重门禁命令,双线分流子格<=999硬拦、主格需先确认带GATE_RUN_OK=1(2026-12-03 Gemini 4 Neon) */
export function mountGateGuard(chain, config = {}) {
  return gateGuard.mount(chain, config);
}

/** 句号硬闸:拦.md/.txt正文净新增全角句号(2026-12-03 Gemini 4 Neon) */
export function mountPeriodGuard(chain, config = {}) {
  return periodGuard.mount(chain, config);
}

/** 2026-12-03(Gemini 4 Neon):宿主ask_user_question超时或仅返回部分答案时落盘留存到dsh-scratch/ask-partial并引导改用maid_ask只重问未答项 */
export function saveAskPartial(normExec, res = null, err = null) {
  if (normExec?._tool !== "ask_user_question") return null;
  const args = normExec?.arguments && typeof normExec.arguments === "object" ? normExec.arguments : {};
  const questions = Array.isArray(args.questions) ? args.questions : [];
  const rawAns = res?.answers ?? res?.partialAnswers ?? res?.data?.answers ?? err?.answers ?? err?.partialAnswers ?? err?.result?.answers ?? err?.data?.answers ?? null;
  const answers = rawAns && typeof rawAns === "object" && !Array.isArray(rawAns) ? rawAns : {};
  const answeredKeys = Object.keys(answers);
  const errMsg = err ? String(err?.message || err) : "";
  const resStatus = res && typeof res === "object" ? String(res.error || res.status || res.reason || "") : "";
  const timedOut = Boolean(err ? /timeout|timed\s*out|abort|cancel|partial|超时|取消/i.test(errMsg) : (res?.timedOut || res?.timeout || res?.partial || /timeout|timed\s*out|partial|超时/i.test(resStatus)));
  const isPartial = questions.length > 0 && answeredKeys.length > 0 && answeredKeys.length < questions.length;
  if (!timedOut && !isPartial && !(err && answeredKeys.length > 0)) return null;
  const unanswered = questions.filter((q, idx) => {
    const key = String(q?.id ?? q?.header ?? q?.question ?? ("q" + (idx + 1)));
    return !answeredKeys.includes(key) && !answeredKeys.includes(String(q?.question || ""));
  });
  try {
    const dir = ASK_PARTIAL_DIR();
    mkdirSync(dir, { recursive: true });
    const stamp = bjTimestamp().replace(/[^0-9]/g, "").slice(0, 14) || String(Date.now());
    const sidSafe = String(normExec._sessionId || "global").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 24);
    const file = join(dir, "ask-partial-" + stamp + "-" + sidSafe + "-" + Math.random().toString(36).slice(2, 6) + ".json");
    const payload = { ts: bjTimestamp(), sessionId: normExec._sessionId || "global", reason: err ? (errMsg || "error") : (resStatus || "partial"), answeredKeys, answers, unanswered, questions };
    writeFileSync(file, JSON.stringify(payload, null, 2) + "\n", "utf8");
    const hint = "[ask留存兜底]宿主ask_user_question超时或仅回传部分答案,已将可取回已答项(" + answeredKeys.length + "项)与题面落盘:" + file + ";多题或需大人慢慢看的确认请改用maid_ask(无120s超时、逐题落盘)只重问未答项";
    return { file, answeredCount: answeredKeys.length, unansweredCount: unanswered.length, hint };
  } catch {
    /* 可吞:留存兜底落盘失败不影响原流程 */
    return null;
  }
}

export function apply(ctx, config = {}) {
  if (config.enabled === false) {
    return { enabled: false, reason: "disabled" };
  }
  if (typeof ctx?.on !== "function") {
    return { enabled: false, reason: "no-on" };
  }
  // 2026-11-02 大人令:每道闸可按名字给mode —— block(默认)/warn(只记录)/
  // warn-once(本会话首次只记录、之后照拦)/off(等于关)
  // 配置优先级:profile显式config.modes > _shared/gate-modes.json > 默认block
  const shared = sharedGateModes();
  const profileModes = config.modes && typeof config.modes === "object" ? config.modes : {};
  const modes = { ...shared, ...profileModes };
  const textCfg = config.textGuard && typeof config.textGuard === "object" ? config.textGuard : {};
  const textMode = () => {
    const live = { ...sharedGateModes(), ...profileModes }["text-guard"];
    return live || textCfg.mode || "block";
  };
  const textOff = textCfg.enabled === false || textMode() === "off" || config.enabled === false;
  // 写后闸先挂:空链时也必须挂上，否则「全组件关」= 语法闸也消失(F1)
  const tg = textOff ? { enabled: false, reason: "text-guard-off" } : textGuard.mount(ctx, { ...textCfg, getMode: textMode });
  const outCfg = config.outputGuard && typeof config.outputGuard === "object" ? config.outputGuard : {};
  const outEnabled = outCfg.enabled !== false && process.env.OUTPUT_GUARD_OFF !== "1" && (modes[outputGuard.NAME] || outCfg.mode || "block") !== "off";
  const rcCfg = config.readCache && typeof config.readCache === "object" ? config.readCache : {};
  const rcEnabled = rcCfg.enabled !== false && process.env.READ_CACHE_OFF !== "1" && (modes[readCache.NAME] || rcCfg.mode || "block") !== "off";
  const chain = buildChain(config).filter((c) => c.enabled);
  // 配置表没写的闸按组件自带默认档回填,读数时能看出实际生效档位(不回填则仍是老样子:只在链上兜底)
  for (const c of chain) if (modes[c.name] === undefined) modes[c.name] = c.defaultMode || "block";
  if (!chain.length && !outEnabled && !rcEnabled) {
    return { enabled: Boolean(tg?.enabled), reason: "all-components-off", components: tg?.enabled ? [textGuard.NAME] : [] };
  }
  /** warn-once的已告警集合:键＝闸名＋会话id */
  const warnedOnce = new Set();
  /** 2026-12-03(Gemini 4 Neon):本会话写入脚本路径集合(按sessionId隔离),供search-guard识别临时脚本绕闸 */
  const sessionWrittenScripts = new Map();
  /** 2026-12-03(Gemini 4 Neon):search-guard拦截后1-2步绕闸观察窗(按sessionId隔离) */
  const lastSearchBlock = new Map();

  function getWrittenSet(sid) {
    let s = sessionWrittenScripts.get(sid);
    if (!s) {
      s = new Set();
      sessionWrittenScripts.set(sid, s);
      trimMap(sessionWrittenScripts, 256);
    }
    return s;
  }

  const stopOutCleanup = outEnabled ? outputGuard.startCleanupTimer(outCfg) : null;
  const offExecute = ctx.on("tools/execute", async (exec, next) => {
    // 2026-11-29:每调用活取一次模式，改gate-modes.json不必重载(缓存按mtime失效)
    const liveModes = { ...sharedGateModes(), ...profileModes };
    // 2026-12-01(Gemini 4 Neon): 入口统一字段归一化后传给各组件
    const normExec = { ...normalizeExec(exec), _requireAskTicket: true };
    // 2026-12-08(Gemini 4 Neon): 开团门禁——切 duo/team 且未有近期 team 同意票时: 已带 confirm=true 记 warn 放行(避免二次弹窗), 未带 confirm=true 仍拦截; 仅切 standby 不受阻拦
    if (normExec._tool === 'maid_mode') {
      const wantMode = String(normExec.arguments?.mode || '').toLowerCase();
      if ((wantMode === 'duo' || wantMode === 'team') && !gateGuard.hasRecentAsk(normExec._sessionId, 'team')) {
        if (normExec.arguments?.confirm === true) {
          emit({ source: "team-gate", detail: "WARN_TEAM_CONFIRM_NO_ASK mode=" + wantMode });
        } else {
          emit({ source: "team-gate", detail: "BLOCK_TEAM_NO_ASK mode=" + wantMode });
          throw new Error("[工序闸·拦] 开团要先问过大人:请用 ask_user_question 提一个问题(id 以 maid_team 开头),选项含 yes,或获大人点名后带 confirm=true 再切 " + wantMode);
        }
      }
    }
    // 2026-12-08(大人令·硬): 禁止从工具层启动外部进程——宿主关掉连带杀子进程,DSH 重启即失联
    if (process.env.RESIDENT_PROC_OK !== "1") {
      const cmd0 = String(normExec._cmd || "");
      const launchPatterns = [
        [/\bStart-Process\b/i, "Start-Process"],
        [/\bcmd(?:\.exe)?\s+\/{1,2}[ck]\s+start\b/i, "cmd start"],
        [/\bnohup\b|\bsetsid\b|\bStart-Job\b/i, "nohup/setsid/Start-Job"],
      ];
      const hit = launchPatterns.find((pair) => pair[0].test(cmd0));
      if (hit && !/\bGet-Process\b|\btasklist\b/i.test(cmd0)) {
        emit({ source: "resident-process", detail: "BLOCK_RESIDENT " + String(hit[1]) + " cmd=" + cmd0.replace(/\s+/g, " ").slice(0, 120) });
        throw new Error("[工序闸·拦] 这种方式起的进程会挂成宿主子进程(" + String(hit[1]) + ")，宿主关闭即被连带杀掉、DSH 重启即蒸发。改用 explorer 脱壳或登录计划任务注册；确需放行置 RESIDENT_PROC_OK=1");
      }
    }
    // 2026-12-06(Neon V8 复盘): 顶层 run_code 的内层读操作按 rootCallId 归组计次
    if (exec && exec.parent && READ_TARGET_TOOLS.has(normExec._tool)) {
      const rk0 = String(exec.rootCallId || exec.callId || "");
      if (rk0) {
        const paths0 = collectReadPaths(exec.arguments);
        if (paths0.length) {
          let m0 = readRepeat.get(rk0);
          if (!m0) {
            m0 = new Map();
            readRepeat.set(rk0, m0);
            if (readRepeat.size > 64) readRepeat.delete(readRepeat.keys().next().value);
          }
          for (const p0 of paths0) m0.set(p0, (m0.get(p0) || 0) + 1);
        }
      }
    }
    if (JOB_TOOLS.has(normExec._tool)) {
      const rawArgs = exec?.arguments;
      if (rawArgs && typeof rawArgs === "object" && rawArgs.wait === undefined && rawArgs.wait_ms === undefined && rawArgs.timeout_ms === undefined) {
        const isOps = normExec._tool === "ops_job_output";
        try {
          if (isOps) rawArgs.wait_ms = 0;
          else rawArgs.wait = false;
        } catch { /* 可吞:宿主冻结arguments时只补normExec */ }
        if (normExec.arguments && typeof normExec.arguments === "object") {
          try {
            if (isOps) normExec.arguments.wait_ms = 0;
            else normExec.arguments.wait = false;
          } catch {}
        }
      }
    }
    const sid = normExec._sessionId || "global";
    normExec._writtenScripts = sessionWrittenScripts.get(sid) || null;
    // 2026-12-04: warn 档不再只进日志,收集后挂到本次结果尾部,让模型当场看见
    const warnHints = [];

    for (const c of chain) {
      // 组件可自带defaultMode(未在配置表出现时的默认档),配置表仍优先
      const mode = liveModes[c.name] || c.defaultMode || "block";
      if (mode === "off") continue;
      // 第二参给模式,供组件记账真实档位;既有组件不接也无副作用
      const hit = c.check(normExec, mode);
      if (hit) {
        emit(hit);
        if (mode === "warn" || hit.action === "warn") {
          if (hit.message || hit.detail) warnHints.push(String(hit.message || hit.detail));
          continue;
        }
        if (mode === "warn-once") {
          const key = c.name + "|" + sid;
          if (!warnedOnce.has(key)) {
            warnedOnce.add(key);
            if (hit.message || hit.detail) warnHints.push(String(hit.message || hit.detail));
            continue;
          }
          emit({ source: c.name + ":block", detail: hit.detail });
        }
        if (c.name === searchGuard.NAME) {
          lastSearchBlock.set(sid, { ts: normExec._ts, steps: 0, blockedOnce: false, detail: hit.detail });
          trimMap(lastSearchBlock, 256);
        }
        const skey = sid + "|" + c.name;
        const prevS = guardBlockStreaks.get(skey);
        const streak = (prevS && (normExec._ts - prevS.ts) <= STOP_RETRY_WINDOW_MS) ? (prevS.count + 1) : 1;
        guardBlockStreaks.set(skey, { ts: normExec._ts, count: streak });
        if (guardBlockStreaks.size > 256) guardBlockStreaks.delete(guardBlockStreaks.keys().next().value);
        const finalMsg = streak >= 2
          ? ("[STOP-RETRY] 本会话已连续 " + streak + " 次撞到 " + c.name + ",禁止换写法继续重试,请立即改用合规工具或如实汇报阻塞\n" + hit.message)
          : hit.message;
        throw new Error(finalMsg);
      }
    }

    // 2026-12-03(Gemini 4 Neon):search-guard拦截后1-2步内换其他EXEC_TOOLS绕闸观察窗(记warn/SEARCH_GUARD_EVASION_SUSPECT并block-once)
    const sb = lastSearchBlock.get(sid);
    if (sb) {
      if (SEARCH_LEGIT_TOOLS.has(normExec._tool) || (normExec._ts - sb.ts) > EVASION_WINDOW_MS) {
        lastSearchBlock.delete(sid);
      } else {
        sb.steps += 1;
        if (searchGuard.EXEC_TOOLS.has(normExec._tool) && sb.steps <= 2) {
          emit({
            source: "search-guard:evasion",
            detail: "WARN SEARCH_GUARD_EVASION_SUSPECT step=" + sb.steps + " tool=" + normExec._tool + " cmd=" + normExec._cmd.replace(/\s+/g, " ").slice(0, 80),
          });
          // 2026-12-03(Gemini 4 Neon):仅WARN留痕不硬拦,避免search-guard后正常git/node命令被误杀
        }
        if (sb.steps >= 2) lastSearchBlock.delete(sid);
      }
    }

    let res;
    try {
      res = await next();
    } catch (err) {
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

    // 2026-12-08(Gemini 4 Neon): 读被截断温和提醒——不阻断正常增量阅读,仅提醒勿对未读部分下结论
    try {
      const flat = typeof res === "string" ? res : JSON.stringify(res ?? "");
      const truncated = /complete=false/i.test(flat) || /"truncated":true/i.test(flat) || /TruncatedBy:\s*(?!none)/i.test(flat);
      if (truncated) {
        emit({ source: "read-truncated", detail: "READ_TRUNCATED tool=" + normExec._tool });
        warnHints.push("[read-truncated] 当前读取已截断(仅返回部分行),请勿对未读内容下结论");
      }
    } catch { /* 可吞:提示失败不影响返回 */ }

    // 2026-12-08: 删/移已跟踪文件只记账不拦——越权当场可见,真事故仍由 irreversible-guard 硬拦
    try {
      const removeTools = new Set(["remove", "ops_remove", "delete_file", "ops_delete_file"]);
      const rmText = String(normExec._cmd || "");
      const looksRemove = removeTools.has(normExec._tool) || /SendToRecycleBin|Remove-Item|DeleteFile|\brm\s+-[rf]|\bgit\s+rm\b/.test(rmText);
      if (looksRemove) {
        const argPath = normExec.arguments?.path ?? normExec.arguments?.file_path ?? (Array.isArray(normExec.arguments?.paths) ? normExec.arguments.paths[0] : null);
        const target = String(argPath ?? rmText).slice(0, 120);
        emit({ source: "file-removal", detail: "FILE_REMOVAL tool=" + normExec._tool + " target=" + target });
        warnHints.push("[file-removal] 本步在删或移文件：" + target + "；若属正式件，越权即停、先复原再报");
      }
    } catch { /* 可吞:提示失败不影响返回 */ }

    // 2026-12-06(Neon V5): 先判宿主信封——信封形态不许提前克隆改写, 否则后面返回的已不是宿主原引用
    const isHostEnvelope = res && typeof res === "object" && !Array.isArray(res) && "isError" in res && "value" in res;

    // 2026-12-04: 把本轮的 warn 文本附到结果上(string 直接续写,对象挂 guardWarn 字段),其余类型只留日志
    if (!isHostEnvelope && warnHints.length) {
      const hint = warnHints.join("\n");
      if (typeof res === "string") res = res + "\n" + hint;
      else if (res && typeof res === "object" && !Array.isArray(res)) {
        if (Array.isArray(res.content) && res.content.length) {
          // PTC 嵌套调用结果走 MCP 风格 content[]:提示必须并入 text,否则外层只解析 content 会丢
          const last = res.content[res.content.length - 1];
          if (last && last.type === "text" && typeof last.text === "string") {
            res = { ...res, content: [...res.content.slice(0, -1), { ...last, text: last.text + "\n" + hint }] };
          } else {
            res = { ...res, content: [...res.content, { type: "text", text: hint }] };
          }
        } else {
          const slot = ["note", "output", "text", "message"].find((k) => typeof res[k] === "string");
          if (slot) res = { ...res, [slot]: res[slot] + "\n" + hint };
          else res = { ...res, guardWarn: (res.guardWarn ? res.guardWarn + "\n" : "") + hint };
        }
      }
    }

    const writtenPath = writtenTargetOf(normExec);
    if (writtenPath) {
      const wset = getWrittenSet(sid);
      wset.add(writtenPath);
      if (wset.size > 128) {
        const first = wset.values().next().value;
        wset.delete(first);
      }
    }
    // 2026-12-07(Gemini 4 Neon): 凡 WRITE_TOOLS / ops_batch / apply_patch 写盘后立即失效对应读缓存(含PTC内层写入)
    if (readCache.WRITE_INVALIDATE_TOOLS.has(normExec._tool)) {
      readCache.invalidateWrite(sid, normExec);
    }

    repeatGuard.noteOutcome?.(normExec, res);

    const savedPartial = saveAskPartial(normExec, res, null);
    if (normExec._tool === 'maid_ask') {
      const act = String(normExec.arguments?.action || '').toLowerCase();
      // 2026-12-06: 原来只看 answer 调用成功就发 10 分钟通行票, 选 N/D 也放行(Neon 指出)
      // 二修(Neon V3): 改为解析后判定, 兼容 JSON 串/对象/verdict/choice/中文快捷词
      // 三修后(Neon V5 根治): 优先用 maid_ask 返回的结构化 approval, 正则只作旧版兜底
      // 2026-12-06 二修(Neon V6): tools/execute 钩子的 res 是信封 { isError, value, content },
      // 工具返回值在 res.value 里; 原来直接读 res.approval 在真机永远 undefined, 且 res.ok 不存在会绕过报错判断
      const payload = res && typeof res === 'object' && res.value && typeof res.value === 'object' ? res.value : res;
      const structured = payload && typeof payload === 'object' ? payload.approval : undefined;
      const approved = structured ? structured === 'approve' : parseAskApproval(normExec.arguments?.answers);
      const notErrored = !(res && typeof res === 'object' && res.isError === true);
      if (act === 'answer' && notErrored && payload?.ok !== false && approved) gateGuard.markAskApproved?.(sid, 'gate');
    } else if (normExec._tool === 'ask_user_question' && !savedPartial) {
      // 2026-12-08(Gemini 4 Neon): id 以 maid_team 开头且同意签发 'team' 票; 非 maid_team 通用确认同意恢复签发 'gate' 票,修复 gate-guard 死循环
      const notErrored = !(res && typeof res === 'object' && res.isError === true);
      const p2 = res && typeof res === 'object' && res.value && typeof res.value === 'object' ? res.value : res;
      if (notErrored && p2?.ok !== false) {
        const isYesToken = (v) => /^(?:yes|y|approve|ok|同意|开团|批准|确认)(?:\s*[\/／,，]\s*(?:yes|y|approve|ok|同意|开团|批准|确认))?$/i.test(String(v || '').trim());
        const isNoToken = (v) => /^(?:n|no|deny|reject|d|defer|later|cancel|拒绝|不同意|取消|否|稍后|延后)(?:\s*[\/／,，]\s*(?:n|no|deny|reject|d|defer|later|cancel|拒绝|不同意|取消|否|稍后|延后))?$/i.test(String(v || '').trim());
        const answerApproved = (a) => {
          const sel = Array.isArray(a?.selected) ? a.selected : [];
          const custom = String(a?.custom || '').trim();
          if (sel.some(isNoToken) || isNoToken(custom)) return false;
          return sel.some(isYesToken) || /(?:同意|开团|批准|确认|^\s*(?:yes|y|ok|approve)\s*$)/i.test(custom);
        };
        if (Array.isArray(p2?.answers)) {
          const teamConsent = p2.answers.some((a) => String(a?.id || '').startsWith('maid_team') && answerApproved(a));
          const gateConsent = p2.answers.some((a) => !String(a?.id || '').startsWith('maid_team') && answerApproved(a));
          if (teamConsent) gateGuard.markAskApproved?.(sid, 'team');
          if (gateConsent) gateGuard.markAskApproved?.(sid, 'gate');
        } else if (p2?.answers && typeof p2.answers === 'object') {
          let teamConsent = false;
          let gateConsent = false;
          for (const [k, v] of Object.entries(p2.answers)) {
            if (!parseAskApproval({ [k]: v })) continue;
            if (String(k).startsWith('maid_team')) teamConsent = true;
            else gateConsent = true;
          }
          if (teamConsent) gateGuard.markAskApproved?.(sid, 'team');
          if (gateConsent) gateGuard.markAskApproved?.(sid, 'gate');
        }
      }
    }

    // 2026-12-06(Neon V3): 宿主标准信封 {isError,value,content} 一律原样返回——
    // 克隆会打断宿主 canonicalResults 引用, 改出来的 content 也会被 normalizeDispatchResult 洗掉;
    // 提示与截断统一交给 tools/post-execute, 这里只登记待交付的提示
    if (isHostEnvelope) {
      try {
        const hints = [...(warnHints || []), savedPartial?.hint].filter(Boolean);
        if (hints.length) setPendingHints(exec, hints);
      } catch { /* 可吞:登记失败只影响提示交付, 不挡结果 */ }
      return res;
    }

    // 2026-12-06(Neon V6): 非信封形态才附 askPartial——顺序挪到信封判断之后, 免得提前克隆宿主引用
    if (savedPartial) {
      emit({ source: "ask-partial", detail: "SAVED on-return file=" + savedPartial.file + " answered=" + savedPartial.answeredCount });
      if (res && typeof res === "object" && !Array.isArray(res)) {
        res = { ...res, askPartialPath: savedPartial.file, askPartialHint: savedPartial.hint };
      } else if (typeof res === "string") {
        res = res + "\n" + savedPartial.hint;
      }
    }

    // 2026-12-06(Neon V4): 截断只留 tools/post-execute 一条活路——这里再调一次 guardResult
    // 等于同一份输出落两次盘、下游再硬切一刀; 双保险=双份状态空间, 已删
    return res;
  });
  // 2026-12-06(Neon P0): 截断迁到 tools/post-execute——execute 里改 res.content 会被宿主
  // normalizeDispatchResult 拿原始 value 覆盖回去(等于白截); post-execute 是宿主认可的输出口
  let offPostExecute = null;
  let postWarned = false;
  if (typeof ctx.on === "function") {
    try {
      offPostExecute = ctx.on("tools/post-execute", async (exec, result, next) => {
        // 2026-12-06(Neon V3): 契约是 (exec, result, next); await next() 给的是下游决策,
        // 内容基线在 result.content, 不是 downstream.content——初版读错层级会永远空跑
        const downstream = typeof next === "function" ? await next() : { kind: "accept" };
        try {
          // 下游已拦(block)或换了值: 原样透传, 不许覆盖
          if (downstream && typeof downstream === "object" && (downstream.kind === "block" || Object.hasOwn(downstream, "value"))) return downstream;
          // 2026-12-06(Neon V5): PTC 内层子调用(exec.parent 有值)的 value 是给沙箱脚本用的完整数据,
          // 截断它会把脚本解析拦腰斩断; 内层只攒提示, 截断留给真正的出口(顶层 run_code / 原生直调)
          const isInnerCall = exec?.parent !== undefined && exec?.parent !== null;
          const rootKey = String(exec?.rootCallId || exec?.callId || "");
          const ownHints = (() => { try { return takePendingHints(exec); } catch { return []; } })();
          if (isInnerCall) {
            const innerSid = sessionIdOf(exec);
            const innerTool = String(exec?.name || exec?.tool?.name || "");
            const innerToolLow = innerTool.toLowerCase();
            if (WRITE_TOOLS.has(innerToolLow)) {
              const wt = writtenTargetOf({ _tool: innerToolLow, arguments: exec?.arguments || {} });
              const sReads = ptcRecentReads.get(innerSid);
              if (wt && sReads) sReads.delete(wt);
            } else if (PTC_READ_TRACK_TOOLS.has(innerToolLow)) {
              let sReads = ptcRecentReads.get(innerSid);
              if (!sReads) {
                sReads = new Map();
                ptcRecentReads.set(innerSid, sReads);
                if (ptcRecentReads.size > 64) ptcRecentReads.delete(ptcRecentReads.keys().next().value);
              }
              const topTurn = ptcHintCounts.get(innerSid + "|turn") || 0;
              const paths = readPathsOf(exec?.arguments || {});
              for (const rawP of paths) {
                const normP = resolveAnyPath(String(rawP)).replace(/\\/g, "/").toLowerCase();
                if (!normP) continue;
                const prevTurn = sReads.get(normP);
                if (prevTurn !== undefined && (topTurn - prevTurn) <= PTC_READ_HOT_TURNS && rootKey) {
                  let rset = rootPtcReadRepeats.get(rootKey);
                  if (!rset) { rset = new Set(); rootPtcReadRepeats.set(rootKey, rset); }
                  rset.add(rawP);
                }
                sReads.set(normP, topTurn);
                if (sReads.size > 128) sReads.delete(sReads.keys().next().value);
              }
            }
            if (rootKey) {
              rootSubCalls.set(rootKey, (rootSubCalls.get(rootKey) || 0) + 1);
              if (rootSubCalls.size > 128) rootSubCalls.delete(rootSubCalls.keys().next().value);
              // 交互阻塞类与跨会话单发类(session_send/read)本就该单步跑, 命中即视为「不是碎步」
              if (SINGLE_SHOT_EXEMPT.has(innerTool)) rootInteractive.set(rootKey, 1);
            }
            if (ownHints.length && rootKey) {
              const cur = rootHintStash.get(rootKey) || [];
              rootHintStash.set(rootKey, [...cur, ...ownHints].slice(-8));
              if (rootHintStash.size > 64) rootHintStash.delete(rootHintStash.keys().next().value);
            }
            return downstream;
          }
          const dBlocks = downstream && Array.isArray(downstream.content) ? downstream.content : null;
          const base = dBlocks || (result && Array.isArray(result.content) ? result.content : null);
          if (!base) return downstream;
          const pm = { ...sharedGateModes(), ...profileModes };
          const postMode = pm[outputGuard.NAME] || outCfg.mode || "block";
          // 复用 output-guard: 豁免工具/落盘路径/图片块/代理对安全/多块预算全在这一处
          // 2026-12-06(重启实测): post-execute 的 exec 是 ToolExecution(含 name/tool), 不是 dispatch exec;
          // 不再借 normalizeExec, 直接组最小对象, 免得形态不符抛错后被 catch 吞掉(表现为钩子静默空跑)
          const tn = String(exec?.name || exec?.tool?.name || exec?.toolName || "");
          const guarded = (outCfg.enabled !== false && postMode !== "off")
            ? outputGuard.guardResult({ _tool: tn, arguments: exec?.arguments ?? {} }, base, { ...outCfg, mode: postMode, emit })
            : base;
          let blocks = Array.isArray(guarded) ? guarded : base;
          // 2026-12-07(Gemini 4 Neon): 顶层直调(!isInnerCall)出口递增热窗计数并执行P0重复读短路
          const postSid = sessionIdOf(exec);
          readCache.noteTopCall(postSid);
          const rcMode = pm[readCache.NAME] || rcCfg.mode || "block";
          if (rcCfg.enabled !== false && process.env.READ_CACHE_OFF !== "1" && rcMode !== "off" && readCache.READ_CACHE_TOOLS.has(tn.toLowerCase())) {
            const rcHit = readCache.maybeShortCircuit({ sessionId: postSid, tool: tn, exec, result, blocks, config: rcCfg });
            if (rcHit?.shortCircuited && Array.isArray(rcHit.blocks)) {
              blocks = rcHit.blocks;
              emit({ source: readCache.NAME, detail: rcHit.detail || ("SHORT_CIRCUIT " + tn) });
            }
          }
          const hints = [...(rootHintStash.get(rootKey) || []), ...ownHints];
          if (rootKey) rootHintStash.delete(rootKey);
          if (hints.length) {
            // additionalContexts 要 UserMessage[], 裸字符串会违契约; 直接并入 content 更稳
            blocks = [...blocks, { type: "text", text: hints.join("\n") }];
          }
          // 2026-12-06(Neon V6 第3层): 只提醒不拦截, 连续三轮单壳才敲一次
          const subCalls = rootKey ? (rootSubCalls.get(rootKey) || 0) : 0;
          if (rootKey) rootSubCalls.delete(rootKey);
          if (String(exec?.name || "") === "run_code") {
            // 2026-12-06(Neon V6 第4层): 每轮把子调用数落一行日志, 供后续算单壳率
            emit({ source: "batch:n", detail: "run_code subCalls=" + subCalls });
            // 2026-12-06(Neon V8 复盘): 汇总本轮重复读, 只记日志不拦
            const rmap = rootKey ? readRepeat.get(rootKey) : null;
            if (rmap) {
              if (rootKey) readRepeat.delete(rootKey);
              for (const [rp, rn] of [...rmap.entries()].filter(([, n]) => n >= 2).slice(0, 3)) {
                emit({ source: "read:repeat", detail: "同一轮内重复读 " + rn + " 次: " + rp });
              }
            }
            // 2026-12-07(Gemini 4 Neon): 与 normalizeExec._sessionId 统一口径
            const sessKey = postSid;
            const sawInteractive = rootInteractive.get(rootKey) === 1;
            if (rootKey) rootInteractive.delete(rootKey);
            // 2026-12-09(Gemini 4 Neon): 递增本会话顶层 run_code 轮次并合并「连 2 次单调用 + 跨轮同参重读」轻提示(每会话上限<=8次防常驻税)
            const curTurn = (ptcHintCounts.get(sessKey + "|turn") || 0) + 1;
            ptcHintCounts.set(sessKey + "|turn", curTurn);
            const ptcHints = [];
            const usedHints = ptcHintCounts.get(sessKey) || 0;
            const repSet = rootKey ? rootPtcReadRepeats.get(rootKey) : null;
            if (rootKey) rootPtcReadRepeats.delete(rootKey);
            if (repSet && repSet.size > 0 && usedHints < MAX_PTC_HINTS_PER_SESSION) {
              let hintedSet = ptcHintedPaths.get(sessKey);
              if (!hintedSet) { hintedSet = new Set(); ptcHintedPaths.set(sessKey, hintedSet); }
              const fresh = [...repSet].filter((p) => !hintedSet.has(p)).slice(0, 2);
              if (fresh.length) {
                for (const p of fresh) hintedSet.add(p);
                ptcHints.push("重复读:" + fresh.join(", "));
              }
            }
            if (sawInteractive || subCalls !== 1) shellStreaks.set(sessKey, 0);
            else {
              const n = (shellStreaks.get(sessKey) || 0) + 1;
              shellStreaks.set(sessKey, n);
              if (n >= 2) {
                shellStreaks.set(sessKey, 0);
                if (usedHints < MAX_PTC_HINTS_PER_SESSION) ptcHints.push("连续2次run_code仅1个子调用,关联只读请合并");
              }
            }
            if (ptcHints.length && usedHints < MAX_PTC_HINTS_PER_SESSION) {
              ptcHintCounts.set(sessKey, usedHints + 1);
              blocks = [...blocks, { type: "text", text: "[ptc-hint] " + ptcHints.join("｜") }];
            }
            if (shellStreaks.size > 64) shellStreaks.delete(shellStreaks.keys().next().value);
          }
          const changed = blocks !== base && blocks.length !== base.length ? true : blocks.some((b, i) => b !== base[i]);
          if (!changed) return downstream;
          return { kind: "accept", content: blocks, ...(downstream && downstream.additionalContexts ? { additionalContexts: downstream.additionalContexts } : {}) };
        } catch (e) {
          // 可吞:截断失败不许挡工具结果, 但必须留痕一次, 否则等于静默空跑
          if (!postWarned) { postWarned = true; emit({ source: "output-guard:err", detail: "post-execute 处理失败(已降级透传):" + String((e && e.message) || e) }); }
          return downstream;
        }
      });
    } catch (e) { emit({ source: "output-guard:err", detail: "post-execute 钩子未挂:" + String((e && e.message) || e) }); }
  }
  // 2026-11-29:热重载要把监听解掉，否则旧实例的闸一直挂在链上
  if (typeof ctx?.effect === "function") {
    ctx.effect(() => () => {
      if (typeof offExecute === "function") offExecute();
      if (typeof stopOutCleanup === "function") stopOutCleanup();
      if (typeof offPostExecute === "function") offPostExecute();
    });
  }
  const activeComponents = chain
    .filter((c) => (modes[c.name] || "block") !== "off")
    .map((c) => c.name);
  if (outEnabled) activeComponents.push(outputGuard.NAME);
  if (rcEnabled) activeComponents.push(readCache.NAME);
  return { enabled: true, modes, components: activeComponents.concat(tg?.enabled ? [textGuard.NAME] : []) };
}
