/**
 * 做什么:components/ask-lifecycle.js —— 提问工具生命周期管理:ask_user_question 超时/部分答案落盘兜底 + maid_ask/ask_user_question 一次性同意票签发
 * 入口:saveAskPartial、noteAskApproval、parseAskApproval、reset
 * 判据:node --check;test/guards.cases.mjs 与 test/gate-guard.cases.mjs 全绿
 * 变更:2026-12-17(Gemini 4 Neon): 自 lib/guards/index.js 拆出;maid_ask answer 白名单校验(命中 openedPanels 且跨轮)且禁信模型入参,缺真实 sid/turnId fail-closed(顶层 turn 对齐 division.getUserTurnSeq);中文否定词优先(含不开团/否/稍后/延后/defer 等)且多题任一拒绝即拒签;多 scope 审批逐票全签(含 archive 作用域)
 *      2027-01-02(女仆1 霓·群青): scopeOfKey 加 evidence 前缀识别 /^(?:maid_)?evidence(?:$|[_-])/ → 'evidence'; 提问 id 用 maid_evidence...
 *      2027-01-01(霰·素灰): 仅 isTeam 团队卡先走 classifyTeamOption,规范三选/补员肯定才判 yes,缩减与否定先判 no;普通题不识别团队补员口令
 * ⚠ 踩过:ask_user_question 拒绝回答绝不可误发票;team 票按 maid_team 前缀或题面关键词识别(否定词始终优先);同轮或未登记面板的 maid_ask answer 严禁签票
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DSH_SCRATCH } from "../../../_shared/core/dsh-paths.mjs";
import { bjTimestamp } from "../../../_shared/core/obs-writer.mjs";
import { AUQ_TEAM_YES_RE, AUQ_TEAM_Q_RE, classifyAuthMode, classifyTeamOption } from "../../../_shared/core/auq-match.mjs";
import * as gateGuard from "./gate-guard.js";
import { trimMap } from "./shared.js";
// Gemini 4 Neon: 顶层 await 可选加载 division.getUserTurnSeq, 既防脱离女仆插件崩溃又消除首轮异步竞态
let _getUserTurnSeq = () => 0;
try {
  const _div = await import("../../../maid-agent-team-dsh/lib/modules/division.js");
  if (typeof _div?.getUserTurnSeq === "function") _getUserTurnSeq = _div.getUserTurnSeq;
} catch { /* 可吞: 独立运行 dsh-toolbox 时降级返回 0 */ }
const getUserTurnSeq = (sid) => _getUserTurnSeq(sid);

// === 状态表与轮次解析 ===
const ASK_PARTIAL_DIR = () => process.env.DSH_ASK_PARTIAL_DIR || join(DSH_SCRATCH, "ask-partial");

/** 记录本会话 maid_ask(action=open) 产出的 panelId 对应 turn 与元数据,用于白名单校验 */
const openedPanels = new Map();
const MAX_OPENED_PANELS = 256;

export function reset() {
  openedPanels.clear();
}

function turnOf(normExec, sid) {
  const raw = normExec?._turnId || normExec?.turnId || normExec?.turn || normExec?.agent?.turnId || normExec?.agent?.turn || "";
  const explicit = String(raw).trim();
  if (explicit) return explicit;
  // 顶层rootCallId每次调用唯一,挡不住同轮两次顶层open+answer自答;无显式turnId时对齐maid内核记录的真实用户轮次序号(取不到则fail-closed返回空)
  try {
    const seq = Number(getUserTurnSeq(sid || normExec?._sessionId || "") || 0);
    return seq > 0 ? ("user-turn-" + seq) : "";
  } catch { return ""; }
}

