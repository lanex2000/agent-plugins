/**
 * 做什么:components/ask-lifecycle.js —— 提问工具生命周期管理:ask_user_question 超时/部分答案落盘兜底 + maid_ask/ask_user_question 一次性同意票签发
 * 入口:saveAskPartial、noteAskApproval、parseAskApproval、reset
 * 判据:node --check;test/guards.cases.mjs 与 test/gate-guard.cases.mjs 全绿
 * 变更:2026-12-17(Gemini 4 Neon): 自 lib/guards/index.js 拆出;maid_ask answer 白名单校验(命中 openedPanels 且跨轮)且禁信模型入参,缺真实 sid/turnId fail-closed(顶层 turn 对齐 division.getUserTurnSeq);中文否定词优先(含不开团/否/稍后/延后/defer 等)且多题任一拒绝即拒签;多 scope 审批逐票全签(含 archive 作用域)
 * ⚠ 踩过:ask_user_question 拒绝回答绝不可误发票;team 票仅由 maid_team 前缀签发;同轮或未登记面板的 maid_ask answer 严禁签票
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DSH_SCRATCH } from "../../../_shared/core/dsh-paths.mjs";
import { bjTimestamp } from "../../../_shared/core/obs-writer.mjs";
import * as gateGuard from "./gate-guard.js";
import { trimMap } from "./shared.js";
import { getUserTurnSeq } from "../../../maid-agent-team-dsh/lib/modules/division.js";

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
const CUSTOM_NO_RE = /(?:不同意|不要|不批准|不确认|不通过|没同意|未同意|不开团|别开团|不想开团|暂不开团|拒绝|取消|否决|延后|稍后|暂缓|先缓|再等等|\b(?:no|deny|reject|cancel|nope|defer|later)\b|^\s*否(?:\s|[，,。.;；]|$)|[，,。.;；]\s*否(?:\s|[，,。.;；]|$))/i;
const CUSTOM_YES_RE = /(?:同意|开团|批准|确认|^\s*(?:yes|y|ok|approve)\s*$)/i;

function classifyText(v, allowCustom = false) {
  const t = String(v || "").trim();
  if (!t) return "neutral";
  if (NO_RE.test(t) || CUSTOM_NO_RE.test(t)) return "no";
  if (YES_RE.test(t) || (allowCustom && CUSTOM_YES_RE.test(t))) return "yes";
  return "neutral";
}

function classifyAnswerItem(a) {
  if (typeof a === "string") return classifyText(a, true);
  if (!a || typeof a !== "object") return "neutral";
  if ("selected" in a || "custom" in a) {
    const sel = Array.isArray(a.selected) ? a.selected : [];
    const customCls = classifyText(a.custom, true);
    if (customCls === "no" || sel.some((v) => classifyText(v, false) === "no")) return "no";
    if (customCls === "yes" || sel.some((v) => classifyText(v, false) === "yes")) return "yes";
    return "neutral";
  }
  const s = a.verdict ?? (Array.isArray(a.choice) ? a.choice[0] : a.choice) ?? "";
  return classifyText(s, true);
}

/** 按题 id/dedupeKey 识别票据作用域 */
function scopeOfKey(id) {
  const k = String(id || "").trim().toLowerCase();
  if (k.startsWith("maid_team")) return "team";
  if (/^(?:maid_)?irreversible(?:$|[_-])/.test(k)) return "irreversible";
  if (/^(?:maid_)?blocking(?:$|[_-])/.test(k)) return "blocking";
  if (/^(?:maid_)?hash(?:$|[_-])/.test(k)) return "hash";
  if (/^(?:maid_)?period(?:$|[_-])/.test(k)) return "period";
  // 支持 archive 归档写入审批作用域
  if (/^(?:maid_)?archive(?:$|[_-])/.test(k)) return "archive";
  return "gate";
}

/** 判定 answers 是否明确同意:任一题明确拒绝即拒签,其余须至少一题同意 */
export function parseAskApproval(raw) {
  let obj = raw;
  if (typeof raw === "string") {
    try { obj = JSON.parse(raw); } catch { obj = { _raw: raw }; }
  }
  const vals = Array.isArray(obj) ? obj : (obj && typeof obj === "object" ? Object.values(obj) : [obj]);
  let approved = false;
  for (const v of vals) {
    const cls = classifyAnswerItem(v);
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
export function noteAskApproval(normExec, res, sid, savedPartial = null, emit = null) {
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
    openedPanels.delete(key);

    // 严禁回退信任模型入参 normExec.arguments: 仅依据宿主返回 payload 判定
    const structured = payload && typeof payload === "object" ? payload.approval : undefined;
    const approved = (structured && structured !== "none")
      ? structured === "approve"
      : (payload?.answers !== undefined && parseAskApproval(payload.answers));
    if (!approved) return;

    const scopes = new Set();
    if (payload?.teamApproved === true) scopes.add("team");
    if (payload?.scope) scopes.add(scopeOfKey(payload.scope));
    if (payload?.dedupeKey) scopes.add(scopeOfKey(payload.dedupeKey));
    if (opened.dedupeKey) scopes.add(scopeOfKey(opened.dedupeKey));
    if (payload?.answers && typeof payload.answers === "object") {
      const ansEntries = Array.isArray(payload.answers)
        ? payload.answers.map((a) => [String(a?.id || ""), a])
        : Object.entries(payload.answers);
      for (const [k, v] of ansEntries) {
        if (classifyAnswerItem(v) === "yes" && k) scopes.add(scopeOfKey(k));
      }
    } else {
      for (const qid of opened.questionIds) scopes.add(scopeOfKey(qid));
    }
    // 不再见 team 就提前 return;一次审批涉及多个 scope(team/period/gate 等)时逐票全部签发
    if (scopes.size) {
      for (const sc of scopes) gateGuard.markAskApproved?.(realSid, sc);
    } else {
      gateGuard.markAskApproved?.(realSid, "gate");
    }
    return;
  }

  if (normExec._tool === "ask_user_question" && !savedPartial && payload?.answers) {
    const entries = Array.isArray(payload.answers)
      ? payload.answers.map((a) => [String(a?.id || ""), a])
      : (typeof payload.answers === "object" ? Object.entries(payload.answers) : []);
    if (!entries.length) return;
    const scopes = new Set();
    for (const [k, v] of entries) {
      const cls = classifyAnswerItem(v);
      if (cls === "no") return;
      if (cls === "yes") scopes.add(scopeOfKey(k));
    }
    for (const sc of scopes) gateGuard.markAskApproved?.(realSid, sc);
  }
}
