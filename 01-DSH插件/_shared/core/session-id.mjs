/**
 * 做什么:跨插件统一解析当前会话 id（兼容 _sessionId / agent.session.id / session.id / sessionId / 显式值 / 回退值 / 环境变量）
 * 入口:resolveSessionId
 * 判据:node --check；dsh-toolbox 与 maid-agent-team-dsh 共用同一优先级链，llm/stream 不漏 agent.session.id
 * 变更:2026-12-12[Neon小姐] 自 maid-agent-team-dsh/lib/core/session-id.js 上浮至 _shared/core/，补齐 _sessionId 及字符串/嵌套 sessionId 兼容
 * ⚠ 踩过:llm/stream 曾漏取 options?.agent?.session?.id 导致轮次指纹与 tools/execute 落到不同会话键
 */
export function resolveSessionId(src, { explicit = '', fallback = 'global', useEnv = false } = {}) {
  const agentSession = typeof src?.agent?.session === 'string'
    ? src.agent.session
    : (src?.agent?.session?.id || src?.agent?.session?.sessionId);
  const directSession = typeof src?.session === 'string'
    ? src.session
    : (src?.session?.id || src?.session?.sessionId);
  const raw = explicit
    || src?._sessionId
    || agentSession
    || directSession
    || src?.sessionId
    || src?.agent?.sessionId
    || (useEnv ? process.env.DSH_SESSION_ID : '')
    || '';
  const id = String(raw).trim();
  if (id) return id;
  if (fallback == null) return null;
  return String(fallback).trim();
}