// === 审批词与作用域 ===
/** 统一审批词正则:否定词始终优先于肯定词 */
const YES_WORD = "(?:y|yes|ok|approve|同意|开团|批准|确认)";
const NO_WORD = "(?:n|no|deny|reject|d|defer|later|cancel|拒绝|不同意|取消|否|稍后|延后)";
const YES_RE = new RegExp(`^${YES_WORD}(?:\\s*[\\/／,，]\\s*${YES_WORD})?$`, "i");
const NO_RE = new RegExp(`^${NO_WORD}(?:\\s*[\\/／,，]\\s*${NO_WORD})?$`, "i");
// 复用 _shared/core/auq-match.mjs 单一真源, 与 call-gate.js 共用同一套判定口径(否定词始终优先于肯定词)
const TEAM_QUESTION_RE = AUQ_TEAM_Q_RE;
const PERIOD_QUESTION_RE = /(?:全角句号|句号闸|保留句号|period)/i;
const HASH_QUESTION_RE = /(?:哈希|校验和|md5|sha1|sha256|checksum|hash)/i;
const ARCHIVE_QUESTION_RE = /(?:归档|历史档|archive)/i;
const IRREVERSIBLE_QUESTION_RE = /(?:不可逆|强推|force\s*push|reset\s*--hard|删库|永久删除|irreversible)/i;
const BLOCKING_QUESTION_RE = /(?:长等待|同步等|前台等待|sleep|timeout|blocking)/i;
function extractOptionText(v) {
  if (v == null) return "";
  if (typeof v === "string" || typeof v === "number") return String(v);
  if (typeof v === "object") return [v.value, v.label, v.text, v.answer, v.option].filter((x) => x != null && String(x).trim()).join(" ");
  return "";
}

function classifyText(v, allowCustom = false, isTeam = false) {
  const t = String(v || "").trim();
  if (!t) return "neutral";
  // 团队卡专属正向/否定选项只在 isTeam 时生效; 先排缩减/否定, 未知不判 yes, 也不污染普通题
  if (isTeam) {
    const teamOption = classifyTeamOption(t);
    if (teamOption === "deny") return "no";
    if (teamOption === "hold" || teamOption === "work" || teamOption === "yes") return "yes";
  }
  if (NO_RE.test(t)) return "no";
  const mode = classifyAuthMode(t);
  if (mode === "deny") return "no";
  // 纯审看/只读口令(如「现在看这个」「只看不改」)严禁误判为 yes 授权
  if (mode === "view-only") return "neutral";
  if (mode === "autonomous" || mode === "write-ok") return "yes";
  if (YES_RE.test(t) || (allowCustom && isTeam && AUQ_TEAM_YES_RE.test(t))) return "yes";
  return "neutral";
}

function isViewOnlyAnswer(v) {
  if (typeof v === "string") return classifyAuthMode(v) === "view-only";
  if (!v || typeof v !== "object") return false;
  const parts = [];
  if (v.custom != null) parts.push(String(v.custom));
  if (v.selected != null) {
    const arr = Array.isArray(v.selected) ? v.selected : [v.selected];
    for (const x of arr) parts.push(extractOptionText(x));
  }
  if (v.choice != null) {
    const arr = Array.isArray(v.choice) ? v.choice : [v.choice];
    for (const x of arr) parts.push(extractOptionText(x));
  }
  for (const k of ["verdict", "answer", "value", "label", "text"]) {
    if (v[k] != null) parts.push(extractOptionText(v[k]));
  }
  return parts.some((p) => classifyAuthMode(p) === "view-only");
}

function isAutonomousAnswer(v) {
  if (typeof v === "string") return classifyAuthMode(v) === "autonomous";
  if (!v || typeof v !== "object") return false;
  const parts = [];
  if (v.custom != null) parts.push(String(v.custom));
  if (v.selected != null) {
    const arr = Array.isArray(v.selected) ? v.selected : [v.selected];
    for (const x of arr) parts.push(extractOptionText(x));
  }
  if (v.choice != null) {
    const arr = Array.isArray(v.choice) ? v.choice : [v.choice];
    for (const x of arr) parts.push(extractOptionText(x));
  }
  for (const k of ["verdict", "answer", "value", "label", "text"]) {
    if (v[k] != null) parts.push(extractOptionText(v[k]));
  }
  return parts.some((p) => classifyAuthMode(p) === "autonomous");
}

