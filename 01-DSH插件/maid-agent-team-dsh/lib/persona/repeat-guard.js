/**
 * 做什么:女仆长文风避重注入——从近6条助手可见回话抽开头/收尾/动作套路词，下轮在末条真实user消息尾部注入≤160字『勿重演』块(只改本次请求尾部，不动system/前缀)。
 * 入口:name、buildRepeatBlock、injectRepeatBlock、mountRepeatGuard、default
 * 判据:node --check；同一用户轮缓存冻结不因工具循环重算；注入块无没X禁词且≤160字；异常只warn并原样next。
 * 变更:2027-01-02(DeepSeek): 新增；复用maid-lore的llm/stream末条真实user尾部注入路线与findLastRealUser口径，按会话+末条user+指纹缓存同轮块保KV前缀缓存。
 * 踩过:不可改system/前缀或追加新消息；同轮若重算会破工具循环前缀缓存；块内不能引用没X禁词防反向复读。
 */
import { createHash } from 'node:crypto';
import { resolveSessionId, resolveParentSessionId } from '../../../_shared/core/session-id.mjs';
import { DEFENSIVE_PHRASES } from '../../../_shared/core/defensive-phrases.mjs';

export const name = 'dsh-repeat-guard';

const START_MARK = '[文风避重·近6条助手回话勿重演]';
const END_MARK = '[/文风避重]';
const MAX_BLOCK_CHARS = 160;
const MAX_REPLIES = 6;
const MAX_SCAN = 60;
const MAX_CACHE = 32;
const MAX_OPEN = 3;
const MAX_CLOSE = 3;
const MAX_ACT = 4;
const OPEN_CHARS = 6;
const CLOSE_CHARS = 7;
const ACT_CHARS = 6;
const DEFENSIVE_RE = new RegExp(DEFENSIVE_PHRASES.join('|') || '(?!)');
const PATTERN_WORDS = ['拿你没办法', '坏心眼', '真会折腾人', '轻颤', '声音软下来', '按住', '别开脸', '耳根热', '气息乱了', '气息乱'];
const defaultCache = new Map();

function charLen(s) { return [...String(s)].length; }
function cutChars(s, n) { const a = [...String(s)]; return a.length > n ? a.slice(0, n).join('') : a.join(''); }

function textOfMessage(m) {
  if (!m) return '';
  const c = m.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n');
  }
  return '';
}

function isToolBlockType(type) {
  const t = String(type || '').toLowerCase();
  return t === 'tool_use' || t === 'tool_call' || t === 'toolcall' || t === 'tool-call' || t === 'tool-use'
    || t === 'function_call' || t === 'function-call' || t === 'tool_result' || t === 'tool-result';
}

function hasToolBlocks(m) {
  const c = m?.content;
  if (Array.isArray(c) && c.some((b) => isToolBlockType(b?.type))) return true;
  for (const k of ['tool_calls', 'toolCalls', 'functionCalls', 'function_calls', 'toolUses', 'tool_uses']) {
    if (Array.isArray(m?.[k]) && m[k].length > 0) return true;
  }
  const stop = String(m?.stop_reason ?? m?.stopReason ?? m?.finish_reason ?? m?.finishReason ?? '').toLowerCase();
  return /tool_use|tool_calls|tool-call|function_call|function-call/.test(stop);
}

function isToolResultOnlyUserMsg(m) {
  const c = m?.content;
  if (!Array.isArray(c) || c.length === 0) return false;
  let hasText = false;
  let hasTool = false;
  for (const b of c) {
    if (!b) continue;
    if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) hasText = true;
    else if (isToolBlockType(b.type)) hasTool = true;
  }
  return hasTool && !hasText;
}

function findLastRealUserIndex(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    if (isToolResultOnlyUserMsg(m)) continue;
    if (m.source && typeof m.source === 'object' && m.source.kind && m.source.kind !== 'user') continue;
    if (!textOfMessage(m).trim()) continue;
    return i;
  }
  return -1;
}

