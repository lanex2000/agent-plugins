/**
 * 做什么:components/ask-lifecycle.js —— 提问工具生命周期管理:ask_user_question 超时/部分答案落盘兜底 + maid_ask/ask_user_question 同意票签发
 * 入口:saveAskPartial、noteAskApproval、parseAskApproval、reset
 * 判据:node --check;test/guards.cases.mjs 与 test/gate-guard.cases.mjs 全绿
 * 变更:2026-12-12[Neon小姐] 自 lib/guards/index.js 拆出,统一审批词正则并保持 guards/index.js 外部导出 100% 兼容
 * 2026-12-12: 修复 structured==='none' 短路 bug;新增 maid_ask 同轮自问自答防线与 reset() 清理 openedPanels
 * ⚠ 踩过:ask_user_question 拒绝回答绝不可误发 gate/team 票;team 票仅由 id 以 maid_team 开头的问题签发;同轮 maid_ask open+answer 严禁自签票
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DSH_SCRATCH } from "../../../_shared/core/dsh-paths.mjs";
import { bjTimestamp } from "../../../_shared/core/obs-writer.mjs";
import * as gateGuard from "./gate-guard.js";
import { trimMap } from "./shared.js";

const ASK_PARTIAL_DIR = () => process.env.DSH_ASK_PARTIAL_DIR || join(DSH_SCRATCH, "ask-partial");

/** 记录本会话 maid_ask(action=open) 产出的 panelId 对应 turn,用于阻断同轮自问自答 */
const openedPanels = new Map();
const MAX_OPENED_PANELS = 256;

export function reset() {
  openedPanels.clear();
}

function turnOf(normExec) {
  const raw = normExec?._turnId ?? normExec?.turnId ?? normExec?.turn ?? normExec?.rootCallId ?? normExec?.agent?.turnId ?? normExec?.agent?.turn ?? "";
  return String(raw || "").trim();
}

/** 统一审批词正则:同时服务 maid_ask 与 ask_user_question，避免双份口径漂移 */
const YES_WORD = "(?:y|yes|ok|approve|同意|开团|批准|确认)";
const NO_WORD = "(?:n|no|deny|reject|d|defer|later|cancel|拒绝|不同意|取消|否|稍后|延后)";
const YES_RE = new RegExp(`^${YES_WORD}(?:\\s*[\\/／,，]\\s*${YES_WORD})?$`, "i");
const NO_RE = new RegExp(`^${NO_WORD}(?:\\s*[\\/／,，]\\s*${NO_WORD})?$`, "i");
const CUSTOM_YES_RE = /(?:同意|开团|批准|确认|^\s*(?:yes|y|ok|approve)\s*$)/i;

function classifyApprovalToken(v) {
  const t = String(v || "").trim();
  if (!t) return "neutral";
  if (NO_RE.test(t)) return "no";
  if (YES_RE.test(t)) return "yes";
  return "neutral";
}

function answerApproved(a) {
  const sel = Array.isArray(a?.selected) ? a.selected : [];
  const custom = String(a?.custom || "").trim();
  if (sel.some((v) => classifyApprovalToken(v) === "no") || classifyApprovalToken(custom) === "no") return false;
  return sel.some((v) => classifyApprovalToken(v) === "yes") || CUSTOM_YES_RE.test(custom);
}

/** 判定 maid_ask 的 answers 是否明确同意:任一题明确拒绝即不放行,其余只要有同意才放行 */
export function parseAskApproval(raw) {
  let obj = raw;
  if (typeof raw === "string") {
    try { obj = JSON.parse(raw); } catch { obj = { _raw: raw }; }
  }
  const vals = obj && typeof obj === "object" ? Object.values(obj) : [obj];
  let approved = false;
  for (const v of vals) {
    const s = typeof v === "string" ? v : (v?.verdict || (Array.isArray(v?.choice) ? v.choice[0] : ""));
    const cls = classifyApprovalToken(s);
    if (cls === "no") return false;
    if (cls === "yes") approved = true;
  }
  return approved;
}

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