function classifyAnswerItem(a, isTeam = false) {
  if (typeof a === "string") return classifyText(a, true, isTeam);
  if (!a || typeof a !== "object") return "neutral";
  if ("selected" in a || "custom" in a) {
    const rawSel = a.selected;
    const sel = (Array.isArray(rawSel) ? rawSel : (rawSel != null ? [rawSel] : []))
      .map(extractOptionText)
      .filter(Boolean);
    const customCls = classifyText(a.custom, true, isTeam);
    // 兼容宿主卡片描述性按钮文案(如「同意开团(叫1女仆)」及编队选项): 否定词与只看不改绝对优先
    if (customCls === "no" || sel.some((v) => classifyText(v, true, isTeam) === "no") || isViewOnlyAnswer(a)) return "no";
    if (customCls === "yes" || sel.some((v) => classifyText(v, true, isTeam) === "yes")) return "yes";
    return "neutral";
  }
  const s = a.verdict ?? (Array.isArray(a.choice) ? a.choice.map(extractOptionText).join(" ") : extractOptionText(a.choice ?? a.answer ?? a.value ?? a.label ?? a.text));
  return classifyText(s, true, isTeam);
}

/** 按题 id/dedupeKey 及关联题面识别票据作用域(严禁仅凭自由题面关键词升级为 4h autonomous) */
function scopeOfKey(id, questionObj = null) {
  const k = String(id || "").trim().toLowerCase();
  const qid = String(questionObj?.id || "").trim().toLowerCase();
  const keys = [k, qid].filter(Boolean);
  for (const cand of keys) {
    if (cand.startsWith("maid_team")) return "team";
    if (/^(?:maid_)?autonomous(?:$|[_-])/.test(cand)) return "autonomous";
    if (/^(?:maid_)?irreversible(?:$|[_-])/.test(cand)) return "irreversible";
    if (/^(?:maid_)?blocking(?:$|[_-])/.test(cand)) return "blocking";
    if (/^(?:maid_)?hash(?:$|[_-])/.test(cand)) return "hash";
    if (/^(?:maid_)?period(?:$|[_-])/.test(cand)) return "period";
    if (/^(?:maid_)?archive(?:$|[_-])/.test(cand)) return "archive";
    if (/^(?:maid_)?evidence(?:$|[_-])/.test(cand)) return "evidence";
  }
  const metaText = [id, questionObj?.id, questionObj?.header, questionObj?.question, questionObj?.title]
    .filter((x) => typeof x === "string" && x.trim())
    .join(" ");
  if (metaText) {
    if (TEAM_QUESTION_RE.test(metaText)) return "team";
    if (ARCHIVE_QUESTION_RE.test(metaText)) return "archive";
    if (PERIOD_QUESTION_RE.test(metaText)) return "period";
    if (HASH_QUESTION_RE.test(metaText)) return "hash";
    if (IRREVERSIBLE_QUESTION_RE.test(metaText)) return "irreversible";
    if (BLOCKING_QUESTION_RE.test(metaText)) return "blocking";
  }
  return "gate";
}

function matchQuestionForAnswer(questions, key, idx, totalEntries) {
  if (!Array.isArray(questions) || !questions.length) return null;
  const k = String(key || "").trim();
  if (k) {
    const exact = questions.find((q) => q && (String(q.id || "").trim() === k || String(q.header || "").trim() === k || String(q.question || "").trim() === k || String(q.title || "").trim() === k));
    if (exact) return exact;
  }
  if (questions.length === 1 && totalEntries === 1) return questions[0];
  if (idx >= 0 && idx < questions.length) return questions[idx];
  return null;
}

/** 判定 answers 是否明确同意:任一题明确拒绝即拒签,其余须至少一题同意 */
export function parseAskApproval(raw, defaultIsTeam = false) {
  let obj = raw;
  if (typeof raw === "string") {
    try { obj = JSON.parse(raw); } catch { obj = { _raw: raw }; }
  }
  const entries = Array.isArray(obj)
    ? obj.map((v) => [String(v?.id || v?.question || v?.header || ""), v])
    : (obj && typeof obj === "object" ? Object.entries(obj) : [["", obj]]);
  let approved = false;
  for (const [k, v] of entries) {
    const isTeam = defaultIsTeam || scopeOfKey(k) === "team";
    const cls = classifyAnswerItem(v, isTeam);
    if (cls === "no") return false;
    if (cls === "yes") approved = true;
  }
  return approved;
}

