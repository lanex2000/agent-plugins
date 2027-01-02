/**
 * 做什么:stats.js —— 只读聚合工具 session_event_stats:对单个会话的事件流按回合/步骤/token/字符/工具/闸拦截/同参重复做聚合(不改会话,不落盘)
 * 入口:NAME、TOOL_NAME、MAX_EVENTS、summarizeEvents、registerSessionEventStats
 * 判据:本地零检查(待CI);无服务→ok:false+reason 不抛;reasoning/text 字段抽样确认后取数,缺字段 null+note;gateBlocks 无宿主记录 null+note;toolErrors=ptc-dispatch isError;sameArgRepeats=键序归一 tool|args 第二次起算;snapshotEvents 限长 MAX_EVENTS 防卡死
 * 变更:2027-01-02(女仆1 霓·群青) 新增;数据源 sessions.get(sid)(先例 index.js resolveSessionObject) 或 context.agent.session;取不到服务不抛
 * ⚠ 踩过:宿主会话事件无显式闸拦截事件(只有 tool/ptc-dispatch content 文本含闸文案),故 gateBlocks=null 不猜;assistant/message.content 里 reasoning/text 为 {type,text} 块,缺块时 reasoningChars/textChars=null 不估
 */
import { defineTool } from '../core/define-tool.js';
import { resolveSessionId } from '../../../_shared/core/session-id.mjs';

export const NAME = 'session_event_stats';
export const TOOL_NAME = 'session_event_stats';
export const MAX_EVENTS = 5000;

function stableJson(v, seen = new WeakSet()) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (seen.has(v)) return '"[Circular]"';
  seen.add(v);
  try {
    if (Array.isArray(v)) return '[' + v.map((x) => stableJson(x, seen)).join(',') + ']';
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stableJson(v[k], seen)).join(',') + '}';
  } finally { seen.delete(v); }
}

/** 纯函数:对事件数组做聚合;返回值字段与工具契约一致 */
export function summarizeEvents(events = []) {
  let turns = 0, steps = 0;
  const tokens = { prompt: 0, cacheRead: 0, completion: 0, cacheWrite: 0 };
  let usageMsgs = 0, missingUsage = 0;
  let reasoningChars = 0, textChars = 0, hasReasoningField = false, hasTextField = false;
  let toolCalls = 0, toolErrors = 0;
  const seen = new Set();
  let sameArgRepeats = 0;
  for (const e of events) {
    if (!e || typeof e !== 'object') continue;
    const t = e.type;
    if (t === 'turn/start') turns += 1;
    else if (t === 'step/start') steps += 1;
    else if (t === 'assistant/message') {
      usageMsgs += 1;
      const u = e.data?.usage;
      if (u && typeof u === 'object') { tokens.prompt += Number(u.inputTokens || 0); tokens.cacheRead += Number(u.cacheReadTokens || 0); tokens.completion += Number(u.outputTokens || 0); tokens.cacheWrite += Number(u.cacheWriteTokens || 0); }
      else missingUsage += 1;
      const content = e.data?.message?.content;
      if (Array.isArray(content)) {
        for (const c of content) {
          if (!c || typeof c !== 'object') continue;
          if (c.type === 'reasoning' && typeof c.text === 'string') { hasReasoningField = true; reasoningChars += c.text.length; }
          else if (c.type === 'text' && typeof c.text === 'string') { hasTextField = true; textChars += c.text.length; }
        }
      }
    } else if (t === 'tool/ptc-dispatch') {
      toolCalls += 1;
      if (e.data?.isError === true) toolErrors += 1;
      const key = String(e.data?.name || '?') + '|' + stableJson(e.data?.arguments || {});
      if (seen.has(key)) sameArgRepeats += 1; else seen.add(key);
    }
  }
  const notes = [];
  if (missingUsage > 0) notes.push('assistant/message 共' + usageMsgs + '条,其中' + missingUsage + '条缺usage(未计入tokens)');
  if (!hasReasoningField) reasoningChars = null;
  if (!hasTextField) textChars = null;
  if (reasoningChars === null || textChars === null) notes.push('assistant/message无reasoning/text正文字段,不估');
  notes.push('gateBlocks=null:宿主会话事件无闸拦截记录(闸拦截只在tool/ptc-dispatch文本内容里,未按文本猜)');
  notes.push('toolErrors=ptc-dispatch isError=true 计数;sameArgRepeats=键序归一tool|arguments第二次起算');
  return { turns, steps, tokens, reasoningChars, textChars, toolCalls, toolErrors, gateBlocks: null, sameArgRepeats, note: notes.join('; ') };
}