/** 识别 maid_ask / ask_user_question 同意答复并签发 gate/team 票 */
export function noteAskApproval(normExec, res, sid, savedPartial = null, emit = null) {
  if (normExec._tool === "maid_ask") {
    const act = String(normExec.arguments.action || "open").toLowerCase();
    const payload = res && typeof res === "object" && res.value && typeof res.value === "object" ? res.value : res;
    const notErrored = !(res && typeof res === "object" && res.isError === true);
    const sidKey = String(sid || "global");
    const curTurn = turnOf(normExec);

    if (act === "open") {
      if (notErrored && payload?.ok !== false) {
        const panelId = String(payload?.panelId || payload?.id || normExec.arguments?.panelId || normExec.arguments?.id || "").trim();
        if (panelId && curTurn) {
          openedPanels.set(sidKey + "|" + panelId, { sid: sidKey, turn: curTurn, ts: normExec._ts || Date.now() });
          trimMap(openedPanels, MAX_OPENED_PANELS);
        }
      }
      return;
    }

    const structured = payload && typeof payload === "object" ? payload.approval : undefined;
    const approved = (structured && structured !== "none")
      ? structured === "approve"
      : parseAskApproval(normExec.arguments.answers);
    if (act === "answer" && notErrored && payload?.ok !== false && approved) {
      const panelId = String(normExec.arguments?.panelId || normExec.arguments?.id || payload?.panelId || payload?.id || "").trim();
      const key = panelId ? (sidKey + "|" + panelId) : "";
      const opened = key ? openedPanels.get(key) : null;
      if (opened && opened.turn && curTurn && opened.turn === curTurn) {
        const detail = "REJECT same-turn maid_ask self-answer sid=" + sidKey + " panelId=" + panelId + " turn=" + curTurn;
        if (typeof emit === "function") {
          emit({ source: "ask-lifecycle", detail, ...(normExec._rootCallId ? { rootCallId: normExec._rootCallId } : {}) });
        } else {
          console.warn("[ask-lifecycle] " + detail);
        }
        return;
      }
      if (key) openedPanels.delete(key);
      let isTeam = payload?.teamApproved === true
        || String(payload?.dedupeKey || normExec.arguments?.dedupeKey || "").startsWith("maid_team");
      if (!isTeam) {
        let ansObj = normExec.arguments?.answers;
        if (typeof ansObj === "string") {
          try { ansObj = JSON.parse(ansObj); } catch { ansObj = null; }
        }
        if (ansObj && typeof ansObj === "object" && !Array.isArray(ansObj)) {
          isTeam = Object.keys(ansObj).some((k) => String(k).startsWith("maid_team"));
        }
      }
      gateGuard.markAskApproved?.(sid, isTeam ? "team" : "gate");
    }
    return;
  }
  if (normExec._tool === "ask_user_question" && !savedPartial) {
    const notErrored = !(res && typeof res === "object" && res.isError === true);
    const p2 = res && typeof res === "object" && res.value && typeof res.value === "object" ? res.value : res;
    if (notErrored && p2?.ok !== false) {
      if (Array.isArray(p2?.answers)) {
        if (p2.answers.some((a) => String(a?.id || "").startsWith("maid_team") && answerApproved(a))) gateGuard.markAskApproved?.(sid, "team");
        if (p2.answers.some((a) => !String(a?.id || "").startsWith("maid_team") && answerApproved(a))) gateGuard.markAskApproved?.(sid, "gate");
      } else if (p2?.answers && typeof p2.answers === "object") {
        let teamConsent = false;
        let gateConsent = false;
        for (const [k, v] of Object.entries(p2.answers)) {
          if (!parseAskApproval({ [k]: v })) continue;
          if (String(k).startsWith("maid_team")) teamConsent = true;
          else gateConsent = true;
        }
        if (teamConsent) gateGuard.markAskApproved?.(sid, "team");
        if (gateConsent) gateGuard.markAskApproved?.(sid, "gate");
      }
    }
  }
}