// === 部分答案落盘兜底 ===
/** 宿主ask_user_question超时或仅返回部分答案时落盘留存到dsh-scratch/ask-partial并引导改用maid_ask只重问未答项 */
export function saveAskPartial(normExec, res = null, err = null) {
  if (normExec._tool !== "ask_user_question") return null;
  const args = normExec.arguments;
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
    const sidSafe = normExec._sessionId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 24);
    const file = join(dir, "ask-partial-" + stamp + "-" + sidSafe + "-" + Math.random().toString(36).slice(2, 6) + ".json");
    const payload = { ts: bjTimestamp(), sessionId: normExec._sessionId, reason: err ? (errMsg || "error") : (resStatus || "partial"), answeredKeys, answers, unanswered, questions };
    writeFileSync(file, JSON.stringify(payload, null, 2) + "\n", "utf8");
    const hint = "[ask留存兜底]宿主ask_user_question超时或仅回传部分答案,已将可取回已答项(" + answeredKeys.length + "项)与题面落盘:" + file + ";多题或需大人慢慢看的确认请改用maid_ask(无120s超时、逐题落盘)只重问未答项";
    return { file, answeredCount: answeredKeys.length, unansweredCount: unanswered.length, hint };
  } catch {
    /* 可吞:留存兜底落盘失败不影响原流程 */
    return null;
  }
}

// === 审批票据签发 ===
function logReject(detail, normExec, emit) {
  if (typeof emit === "function") {
    emit({ source: "ask-lifecycle", detail, ...(normExec._rootCallId ? { rootCallId: normExec._rootCallId } : {}) });
  } else {
    console.warn("[ask-lifecycle] " + detail);
  }
}

