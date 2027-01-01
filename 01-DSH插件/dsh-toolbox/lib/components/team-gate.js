/**
 * 做什么:components/team-gate.js —— 开团门禁闸:切 duo/team 必须持有提问工具签发的一次性 team 同意票,confirm=true 不可绕过
 * 入口:NAME、defaultMode、check、mount
 * 判据:node --check;test/guards.cases.mjs team-gate 用例全绿
 * 变更:2026-12-12(Gemini 4 Neon): 自 lib/guards/index.js 拆出为独立闸组件并按 {NAME, defaultMode, check, mount} 契约并入 buildChain;mode.trim() 防前后空白绕过
 *      2027-01-01(霰·素灰): 提示改指向单卡三规范选项;仅待命项只授L1,授权开工项才L2解锁;可写调用按模式仍需slots足够
 * ⚠ 踩过:仅切 standby=false 不属开团动作,不得拦截;confirm=true 曾被模型滥用绕过提问工具
 */
import { resolveSessionId } from "../../../_shared/core/session-id.mjs";
import { AUQ_TEAM_HOLD_LABEL, AUQ_TEAM_WORK_LABEL, AUQ_TEAM_NO_LABEL } from "../../../_shared/core/auq-match.mjs";
import * as gateGuard from "./gate-guard.js";

function teamCardHint(wantMode) {
  return '先调 ask_user_question(id:"maid_team_confirm") 出单卡规范选项「' + AUQ_TEAM_HOLD_LABEL + '」「' + AUQ_TEAM_WORK_LABEL + '」「' + AUQ_TEAM_NO_LABEL + '」;选「' + AUQ_TEAM_HOLD_LABEL + '」只授L1(待命),调 maid_mode(mode:"' + wantMode + '",confirm:true,standby:true)进团待命;选「' + AUQ_TEAM_WORK_LABEL + '」才授L2解锁,solo首次仍先standby:true进团,随即单独调maid_mode({standby:false})开工,无需再问;选「' + AUQ_TEAM_NO_LABEL + '」保持原状;可写调用按模式仍需slots足够';
}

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
      message: "[工序闸·拦] 开团要先问过大人：切到 " + wantMode + " 须先出一题单卡规范选项「" + AUQ_TEAM_HOLD_LABEL + "」「" + AUQ_TEAM_WORK_LABEL + "」「" + AUQ_TEAM_NO_LABEL + "」取得授权并带 confirm=true 核销团队票（本次未核销）",
      fixHint: teamCardHint(wantMode),
    };
  }
  if (gateGuard.consumeTicketForExec(exec, sid, "team")) {
    return null;
  }
  return {
    source: NAME,
    detail: "BLOCK_TEAM_NO_ASK mode=" + wantMode,
    message: "[工序闸·拦] 开团要先问过大人:统一调 ask_user_question(弹窗单选卡,id 以 maid_team 开头) 出规范选项「" + AUQ_TEAM_HOLD_LABEL + "」「" + AUQ_TEAM_WORK_LABEL + "」「" + AUQ_TEAM_NO_LABEL + "」,由大人按需选择并取得团队票后再带 confirm=true 切 " + wantMode + ",传 confirm=true 不可绕过",
    fixHint: teamCardHint(wantMode),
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
