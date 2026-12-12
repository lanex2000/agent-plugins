/**
 * 做什么:跨插件统一解析当前会话 id（兼容 _sessionId / agent.session.id / session.id / sessionId / 显式值 / 回退值 / 环境变量）
 * 入口:resolveSessionId
 * 判据:node --check；dsh-toolbox 与 maid-agent-team-dsh 共用同一优先级链，llm/stream 不漏 agent.session.id
 * 变更:2026-12-12[Neon小姐] 自 maid-agent-team-dsh/lib/core/session-id.js 上浮至 _shared/core/，补齐 _sessionId 及字符串/嵌套 sessionId 兼容
 * 2026-12-12: 候选值逐项 trim 取首个非空值；兼容 opts = null
 * ⚠ 踩过:llm/stream 曾漏取 options?.agent?.session?.id 导致轮次指纹与 tools/execute 落到不同会话键
 */
export function resolveSessionId(src, opts) {
  const { explicit = '', fallback = 'global', useEnv = false } = opts && typeof opts === 'object' ? opts : {};
  const agentSess = src?.agent?.session;
  const directSess = src?.session;
  const candidates = [
    explicit,
    src?._sessionId,
    typeof agentSess === 'string' ? agentSess : agentSess?.id,
    typeof agentSess === 'object' ? agentSess?.sessionId : null,
    typeof directSess === 'string' ? directSess : directSess?.id,
    typeof directSess === 'object' ? directSess?.sessionId : null,
    src?.sessionId,
    src?.agent?.sessionId,
    useEnv ? process.env.DSH_SESSION_ID : null,
  ];
  for (const cand of candidates) {
    if (cand == null) continue;
    const id = String(cand).trim();
    if (id) return id;
  }
  if (fallback == null) return null;
  return String(fallback).trim();
}
