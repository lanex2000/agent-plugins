/**
 * 做什么:components/team-gate.js —— 开团门禁闸:切 duo/team 且未有近期 team 同意票时,confirm=true 记 warn 放行,否则硬拦
 * 入口:NAME、defaultMode、check、mount
 * 判据:node --check;test/guards.cases.mjs team-gate 用例全绿
 * 变更:2026-12-12[Neon小姐] 自 lib/guards/index.js 拆出为独立闸组件并按 {NAME, defaultMode, check, mount} 契约并入 buildChain
 * 2026-12-12: 拦截与告警附带单行可执行 fixHint(无全角句号)
 * ⚠ 踩过:仅切 standby=false 不属开团动作,不得拦截
 */
import { resolveSessionId } from "../../../_shared/core/session-id.mjs";
import * as gateGuard from "./gate-guard.js";

export const NAME = "team-gate";
export const defaultMode = "block";

export function check(exec) {
  if (exec._tool !== "maid_mode") return null;
  const wantMode = String(exec.arguments.mode || "").toLowerCase();
  if (wantMode !== "duo" && wantMode !== "team") return null;
  const sid = resolveSessionId(exec);
  if (gateGuard.hasRecentAsk(sid, "team")) return null;
  if (exec?.arguments?.confirm === true) {
    return {
      source: NAME,
      action: "warn",
      detail: "WARN_TEAM_CONFIRM_NO_ASK mode=" + wantMode,
      fixHint: '下次开团请先调 ask_user_question(id:"maid_team_confirm") 征得确认',
      logOnly: true,
    };
  }
  return {
    source: NAME,
    detail: "BLOCK_TEAM_NO_ASK mode=" + wantMode,
    message: "[工序闸·拦] 开团要先问过大人:请用 ask_user_question 提一个问题(id 以 maid_team 开头),选项含 yes,或获大人点名后带 confirm=true 再切 " + wantMode,
    fixHint: '先调 ask_user_question(id:"maid_team_confirm",options:["yes","no"]) 或获确认后带 confirm:true 重试 maid_mode(mode:"' + wantMode + '")',
  };
}

export function mount(chain, config = {}) {
  chain.push({
    name: NAME,
    defaultMode,
    enabled: config.enabled !== false,
    check,
  });
  return chain;
}