function stripActions(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/[（(【][^（）()【】]{0,120}[）)】]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripQuoteEdges(s) {
  return String(s || '').replace(/^[\s「」『』“”"'`]+/, '').replace(/[\s「」『』“”"'`]+$/, '').trim();
}

function splitPlainClauses(text) {
  const plain = stripActions(text);
  return plain
    .split(/[，,。！？!?；;\n]/)
    .map((s) => stripQuoteEdges(s))
    .filter(Boolean);
}

function extractActionChunks(text) {
  const out = [];
  const re = /[（(【]([^（）()【】]{1,120})[）)】]/g;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    for (const raw of String(m[1]).split(/[，,、；;]/)) {
      let s = raw.trim().replace(/^(?:她|他|我|你|女仆长|大人)\s*/, '');
      if (!s) continue;
      s = cutChars(s, ACT_CHARS);
      if (s && !/没/.test(s) && !DEFENSIVE_RE.test(s)) out.push(s);
    }
  }
  return out;
}

function topKeys(countMap, lastMap, limit) {
  return [...countMap.entries()]
    .sort((a, b) => (b[1] - a[1]) || ((lastMap.get(b[0]) || 0) - (lastMap.get(a[0]) || 0)))
    .slice(0, limit)
    .map(([k]) => k);
}

function renderBlock(opens, closes, acts) {
  const lines = [START_MARK];
  if (opens.length) lines.push('开头：' + opens.join('｜'));
  if (closes.length) lines.push('收尾：' + closes.join('｜'));
  if (acts.length) lines.push('动作词：' + acts.join('、'));
  lines.push('本轮换新开头/收尾/动作词，自然回复；本块只读勿复述。');
  lines.push(END_MARK);
  return lines.join('\n');
}

export function buildRepeatBlock(messages, config = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  const maxReplies = Math.max(1, Math.min(12, Number(config?.maxReplies) || MAX_REPLIES));
  const replies = [];
  let scanned = 0;
  for (let i = messages.length - 1; i >= 0 && scanned < MAX_SCAN && replies.length < maxReplies; i -= 1) {
    scanned += 1;
    const m = messages[i];
    if (!m || m.role !== 'assistant') continue;
    if (hasToolBlocks(m)) continue;
    const txt = textOfMessage(m).replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    if (!txt) continue;
    replies.push(txt);
  }
  if (!replies.length) return '';
  replies.reverse();
  const openCount = new Map(); const closeCount = new Map(); const actCount = new Map();
  const openLast = new Map(); const closeLast = new Map(); const actLast = new Map();
  replies.forEach((txt, idx) => {
    const parts = splitPlainClauses(txt);
    if (parts.length) {
      const o = cutChars(parts[0], OPEN_CHARS);
      if (o && !/没/.test(o) && !DEFENSIVE_RE.test(o)) {
        openCount.set(o, (openCount.get(o) || 0) + 1); openLast.set(o, idx);
      }
      const c = cutChars(parts[parts.length - 1], CLOSE_CHARS);
      if (c && !/没/.test(c) && !DEFENSIVE_RE.test(c)) {
        closeCount.set(c, (closeCount.get(c) || 0) + 1); closeLast.set(c, idx);
      }
    }
    const seen = new Set();
    for (const chunk of extractActionChunks(txt)) seen.add(chunk);
    for (const w of PATTERN_WORDS) {
      if (/没/.test(w) || DEFENSIVE_RE.test(w)) continue;
      if (txt.includes(w)) seen.add(w);
    }
    for (const item of seen) {
      actCount.set(item, (actCount.get(item) || 0) + 1); actLast.set(item, idx);
    }
  });
  const opens = topKeys(openCount, openLast, MAX_OPEN);
  const closes = topKeys(closeCount, closeLast, MAX_CLOSE);
  const acts = topKeys(actCount, actLast, MAX_ACT).map((w) => {
    const n = actCount.get(w) || 1;
    return n > 1 ? w + '×' + n : w;
  });
  if (!opens.length && !closes.length && !acts.length) return '';
  let block = renderBlock(opens, closes, acts);
  while (charLen(block) > MAX_BLOCK_CHARS && (acts.length || closes.length || opens.length)) {
    if (acts.length) acts.pop();
    else if (closes.length) closes.pop();
    else opens.pop();
    if (!opens.length && !closes.length && !acts.length) return '';
    block = renderBlock(opens, closes, acts);
  }
  if (charLen(block) > MAX_BLOCK_CHARS) return '';
  if (/没/.test(block) || DEFENSIVE_RE.test(block)) return '';
  return block;
}

function turnKey(sid, idx, msg, text) {
  const id = String(msg?.id ?? msg?.messageId ?? msg?.uuid ?? msg?.seq ?? msg?.timestamp ?? msg?.createdAt ?? '').trim();
  return sid + '|' + idx + '|' + id + '|' + createHash('sha256').update(String(text || '')).digest('hex').slice(0, 12);
}

function injectWithCache(options, config, cache) {
  const msgs = options && Array.isArray(options.messages) ? options.messages : null;
  if (!msgs || msgs.length === 0) return false;
  if (options?.isMaidSubagent === true || options?.isSubagent === true || options?.agent?.isSubagent === true) return false;
  let parent = null;
  try { parent = resolveParentSessionId(options); } catch { parent = null; }
  if (parent) return false;
  const idx = findLastRealUserIndex(msgs);
  if (idx < 0) return false;
  const lastMsg = msgs[idx];
  const userText = textOfMessage(lastMsg);
  if (!userText || userText.includes(START_MARK)) return false;
  let sid = 'global';
  try { sid = String(resolveSessionId(options, { fallback: 'global' }) || 'global'); } catch { sid = 'global'; }
  const key = turnKey(sid, idx, lastMsg, userText);
  let block = cache.get(key);
  if (block === undefined) {
    block = String(buildRepeatBlock(msgs, config) || '');
    cache.set(key, block);
    if (cache.size > MAX_CACHE) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }
  if (!block) return false;
  let updated;
  if (typeof lastMsg.content === 'string') {
    updated = { ...lastMsg, content: `${lastMsg.content}\n\n${block}` };
  } else if (Array.isArray(lastMsg.content)) {
    updated = { ...lastMsg, content: [...lastMsg.content, { type: 'text', text: block }] };
  } else {
    return false;
  }
  const nextMsgs = msgs.slice();
  nextMsgs[idx] = updated;
  try { options.messages = nextMsgs; }
  catch { try { msgs[idx] = updated; } catch { return false; } }
  return true;
}

export function injectRepeatBlock(options, config = {}, cache = defaultCache) {
  return injectWithCache(options, config, cache);
}

export function mountRepeatGuard(ctx, config = {}) {
  const enabled = config !== false && !(config && config.enabled === false) && process.env.DSH_REPEAT_GUARD_OFF !== '1';
  if (!enabled) return { enabled: false, reason: 'disabled' };
  if (!ctx || typeof ctx.on !== 'function') return { enabled: false, reason: 'no-on' };
  const logger = config?.logger ?? ctx?.logger ?? console;
  const cache = new Map();
  const wrap = (options, next) => {
    try {
      injectWithCache(options, config, cache);
    } catch (err) {
      try { logger.warn?.('[maid-repeat-guard] 跳过：' + (err instanceof Error ? err.message : String(err))); } catch { /* 可吞:日志失败不影响流 */ }
    }
    return typeof next === 'function' ? next() : undefined;
  };
  let off = null;
  try {
    off = ctx.on('llm/stream', wrap);
  } catch (err) {
    try { logger.warn?.('[maid-repeat-guard] 未挂：' + (err instanceof Error ? err.message : String(err))); } catch { /* 可吞:日志失败不影响挂载 */ }
    return { enabled: false, reason: 'on-failed' };
  }
  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => () => {
        cache.clear();
        if (typeof off === 'function') off();
      }, 'maid-agent-team-dsh: repeat-guard llm/stream hook');
    } catch (err) {
      try { logger.warn?.('[maid-repeat-guard] cleanup未挂：' + (err instanceof Error ? err.message : String(err))); } catch { /* 可吞:日志失败不影响挂载 */ }
    }
  }
  return { enabled: true, dispose: off };
}

export default { name, buildRepeatBlock, injectRepeatBlock, mountRepeatGuard };