/** 识别 maid_ask / ask_user_question 同意答复并签发对应作用域一次性票 */
export function noteAskApproval(normExec, res, sid, savedPartial = null, emit = null, onGrant = null) {
  const realSid = String(sid || "").trim();
  if (!realSid || realSid === "global") return;
  const notErrored = !(res && typeof res === "object" && res.isError === true);
  const payload = res && typeof res === "object" && res.value && typeof res.value === "object" ? res.value : res;
  if (!notErrored || payload?.ok === false) return;

  if (normExec._tool === "maid_ask") {
    const act = String(normExec.arguments.action || "open").toLowerCase();
    const curTurn = turnOf(normExec, realSid);

    if (act === "open") {
      const panelId = String(payload?.panelId || payload?.id || normExec.arguments?.panelId || normExec.arguments?.id || "").trim();
      if (panelId && curTurn) {
        let rawQs = normExec.arguments?.questions;
        if (typeof rawQs === "string") {
          try { rawQs = JSON.parse(rawQs); } catch { rawQs = []; }
        }
        const questionIds = Array.isArray(rawQs)
          ? rawQs.map((q) => String(q?.id || "").trim()).filter(Boolean)
          : [];
        openedPanels.set(realSid + "|" + panelId, {
          sid: realSid,
          turn: curTurn,
          ts: normExec._ts || Date.now(),
          dedupeKey: String(payload?.dedupeKey || normExec.arguments?.dedupeKey || "").trim(),
          questionIds,
        });
        trimMap(openedPanels, MAX_OPENED_PANELS);
      }
      return;
    }

    if (act !== "answer") return;
    const panelId = String(payload?.panelId || payload?.id || normExec.arguments?.panelId || normExec.arguments?.id || "").trim();
    const key = panelId ? (realSid + "|" + panelId) : "";
    const opened = key ? openedPanels.get(key) : null;
    if (!opened || !opened.turn || !curTurn || opened.turn === curTurn) {
      const reason = opened && opened.turn === curTurn ? "same-turn" : "unverified";
      logReject("REJECT " + reason + " maid_ask self-answer sid=" + realSid + " panelId=" + (panelId || "-") + " turn=" + (curTurn || "-"), normExec, emit);
      return;
    }
    // 严禁回退信任模型入参 normExec.arguments: 仅依据宿主返回 payload 判定
    const structured = payload && typeof payload === "object" ? payload.approval : undefined;
    const isTeamCard = payload?.teamApproved === true
      || scopeOfKey(payload?.scope) === "team"
      || scopeOfKey(payload?.dedupeKey) === "team"
      || scopeOfKey(opened.dedupeKey) === "team";
    const rawAnsEntries = (payload?.answers && typeof payload.answers === "object")
      ? (Array.isArray(payload.answers)
        ? payload.answers.map((a) => [String(a?.id || a?.question || a?.header || ""), a])
        : Object.entries(payload.answers))
      : null;
    const hasRejectOrViewOnly = Boolean(rawAnsEntries && rawAnsEntries.some(([, v]) => classifyAnswerItem(v, isTeamCard) === "no" || isViewOnlyAnswer(v)));
    const approved = !hasRejectOrViewOnly && ((structured && structured !== "none")
      ? structured === "approve"
      : (payload?.answers !== undefined && parseAskApproval(payload.answers, isTeamCard)));
    if (!approved) {
      if (structured === "deny" || structured === "reject" || hasRejectOrViewOnly) {
        openedPanels.delete(key);
        gateGuard.clearAutonomous?.(realSid);
      }
      return;
    }
    openedPanels.delete(key);

    const scopes = new Set();
    if (payload?.teamApproved === true) scopes.add("team");
    if (payload?.scope) scopes.add(scopeOfKey(payload.scope));
    if (payload?.dedupeKey) scopes.add(scopeOfKey(payload.dedupeKey));
    if (opened.dedupeKey) scopes.add(scopeOfKey(opened.dedupeKey));
    if (rawAnsEntries) {
      const ansEntries = rawAnsEntries;
      for (const [k, v] of ansEntries) {
        const sc = scopeOfKey(k);
        if (classifyAnswerItem(v, isTeamCard || sc === "team") === "yes" && k) scopes.add(sc);
        if (isAutonomousAnswer(v)) scopes.add("autonomous");
      }
    } else {
      for (const qid of opened.questionIds) scopes.add(scopeOfKey(qid));
    }
    // 不再见 team 就提前 return;一次审批涉及多个 scope(team/period/gate 等)时逐票全部签发
    if (scopes.size) {
      for (const sc of scopes) {
        gateGuard.markAskApproved?.(realSid, sc);
        onGrant?.(realSid, sc);
      }
    } else {
      gateGuard.markAskApproved?.(realSid, "gate");
      onGrant?.(realSid, "gate");
    }
    return;
  }

  const auqAnswers = payload?.answers ?? payload?.data?.answers ?? res?.data?.answers ?? res?.result?.answers ?? null;
  if (normExec._tool === "ask_user_question" && !savedPartial && auqAnswers) {
    const entries = Array.isArray(auqAnswers)
      ? auqAnswers.map((a) => [String(a?.id || a?.question || a?.header || ""), a])
      : (typeof auqAnswers === "object" ? Object.entries(auqAnswers) : []);
    if (!entries.length) return;
    let rawQs = normExec.arguments?.questions;
    if (typeof rawQs === "string") {
      try { rawQs = JSON.parse(rawQs); } catch { rawQs = []; }
    }
    const questions = Array.isArray(rawQs) ? rawQs : [];
    const scopes = new Set();
    for (let i = 0; i < entries.length; i += 1) {
      const [k, v] = entries[i];
      const q = matchQuestionForAnswer(questions, k, i, entries.length);
      const sc = scopeOfKey(k, q);
      const cls = classifyAnswerItem(v, sc === "team");
      if (cls === "no") {
        gateGuard.clearAutonomous?.(realSid);
        return;
      }
      if (isViewOnlyAnswer(v)) {
        gateGuard.clearAutonomous?.(realSid);
        continue;
      }
      if (cls === "yes") {
        scopes.add(sc);
        if (isAutonomousAnswer(v)) scopes.add("autonomous");
      }
    }
    for (const sc of scopes) {
      gateGuard.markAskApproved?.(realSid, sc);
      onGrant?.(realSid, sc);
    }
  }
}
