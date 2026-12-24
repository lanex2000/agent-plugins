/**
 * 做什么:dsh-toolbox/inbox —— 外部入站口(MCP over HTTP)
 * 入口:name、inject、apply
 * 判据:node --check本文件;去重带TTL、水合跳过未接受项、prompt带超时、回执关联requestId、超MAX_BODY返413、ctx.effect完整卸载
 * 变更:2026-12-17(Gemini 4 Neon): sendKey 60s TTL、水合过滤 accepted===false、ctl.prompt 超时保护(延迟到 Promise 链防同步异常泄漏)、requestId 关联(中间过渡 assistant/message 标 interim 不提前消费);四条浏览器硬拦截(Host/Origin/仅 POST mcp/Content-Type)、无 token 默认 503 并复用 safeResolveToken 缓存、413 关连接;listSessions 合并 ctl.list 与 seenSessions(live/seen);ctx.effect 完整卸载并 closeAllConnections
 * ⚠ 踩过:无TTL去重会让隔几分钟重发同指令被永久吞掉;req.destroy不置中止标志会继续触发end回400
 */
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { DATA_DIR, SEND_LOG, REPLY_LOG, sendKey, appendJsonl, readJsonl, makeReplyBuffer } from './inbox-store.js';
import { resolveToken, tokenMatches } from './inbox-auth.js';

export const name = 'dsh-inbox';
export const inject = [];

// === 服务常量与限额 ===
const SERVER_INFO = { name: 'dsh-inbox', version: '0.2.0' };
const MAX_BODY = 1024 * 1024;
const DEFAULT_DEDUP_TTL_MS = 60_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 30_000;
const MAX_PENDING_REQUESTS_PER_SESSION = 32;
const MAX_SENT_KEYS = 1024;

// === 消息提取与超时工具 ===
function extractMessageText(message) {
  if (!message) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n');
}

/** 判定assistant/message是否为调工具前的中间过渡:带tool_use/函数调用块或stop_reason=tool_use;中间过渡不消费requestId */
function isToolTransitionMessage(event, message) {
  const data = event?.data && typeof event.data === 'object' ? event.data : {};
  const msg = message && typeof message === 'object' ? message : {};
  const content = Array.isArray(msg.content) ? msg.content : (Array.isArray(data.content) ? data.content : []);
  for (const b of content) {
    const t = String(b?.type || '').toLowerCase();
    if (t === 'tool_use' || t === 'tool_call' || t === 'toolcall' || t === 'tool-use' || t === 'function_call') return true;
  }
  for (const holder of [msg, data]) {
    for (const k of ['tool_calls', 'toolCalls', 'functionCalls', 'toolUses']) {
      if (Array.isArray(holder?.[k]) && holder[k].length > 0) return true;
    }
  }
  const stop = String(msg.stop_reason ?? msg.stopReason ?? msg.finish_reason ?? msg.finishReason ?? data.stopReason ?? data.stop_reason ?? data.finishReason ?? data.finish_reason ?? '').toLowerCase();
  return /tool_use|tool_calls|tool-call|function_call/.test(stop);
}

function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(label + ' 超时(' + ms + 'ms)');
      err.code = 'INBOX_TIMEOUT';
      reject(err);
    }, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