/** 取会话对象:先查 context.agent.session/context.session,再 sessions.get(sid) */
function findSession(ctx, getSvc, context, sid) {
  const cands = [context?.agent?.session, context?.session, context?.scope?.session];
  for (const c of cands) if (c && typeof c === 'object' && String(c.id || '') === sid) return c;
  const svc = getSvc(ctx, 'sessions');
  return svc && typeof svc.get === 'function' ? (svc.get(sid) || null) : null;
}

/** 从会话对象读事件(限长 MAX_EVENTS,防大会话卡死): 只认宿主真实接口 snapshotEvents/eventAt, 读不到或形状不符返 ok:false+reason */
function readEvents(session) {
  if (typeof session.snapshotEvents === 'function') {
    const ev = session.snapshotEvents(0, MAX_EVENTS);
    if (!Array.isArray(ev)) return { ok: false, reason: 'session.snapshotEvents 返回非数组' };
    return { ok: true, events: ev, truncated: ev.length >= MAX_EVENTS };
  }
  if (typeof session.eventAt === 'function') {
    const out = [];
    for (let i = 0; i < MAX_EVENTS; i += 1) { const e = session.eventAt(i); if (!e) break; out.push(e); }
    return { ok: true, events: out, truncated: out.length >= MAX_EVENTS };
  }
  return { ok: false, reason: '会话对象无 snapshotEvents/eventAt 读事件接口' };
}
const OUT = {
  schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true }, sessionId: { type: 'string' }, turns: { type: 'number' }, steps: { type: 'number' }, tokens: { type: 'object' }, toolCalls: { type: 'number' }, toolErrors: { type: 'number' }, sameArgRepeats: { type: 'number' }, note: { type: 'string' }, reason: { type: 'string' } } },
  render: (_a, v) => [{ type: 'text', text: v.ok ? ('session_event_stats｜' + v.sessionId + '｜turns=' + v.turns + ' steps=' + v.steps + ' toolCalls=' + v.toolCalls + ' toolErrors=' + v.toolErrors + ' sameArgRepeats=' + v.sameArgRepeats + ' reasoningChars=' + String(v.reasoningChars) + ' textChars=' + String(v.textChars) + ' gateBlocks=' + String(v.gateBlocks) + ' tokens=' + JSON.stringify(v.tokens) + (v.note ? '｜note=' + v.note : '')) : ('session_event_stats 失败: ' + v.reason) }],
};

/** 注册只读工具 session_event_stats;返回 disposer 供 ctx.effect 清理 */
export function registerSessionEventStats(ctx, deps) {
  const getSvc = deps.getSvc;
  return ctx.tools.register(defineTool({
    name: TOOL_NAME,
    description: '只读聚合统计:按 sessionId(缺省当前会话)汇总 turns/steps/tokens四列(prompt/cacheRead/completion/cacheWrite)/reasoningChars/textChars/toolCalls/toolErrors/gateBlocks/sameArgRepeats;不落盘不改会话;gateBlocks无宿主记录返null,reasoning/text缺字段返null不估',
    parameters: {
      sessionId: { type: 'string', description: '目标会话 id;缺省当前会话' },
    },
    output: OUT,
    execute(args = {}, context) {
      const sid = String(args?.sessionId || resolveSessionId(context, { fallback: '' }) || '').trim();
      if (!sid) return Promise.resolve({ ok: false, sessionId: '', reason: '缺sessionId且拿不到当前会话id' });
      const session = findSession(ctx, getSvc, context, sid);
      if (!session) return Promise.resolve({ ok: false, sessionId: sid, reason: 'sessions服务不可用或会话不存在' });
      const r = readEvents(session);
      if (!r.ok) return Promise.resolve({ ok: false, sessionId: sid, reason: r.reason });
      const s = summarizeEvents(r.events);
      const note = (s.note ? s.note + '; ' : '') + (r.truncated ? ('事件超过' + MAX_EVENTS + '条,只统计前' + MAX_EVENTS + '条') : '');
      return Promise.resolve({ ok: true, sessionId: sid, turns: s.turns, steps: s.steps, tokens: s.tokens, reasoningChars: s.reasoningChars, textChars: s.textChars, toolCalls: s.toolCalls, toolErrors: s.toolErrors, gateBlocks: s.gateBlocks, sameArgRepeats: s.sameArgRepeats, note });
    },
  }));
}
