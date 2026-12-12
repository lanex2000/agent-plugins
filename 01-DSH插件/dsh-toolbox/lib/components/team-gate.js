/**
 * 做什么:components/team-gate.js —— 开团门禁闸:切 duo/team 必须持有提问工具签发的一次性 team 同意票,confirm=true 不可绕过
 * 入口:NAME、defaultMode、check、mount
 * 判据:node --check;test/guards.cases.mjs team-gate 用例全绿
 * 变更:2026-12-12[Neon小姐] 自 lib/guards/index.js 拆出为独立闸组件并按 {NAME, defaultMode, check, mount} 契约并入 buildChain
 * 2026-12-12[Neon小姐]: 彻底移除 confirm=true 绕过后门,改为一次性消费 team 提问票(支持 maid_ask 与 ask_user_question)
 * ⚠ 踩过:仅切 standby=false 不属开团动作,不得拦截;confirm=true 曾被模型滥用绕过提问工具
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
  if (gateGuard.consumeAskApproved(sid, "team")) return null;
  return {
    source: NAME,
    detail: "BLOCK_TEAM_NO_ASK mode=" + wantMode,
    message: "[工序闸·拦] 开团要先问过大人:必须先用 maid_ask(dedupeKey/题id 以 maid_team 开头) 或 ask_user_question(id 以 maid_team 开头) 征得大人同意并回填,传 confirm=true 不可绕过",
    fixHint: '先调 maid_ask(action:"open",dedupeKey:"maid_team_confirm",questions:[{id:"maid_team_confirm",kind:"approval",title:"是否开团"}]) 等大人回复同意后再切 ' + wantMode,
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