// === 插件挂载与HTTP服务 ===
export function apply(ctx, config = {}) {
  const enabled = config?.enabled !== false && process.env.DSH_INBOX_DISABLED !== '1';
  const logger = ctx?.logger ?? console;
  if (!enabled) {
    logger.info?.('[dsh-inbox] 已关闭');
    return;
  }
  const DEFAULT_PORT = 8799;
  const rawPort = Number(config?.port);
  const port = Number.isSafeInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : DEFAULT_PORT;
  if (config?.port !== undefined && port !== rawPort) {
    logger.warn?.('[dsh-inbox] 非法 port 配置(' + String(config.port) + '),回退默认 ' + DEFAULT_PORT);
  }
  const rawDedupTtlMs = Number(config?.dedupTtlMs);
  const dedupTtlMs = Number.isFinite(rawDedupTtlMs) && rawDedupTtlMs > 0 ? rawDedupTtlMs : DEFAULT_DEDUP_TTL_MS;
  const rawPromptTimeoutMs = Number(config?.promptTimeoutMs);
  const promptTimeoutMs = Number.isFinite(rawPromptTimeoutMs) && rawPromptTimeoutMs > 0 ? rawPromptTimeoutMs : DEFAULT_PROMPT_TIMEOUT_MS;
  const fixedSessionId = typeof config?.sessionId === 'string' ? config.sessionId.trim() : '';
  const replies = makeReplyBuffer(50);
  // 按 sessionId 维护有界 FIFO 队列(每会话上限32条),防止并发 queue 投递回执串台
  const pendingRequestsBySession = new Map();
  // 经 session/event 或 replies/sends 见过的活跃会话(ctl.list 可能漏报桌面端未登记会话)
  const seenSessions = new Map();
  const MAX_SEEN_SESSIONS = 128;
  function noteSeenSession(sessionId, meta = {}) {
    const id = String(sessionId ?? '').trim();
    if (!id || id === '?') return;
    const prev = seenSessions.get(id) || {};
    const title = String(meta.title ?? prev.title ?? '').trim();
    const updatedAt = meta.updatedAt ? String(meta.updatedAt) : (prev.updatedAt || String(meta.at || new Date().toISOString()));
    seenSessions.delete(id);
    seenSessions.set(id, { id, title, updatedAt });
    while (seenSessions.size > MAX_SEEN_SESSIONS) {
      const oldest = seenSessions.keys().next().value;
      if (oldest === undefined) break;
      seenSessions.delete(oldest);
    }
  }
  const PENDING_TTL_MS = 10 * 60 * 1000;
  function prunePendingQueue(q, now = Date.now()) {
    let i = 0;
    while (i < q.length) {
      const it = q[i];
      if (it && typeof it === 'object' && Number.isFinite(it.ts) && now - it.ts > PENDING_TTL_MS) {
        q.splice(i, 1);
      } else {
        i += 1;
      }
    }
  }
  function enqueuePendingRequest(sessionId, requestId, mode = 'queue', ts = Date.now()) {
    const sid = String(sessionId);
    let q = pendingRequestsBySession.get(sid);
    if (!q) {
      q = [];
      pendingRequestsBySession.set(sid, q);
    } else {
      prunePendingQueue(q, ts);
      pendingRequestsBySession.delete(sid);
      pendingRequestsBySession.set(sid, q);
    }
    const item = { id: requestId, ts, mode };
    if (mode === 'steer') q.unshift(item);
    else q.push(item);
    if (q.length > MAX_PENDING_REQUESTS_PER_SESSION) {
      if (mode === 'steer') q.length = MAX_PENDING_REQUESTS_PER_SESSION;
      else q.splice(0, q.length - MAX_PENDING_REQUESTS_PER_SESSION);
    }
  }
  function removePendingRequest(sessionId, requestId) {
    const sid = String(sessionId);
    const q = pendingRequestsBySession.get(sid);
    if (!q || !q.length) return;
    const idx = q.findIndex((it) => (typeof it === 'string' ? it : it.id) === requestId);
    if (idx >= 0) q.splice(idx, 1);
    if (q.length === 0) pendingRequestsBySession.delete(sid);
  }
  function dequeuePendingRequest(sessionId, explicitRequestId, replyTs = Date.now()) {
    const sid = String(sessionId);
    if (explicitRequestId) {
      removePendingRequest(sid, explicitRequestId);
      return explicitRequestId;
    }
    const q = pendingRequestsBySession.get(sid);
    if (!q || q.length === 0) return null;
    prunePendingQueue(q, replyTs);
    if (q.length === 0) { pendingRequestsBySession.delete(sid); return null; }
    const idx = q.findIndex((it) => (typeof it === 'string' ? true : replyTs >= (it.ts - 50)));
    if (idx < 0) return null;
    const [hit] = q.splice(idx, 1);
    if (q.length === 0) pendingRequestsBySession.delete(sid);
    return typeof hit === 'string' ? hit : hit.id;
  }

  // 盘→内存水合:跳过accepted===false与已过TTL的记录
  const sentByKey = new Map();
  function setSentKey(key, val) {
    sentByKey.delete(key);
    sentByKey.set(key, val);
    while (sentByKey.size > MAX_SENT_KEYS) {
      const oldest = sentByKey.keys().next().value;
      if (oldest === undefined) break;
      sentByKey.delete(oldest);
    }
  }
  const sweepTimer = setInterval(() => {
    const t = Date.now();
    for (const [k, v] of sentByKey) if (t - (v?.ts || 0) > dedupTtlMs) sentByKey.delete(k);
    const overflow = pendingRequestsBySession.size - 200;
    if (overflow > 0) {
      let i = 0;
      for (const k of pendingRequestsBySession.keys()) {
        if (i >= overflow) break;
        pendingRequestsBySession.delete(k);
        i += 1;
      }
    }
  }, Math.max(60000, dedupTtlMs));
  if (typeof sweepTimer.unref === 'function') sweepTimer.unref();
  const now = Date.now();
  const sendStore = readJsonl(SEND_LOG);
  for (const row of sendStore.rows) {
    if (!row || !row.key || row.accepted === false) continue;
    const ts = Date.parse(row.at || 0) || 0;
    if (now - ts > dedupTtlMs) continue;
    setSentKey(row.key, { ...row, ts });
  }
  const replyStore = readJsonl(REPLY_LOG);
  for (const row of replyStore.rows.slice(-200)) {
    replies.push(row);
    if (row?.sessionId) noteSeenSession(row.sessionId, { at: row.at, updatedAt: row.at });
  }
  if (sendStore.bad || replyStore.bad) logger.warn?.('[dsh-inbox] 盘上有坏行:sends=' + sendStore.bad + ' replies=' + replyStore.bad);
  logger.info?.('[dsh-inbox] 落盘目录 ' + DATA_DIR + '｜有效去重 ' + sentByKey.size + ' 条｜回执缓存 ' + replyStore.rows.length + ' 条');

  // token读不动按阻断计并留痕，绝不打崩进程或裸奔放行
  function safeResolveToken() {
    try {
      return resolveToken();
    } catch (e) {
      logger.warn?.('[dsh-inbox] token 读取失败:' + String(e?.message ?? e));
      return { token: '', source: 'error' };
    }
  }
  let auth = safeResolveToken();
  if (auth.token) logger.info?.('[dsh-inbox] auth=on source=' + auth.source);
  else {
    logger.warn?.('[dsh-inbox] auth=blocked reason=no_token'
      + (process.env.DSH_INBOX_ALLOW_NO_TOKEN === '1' ? ' allow_no_token=1' : ''));
  }

  function getController() {
    try {
      return ctx.get?.('sessionController') ?? ctx.sessionController ?? null;
    } catch {
      return null;
    }
  }

  function listSessionRows(list) {
    if (Array.isArray(list)) return list;
    if (list && Array.isArray(list.sessions)) return list.sessions;
    if (list && Array.isArray(list.rows)) return list.rows;
    return [];
  }

  function pickSessionId(row) {
    return row?.id ?? row?.sessionId ?? row?.header?.id ?? row?.session?.id ?? null;
  }

  async function pickSession(requested) {
    const ctl = getController();
    if (!ctl) throw new Error('sessionController 不可用(插件没拿到服务)');
    if (requested) return requested;
    if (fixedSessionId) return fixedSessionId;
    let rows = [];
    try {
      const list = await withTimeout(Promise.resolve(ctl.list()), promptTimeoutMs, 'ctl.list');
      rows = listSessionRows(list);
    } catch { /* 可吞:ctl.list失败或超时时回退seenSessions */ }
    if (rows.length === 0 && seenSessions.size > 0) {
      const seenList = [...seenSessions.values()].sort((a, b) => (Date.parse(b.updatedAt || 0) || 0) - (Date.parse(a.updatedAt || 0) || 0));
      if (seenList[0]?.id) return seenList[0].id;
    }
    if (rows.length === 0) throw new Error('没有任何会话可投');
    const withTime = rows.map((r) => ({ r, t: Date.parse(r?.updatedAt ?? r?.updated_at ?? r?.header?.updatedAt ?? 0) || 0 }));
    withTime.sort((a, b) => b.t - a.t);
    const id = pickSessionId(withTime[0].r);
    if (!id) throw new Error('会话列表里取不到id');
    return id;
  }

  async function sendMessage(args = {}) {
    const text = typeof args.text === 'string' ? args.text : '';
    if (!text.trim()) return { ok: false, text: 'text不能为空' };
    const ctl = getController();
    if (!ctl) return { ok: false, text: 'sessionController不可用' };
    const sessionId = await pickSession(args.sessionId);
    const mode = args.mode === 'steer' ? 'steer' : 'queue';
    const key = sendKey(sessionId, mode, text);
    const hit = sentByKey.get(key);
    if (hit) {
      if (hit.pending) {
        const row = await hit.pending.then((r) => ({ accepted: r?.accepted !== false })).catch(() => ({ accepted: false }));
        return {
          ok: row.accepted,
          deduped: true,
          requestId: hit.requestId,
          text: '重复投递(同会话同内容·key=' + key.slice(0, 8) + '·requestId=' + hit.requestId + '):已合并到进行中的那次' + (row.accepted ? '' : '(那次未被接受,可稍后重试)'),
        };
      }
      if (hit.timedOut && Date.now() - (hit.ts || 0) <= 15000) {
        return {
          ok: false,
          deduped: true,
          requestId: hit.requestId || null,
          text: '上次投递超时但宿主可能已受理(key=' + key.slice(0, 8) + '·requestId=' + (hit.requestId || '-') + '),请先调 inbox_read 确认再决定是否重投',
        };
      }
      if (!hit.timedOut && Date.now() - (hit.ts || 0) <= dedupTtlMs) {
        return {
          ok: true,
          deduped: true,
          requestId: hit.requestId || null,
          text: '重复投递(同会话同内容·key=' + key.slice(0, 8) + '·requestId=' + (hit.requestId || '-') + '):未重复执行,返回上次结果(首次 ' + hit.at + ')',
        };
      }
      sentByKey.delete(key);
    }

    const request = { requestId: randomUUID(), sessionId, mode, content: [{ type: 'text', text }] };
    const ts = Date.now();
    const abort = new AbortController();
    enqueuePendingRequest(sessionId, request.requestId, mode, ts);
    // 延迟到 Promise 链中调用 ctl.prompt,防同步异常跳过 try/catch 泄漏 pendingRequestsBySession
    const pending = withTimeout(Promise.resolve().then(() => ctl.prompt(request, abort.signal)), promptTimeoutMs, 'ctl.prompt')
      .catch((e) => { abort.abort(); throw e; });
    setSentKey(key, { at: new Date(ts).toISOString(), ts, key, sessionId, mode, requestId: request.requestId, pending });
    let res;
    try {
      res = await pending;
    } catch (e) {
      if (e?.code === 'INBOX_TIMEOUT') {
        setSentKey(key, { at: new Date().toISOString(), ts: Date.now(), key, sessionId, mode, requestId: request.requestId, timedOut: true });
      } else {
        removePendingRequest(sessionId, request.requestId);
        sentByKey.delete(key);
      }
      throw e;
    }
    const accepted = res?.accepted !== false;
    const doneTs = Date.now();
    const row = { at: new Date(doneTs).toISOString(), key, sessionId, mode, requestId: request.requestId, accepted, chars: text.length };
    appendJsonl(SEND_LOG, row);
    if (accepted) {
      setSentKey(key, { ...row, ts: doneTs });
      noteSeenSession(sessionId, { updatedAt: row.at });
    } else {
      removePendingRequest(sessionId, request.requestId);
      sentByKey.delete(key);
    }
    return { ok: accepted, requestId: request.requestId, text: '已投进会话 ' + sessionId + '(' + mode + '·requestId=' + request.requestId + ')' + (accepted ? '' : '｜未被接受') };
  }

  async function listSessions() {
    const ctl = getController();
    if (!ctl && seenSessions.size === 0) return { ok: false, text: 'sessionController不可用' };
    let rows = [];
    let listErr = '';
    if (ctl) {
      try { rows = listSessionRows(await withTimeout(Promise.resolve(ctl.list()), promptTimeoutMs, 'ctl.list')); } catch (e) { listErr = String(e?.message ?? e); }
    }
    // 合并 ctl.list() 与近期经 session/event/replies 见过的活跃会话,来源标 live/seen;避免 inbox_list 失明而 inbox_read 有回执
    const merged = new Map();
    for (const r of rows) {
      const id = pickSessionId(r);
      if (!id) continue;
      merged.set(String(id), {
        id: String(id),
        title: r?.title ?? r?.header?.title ?? '',
        updatedAt: r?.updatedAt ?? r?.updated_at ?? r?.header?.updatedAt ?? '',
        source: 'live',
      });
    }
    for (const s of seenSessions.values()) {
      const cur = merged.get(s.id);
      if (cur) {
        if (!cur.title && s.title) cur.title = s.title;
        if (!cur.updatedAt && s.updatedAt) cur.updatedAt = s.updatedAt;
        continue;
      }
      merged.set(s.id, { id: s.id, title: s.title || '', updatedAt: s.updatedAt || '', source: 'seen' });
    }
    if (merged.size === 0) {
      return listErr ? { ok: false, text: '会话列举失败:' + listErr } : { ok: true, text: '当前没有会话' };
    }
    const list = [...merged.values()].sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
    const lines = list.map((r) => r.id + '  ' + (r.title || '(无标题)') + '  ' + r.updatedAt + '  [' + r.source + ']');
    if (listErr) lines.push('(ctl.list失败,仅列已见过的活跃会话:' + listErr + ')');
    return { ok: true, text: lines.join('\n') };
  }

  function readReply(args = {}) {
    const n = Number(args.limit ?? 1);
    const limit = Number.isFinite(n) && n > 0 ? Math.trunc(n) : 1;
    const pool = replies.last(args.sessionId, args.requestId ? Math.max(limit, args.sessionId ? 50 : 200) : limit);
    let hit = pool;
    if (args.requestId) {
      hit = pool.filter((h) => h.requestId === args.requestId).slice(-limit);
    }
    if (hit.length === 0) return { ok: true, text: '(暂无缓存的助手回复)' };
    return { ok: true, text: hit.map((h) => '[' + h.at + (h.requestId ? ' req=' + h.requestId : '') + '] ' + h.text).join('\n---\n') };
  }

  const TOOLS = [
    {
      name: 'inbox_send',
      description: '把一条消息投进桌面端某个会话(默认最近更新的那个),让那边的agent开始干活;投递是排队的:agent处理完当前一轮后接上',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要交给agent的正文' },
          sessionId: { type: 'string', description: '可选:指定会话id;不给就投最近更新的会话' },
          mode: { type: 'string', enum: ['queue', 'steer'], description: 'queue=排下一轮(默认);steer=插进当前轮' },
        },
        required: ['text'],
      },
    },
    {
      name: 'inbox_list',
      description: '列出桌面端现有的会话(id、标题、更新时间),用来挑投递目标',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'inbox_read',
      description: '读最近缓存的助手回复(按会话独立缓存,可按requestId过滤);仅供回执参考,不是完整历史',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          requestId: { type: 'string' },
          limit: { type: 'number', description: '取最近几条,默认1' },
        },
      },
    },
  ];

  async function dispatchTool(toolName, args) {
    try {
      if (toolName === 'inbox_send') return await sendMessage(args);
      if (toolName === 'inbox_list') return await listSessions();
      if (toolName === 'inbox_read') return readReply(args);
      return { ok: false, text: '未知工具:' + toolName };
    } catch (e) {
      return { ok: false, text: String(e?.message ?? e) };
    }
  }

  async function handleRpc(msg) {
    const { id, method, params } = msg || {};
    if (method === 'initialize') {
      return { jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: SERVER_INFO } };
    }
    if (method === 'notifications/initialized' || method === 'initialized') return null;
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    if (method === 'tools/call') {
      const r = await dispatchTool(params?.name, params?.arguments || {});
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: r.text }], isError: !r.ok } };
    }
    if (id === undefined) return null;
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } };
  }

  const server = createServer((req, res) => {
    const json = (code, obj, extraHeaders, onEnd) => {
      if (res.writableEnded) return;
      const body = JSON.stringify(obj);
      res.writeHead(code, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        ...extraHeaders,
      });
      res.end(body, onEnd);
    };
    const host = String(req.headers.host || '').trim();
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host)) return json(403, { error: 'forbidden host' });
    if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
      return json(403, { error: 'cross-site request rejected' });
    }
    let reqPath = '/';
    try { reqPath = new URL(req.url || '/', 'http://127.0.0.1').pathname; } catch { return json(400, { error: 'bad request url' }); }
    if (req.method === 'GET' && (reqPath === '/health' || reqPath === '/')) {
      return json(200, { ok: true, plugin: name });
    }
    if (req.method !== 'POST' || reqPath !== '/mcp') return json(404, { error: 'not found' });
    if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
      return json(415, { error: 'unsupported media type' });
    }
    // 没配token默认503阻断;动态补齐后回写auth缓存,避免后续每次重读盘
    if (!auth.token) {
      const resolved = safeResolveToken();
      if (resolved.token) auth = resolved;
    }
    if (!auth.token) {
      if (process.env.DSH_INBOX_ALLOW_NO_TOKEN !== '1') {
        return json(503, { error: 'inbox token not configured' });
      }
    } else {
      const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
      if (!tokenMatches(m ? m[1].trim() : '', auth.token)) {
        return json(401, { error: 'unauthorized' });
      }
    }

    let size = 0;
    let aborted = false;
    const chunks = [];
    req.on('error', () => { aborted = true; });
    req.on('data', (c) => {
      if (aborted) return;
      size += c.length;
      if (size > MAX_BODY) {
        aborted = true;
        try { req.pause(); } catch { /* 可吞:流已断就无需pause */ }
        json(413, { error: 'payload too large' }, { connection: 'close' }, () => req.destroy());
        return;
      }
      chunks.push(c);
    });
    req.on('end', async () => {
      if (aborted || res.writableEnded) return;
      let msg;
      try {
        msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return json(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
      }
      try {
        const out = await handleRpc(msg);
        if (out === null) { res.writeHead(202); return res.end(); }
        return json(200, out);
      } catch (e) {
        return json(500, { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32603, message: String(e?.message ?? e) } });
      }
    });
  });

  let listenRetry = 0;
  let retryTimer = null;
  let disposed = false;
  let offSession = null;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    clearInterval(sweepTimer);
    pendingRequestsBySession.clear();
    seenSessions.clear();
    sentByKey.clear();
    if (typeof offSession === 'function') {
      try { offSession(); } catch { /* 可吞:取消监听失败不影响退出 */ }
      offSession = null;
    }
    try { server.close(); } catch { /* 可吞:插件退出时关本地server失败无补救 */ }
    try { server.closeAllConnections?.(); } catch { /* 可吞:老 Node 没有这个方法 */ }
  };

  server.on('error', (e) => {
    if (!disposed && e?.code === 'EADDRINUSE' && listenRetry < 5) {
      listenRetry += 1;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (disposed) return;
        try { server.listen(port, '127.0.0.1'); } catch { /* 可吞:旧实例尚未关完,等下一轮 */ }
      }, 100 * listenRetry);
      if (typeof retryTimer.unref === 'function') retryTimer.unref();
      return;
    }
    logger.warn?.('[dsh-inbox] 监听失败:' + String(e?.message ?? e));
    dispose();
  });

  try {
    server.listen(port, '127.0.0.1', () => logger.info?.('[dsh-inbox] MCP已就绪 http://127.0.0.1:' + port + '/mcp'));
  } catch (e) {
    dispose();
    logger.warn?.('[dsh-inbox] 起不来:' + String(e?.message ?? e));
    return;
  }

  const onSessionEvent = (session, event) => {
    if (disposed || !event) return;
    const sessionId = String(session?.header?.id ?? session?.id ?? event?.data?.sessionId ?? event?.sessionId ?? '?');
    // session/event里见到的一切会话都记为活跃(含未在ctl.list登记的桌面会话),供inbox_list合并
    noteSeenSession(sessionId, {
      title: session?.header?.title ?? session?.title ?? event?.data?.title,
      updatedAt: session?.header?.updatedAt ?? session?.updatedAt ?? undefined,
    });
    if (event.type !== 'assistant/message') return;
    const message = event?.data?.message;
    const rawText = extractMessageText(message);
    if (!rawText) return;
    const MAX_REPLY_CHARS = 65536;
    const text = rawText.length > MAX_REPLY_CHARS ? (rawText.slice(0, MAX_REPLY_CHARS) + '…[已截断]') : rawText;
    const transition = isToolTransitionMessage(event, message);
    const replyTs = Date.parse(event?.at || event?.timestamp || '') || Date.now();
    // 工具调用前的中间过渡语不 dequeue,requestId 留给最终答复(waitMs 才不会拿半截话、最终答复带 req)
    const requestId = transition ? null : dequeuePendingRequest(sessionId, event?.data?.requestId ?? null, replyTs);
    const row = { sessionId, requestId, text, at: new Date().toISOString(), ...(transition ? { interim: true } : {}) };
    replies.push(row);
    try { appendJsonl(REPLY_LOG, row); } catch (e) { logger.warn?.('[dsh-inbox] 回执落盘失败:' + String(e?.message ?? e)); }
  };
  if (!disposed) {
    try {
      offSession = ctx.on?.('session/event', onSessionEvent);
    } catch (e) {
      logger.warn?.('[dsh-inbox] 订阅session/event失败:' + String(e?.message ?? e));
    }
  }
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => dispose);
  }
  return { dispose };
}
