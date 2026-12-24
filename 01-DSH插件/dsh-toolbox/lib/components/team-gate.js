/**
 * 做什么:components/team-gate.js —— 开团门禁闸:切 duo/team 必须持有提问工具签发的一次性 team 同意票,confirm=true 不可绕过
 * 入口:NAME、defaultMode、check、mount
 * 判据:node --check;test/guards.cases.mjs team-gate 用例全绿
 * 变更:2026-12-12(Gemini 4 Neon): 自 lib/guards/index.js 拆出为独立闸组件并按 {NAME, defaultMode, check, mount} 契约并入 buildChain;mode.trim() 防前后空白绕过
 * ⚠ 踩过:仅切 standby=false 不属开团动作,不得拦截;confirm=true 曾被模型滥用绕过提问工具
 */
import { resolveSessionId } from "../../../_shared/core/session-id.mjs";
import * as gateGuard from "./gate-guard.js";

export const NAME = "team-gate";
export const defaultMode = "block";

export function check(exec) {
  if (exec._tool !== "maid_mode") return null;
  const wantMode = String(exec.arguments.mode || "").trim().toLowerCase();
  if (wantMode !== "duo" && wantMode !== "team") return null;
  const sid = resolveSessionId(exec);
  // 大人明确授权「放手推进」的会话态下全程直通, 不再中途反复要求 confirm/弹窗
  if (gateGuard.isAutonomous(sid)) {
    return null;
  }
  if (exec.arguments.confirm !== true) {
    return {
      source: NAME,
      detail: "BLOCK_TEAM_CONFIRM_REQUIRED mode=" + wantMode,
      message: "[工序闸·拦] 开团要先问过大人：切到 " + wantMode + " 须带 confirm=true 才算授权（本次未核销团队同意票）",
      fixHint: '先调 ask_user_question(id:"maid_team_confirm") 请大人点选同意, 再调 maid_mode(mode:"' + wantMode + '",confirm:true)',
    };
  }
  if (gateGuard.consumeTicketForExec(exec, sid, "team")) {
    return null;
  }
  return {
    source: NAME,
    detail: "BLOCK_TEAM_NO_ASK mode=" + wantMode,
    message: "[工序闸·拦] 开团要先问过大人:统一调 ask_user_question(弹窗点选卡片,建议 id 以 maid_team 开头) 请大人点选同意后再带 confirm=true 切 " + wantMode + ",传 confirm=true 不可绕过",
    fixHint: '先调 ask_user_question(id:"maid_team_confirm") 请大人点选同意, 再调 maid_mode(mode:"' + wantMode + '",confirm:true)',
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
