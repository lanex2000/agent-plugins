/**
 * 做什么:anti-early-exit.js —— agent/turn-stopping防早退钩子(默认关闭;单turn最多agent.steer退回MAX_STEER次)
 * 入口:NAME、MAX_STEER、shouldSteer、registerAntiEarlyExit(ctx, options) → dispose
 * 判据:node --check本文件;默认enabled=false不挂ctx.on;开启后任务板仍有in_progress且未超上限才steer
 * 变更:2026-12-20(Gemini 4 Neon) 收敛:按agent/turn-stopping契约实现防早退钩子;使用randomUUID()与独立source.kind='plugin-anti-early-exit';先校验agent.steer存在再自增计数;兼容teamTasks.list()与teamTasks/agentTeams.listTasks()
 * ⚠ 踩过:钩子注册在ctx.on上,每(sessionId,turn)计数限2次防死循环;无in_progress项直接放行
 */
import { randomUUID } from 'node:crypto';

// === 常量与导出 ===
const NAME = 'anti-early-exit';
export { NAME }
export const MAX_STEER = 2;

/** 由 ctx 解析任务板服务(宿主 teamTasks / agentTeams 任一可用) */
// === 任务读取与消息 ===
async function readTasks(ctx, agent) {
  const svc = (k) => { try { return typeof ctx.get === 'function' ? ctx.get(k) : ctx[k]; } catch { return null; } };
  const tt = svc('teamTasks');
  if (tt && typeof tt.listTasks === 'function') {
    try { return (await tt.listTasks(agent)) || []; } catch { /* 可吞: 无团队板时按空处理 */ }
  }
  if (tt && typeof tt.list === 'function') {
    try { return (await tt.list()) || []; } catch { /* 可吞: 无团队板时按空处理 */ }
  }
  const at = svc('agentTeams');
  if (at && typeof at.listTasks === 'function') {
    try { return (await at.listTasks(agent)) || []; } catch { /* 可吞: 无团队板时按空处理 */ }
  }
  return [];
}

/** 构造一条可被 agent.steer 接收的 UserMessage(role=user,source.kind=plugin-anti-early-exit) */
function makeSteerMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'plugin-anti-early-exit' },
  };
}

/** 纯判定: 返回 {shouldSteer, msg} */
// === 续跑判定与挂载 ===
export function shouldSteer(tasks, { signal, steerCount = 0, maxSteer = MAX_STEER } = {}) {
  if (signal && signal.aborted) return { shouldSteer: false, msg: '' };
  if (!Array.isArray(tasks)) return { shouldSteer: false, msg: '' };
  const inProg = tasks.filter((t) => t && t.status === 'in_progress');
  if (!inProg.length) return { shouldSteer: false, msg: '' };
  if (steerCount >= maxSteer) return { shouldSteer: false, msg: '' };
  const ids = inProg.slice(0, 5).map((t) => t.id).join('、');
  return {
    shouldSteer: true,
    msg: '[anti-early-exit] 任务板仍有 ' + inProg.length + ' 项 in_progress(' + ids + '),请继续推进并在完成后收口,不要停在半途问要不要继续',
  };
}

/** 注册 turn-stopping 钩子; 默认关闭 */
export function registerAntiEarlyExit(ctx, options = {}) {
  if (options?.enabled !== true) return null;
  if (typeof ctx?.on !== 'function') return null;
  const maxSteer = Number.isFinite(Number(options.maxSteer)) ? Math.max(0, Math.trunc(Number(options.maxSteer))) : MAX_STEER;
  const counts = new Map();
  const keyOf = (agent, turn) => String(agent?.session?.id || agent?.id || 'global') + ':' + String(turn);
  const off = ctx.on('agent/turn-stopping', async ({ agent, turn, signal } = {}) => {
    try {
      const k = keyOf(agent, turn);
      const used = counts.get(k) || 0;
      const tasks = await readTasks(ctx, agent);
      const verdict = shouldSteer(tasks, { signal, steerCount: used, maxSteer });
      if (!verdict.shouldSteer) { if (used < maxSteer) counts.delete(k); return undefined; }
      if (typeof agent?.steer === 'function') {
        agent.steer(makeSteerMessage(verdict.msg));
        counts.delete(k);
        counts.set(k, used + 1);
        if (counts.size > 256) counts.delete(counts.keys().next().value);
      }
    } catch { /* 可吞: 钩子异常绝不打断主循环 */ }
    return undefined;
  });
  return () => {
    try { if (typeof off === 'function') off(); } catch { /* 可吞: 卸载失败不下抛 */ }
    counts.clear();
  };
}