/**
 * 做什么:dsh-toolbox/inbox —— 外部入站口(MCP over HTTP)
 * 入口:name、inject、apply
 * 判据:node --check本文件;去重带TTL、水合跳过未接受项、prompt带超时、回执关联requestId、超MAX_BODY返413、ctx.effect完整卸载
 * 变更:2026-10-28 样式梳理(task-28):补五段头与「可吞:」注释;行为未改
 * 2026-11-28(Gemini 4 Neon): 增加sendKey 60s TTL、水合过滤accepted===false、ctl.prompt超时保护、requestId关联、413中止与ctx.effect清理(判据:node check.mjs)
 * 2026-11-29(deepseek):入站口四条浏览器硬拦截(Host/Origin/仅POST mcp/Content-Type)、无token默认503、413关连接、dispose补closeAllConnections
 * ⚠ 踩过:无TTL去重会让隔几分钟重发同指令被永久吞掉;req.destroy不置中止标志会继续触发end回400
 */
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { DATA_DIR, SEND_LOG, REPLY_LOG, sendKey, appendJsonl, readJsonl, makeReplyBuffer } from './inbox-store.js';
import { resolveToken, tokenMatches } from './inbox-auth.js';

export const name = 'dsh-inbox';
export const inject = [];

const SERVER_INFO = { name: 'dsh-inbox', version: '0.2.0' };
const MAX_BODY = 1024 * 1024;
const DEFAULT_DEDUP_TTL_MS = 60_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 30_000;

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

function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + ' 超时(' + ms + 'ms)')), ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

export function apply(ctx, config = {}) {
  const enabled = config?.enabled !== false && process.env.DSH_INBOX_DISABLED !== '1';
  const logger = ctx?.logger ?? console;
  if (!enabled) {
    logger.info?.('[dsh-inbox] 已关闭');
    return;
  }
  const port = Number(config?.port ?? 8799);
  const dedupTtlMs = Number(config?.dedupTtlMs ?? DEFAULT_DEDUP_TTL_MS);
  const promptTimeoutMs = Number(config?.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS);
  const fixedSessionId = typeof config?.sessionId === 'string' ? config.sessionId.trim() : '';
  const replies = makeReplyBuffer(50);
  const lastRequestBySession = new Map();

  // 盘→内存水合:跳过accepted===false与已过TTL的记录
  const sentByKey = new Map();
  // 2026-11-30(修):去重表与会话指针原来只增不减,长跑/反复热重载会一直涨
  const sweepTimer = setInterval(() => {
    const t = Date.now();
    for (const [k, v] of sentByKey) if (t - (v?.ts || 0) > dedupTtlMs) sentByKey.delete(k);
    const overflow = lastRequestBySession.size - 200;
    if (overflow > 0) {
      let i = 0;
      for (const k of lastRequestBySession.keys()) {
        if (i >= overflow) break;
        lastRequestBySession.delete(k);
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
    sentByKey.set(row.key, { ...row, ts });
  }
  const replyStore = readJsonl(REPLY_LOG);
  for (const row of replyStore.rows.slice(-200)) replies.push(row);
  if (sendStore.bad || replyStore.bad) logger.warn?.('[dsh-inbox] 盘上有坏行:sends=' + sendStore.bad + ' replies=' + replyStore.bad);
  logger.info?.('[dsh-inbox] 落盘目录 ' + DATA_DIR + '｜有效去重 ' + sentByKey.size + ' 条｜回执缓存 ' + replyStore.rows.length + ' 条');
  // 2026-11-29:token读不动不能把进程带崩，也不能当成「没配就放行」，一律按阻断计
  let auth;
  try {
    auth = resolveToken();
  } catch (e) {
    logger.warn?.('[dsh-inbox] token 读取失败:' + String(e?.message ?? e));
    auth = { token: '', source: 'error' };
  }
  // 2026-11-29:空token现在是默认503，日志不能再写auth=off(会被读成裸奔开放)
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
    const list = await ctl.list();
    const rows = listSessionRows(list);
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
      if (Date.now() - (hit.ts || 0) <= dedupTtlMs) {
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
    // 2026-12-02(修):宿主prompt现在强制要求第二参AbortSignal,少传直接抛TypeError
    //   报错是throwIfAborted读不到,旧码只给了一个参
    const abort = new AbortController();
    const pending = withTimeout(Promise.resolve(ctl.prompt(request, abort.signal)), promptTimeoutMs, 'ctl.prompt')
      .catch((e) => { abort.abort(); throw e; });
    sentByKey.set(key, { at: new Date(ts).toISOString(), ts, key, sessionId, mode, requestId: request.requestId, pending });
    let res;
    try {
      res = await pending;
    } catch (e) {
      sentByKey.delete(key);
      throw e;
    }
    const accepted = res?.accepted !== false;
    const doneTs = Date.now();
    const row = { at: new Date(doneTs).toISOString(), key, sessionId, mode, requestId: request.requestId, accepted, chars: text.length };
    appendJsonl(SEND_LOG, row);
    if (accepted) {
      sentByKey.set(key, { ...row, ts: doneTs });
      lastRequestBySession.set(String(sessionId), request.requestId);
    } else {
      sentByKey.delete(key);
    }
    return { ok: accepted, requestId: request.requestId, text: '已投进会话 ' + sessionId + '(' + mode + '·requestId=' + request.requestId + ')' + (accepted ? '' : '｜未被接受') };
  }

  async function listSessions() {
    const ctl = getController();
    if (!ctl) return { ok: false, text: 'sessionController不可用' };
    const rows = listSessionRows(await ctl.list());
    if (rows.length === 0) return { ok: true, text: '当前没有会话' };
    const lines = rows.map((r) => {
      const id = pickSessionId(r) ?? '?';
      const title = r?.title ?? r?.header?.title ?? '';
      const t = r?.updatedAt ?? r?.updated_at ?? r?.header?.updatedAt ?? '';
      return id + '  ' + (title || '(无标题)') + '  ' + t;
    });
    return { ok: true, text: lines.join('\n') };
  }

  function readReply(args = {}) {
    const n = Number(args.limit ?? 1);
    const limit = Number.isFinite(n) && n > 0 ? Math.trunc(n) : 1;
    // 2026-11-30(修):指定requestId时先取足量再过滤——原来先按limit截尾,前一条回执永远查不到
    const pool = replies.last(args.sessionId, args.requestId ? Math.max(limit, 50) : limit);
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
      description: '把一条消息投进桌面端某个会话(默认最近更新的那个),让那边的agent开始干活。投递是排队的:agent处理完当前一轮后接上。',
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
      description: '列出桌面端现有的会话(id、标题、更新时间),用来挑投递目标。',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'inbox_read',
      description: '读最近缓存的助手回复(按会话独立缓存,可按requestId过滤)。仅供回执参考,不是完整历史。',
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
    const json = (code, obj) => {
      if (res.writableEnded) return;
      const body = JSON.stringify(obj);
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    };
    // 2026-11-29:本机MCP只给CLI用。浏览器能打到的口子四条一起掐:Host白名单、
    //带Origin或Sec-Fetch-Site一律拒、只认POST /mcp、Content-Type必须是json
    const host = String(req.headers.host || '').trim();
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host)) return json(403, { error: 'forbidden host' });
    if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
      return json(403, { error: 'cross-site request rejected' });
    }
    const reqPath = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (req.method === 'GET' && (reqPath === '/health' || reqPath === '/')) {
      return json(200, { ok: true, plugin: name });
    }
    if (req.method !== 'POST' || reqPath !== '/mcp') return json(404, { error: 'not found' });
    if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
      return json(415, { error: 'unsupported media type' });
    }
    // 2026-11-29:没配token就等于没鉴权，默认拒；本机调试要放开就显式设DSH_INBOX_ALLOW_NO_TOKEN=1
    //插件绝不自动建token文件(建了就是默认开鉴权，当场掐断投递)
    let authNow = auth;
    if (!authNow.token) {
      try {
        authNow = resolveToken();
      } catch (e) {
        //可吞:token读不动按未配置处理并留痕，别让单次请求打崩进程
        logger.warn?.('[dsh-inbox] token 读取失败:' + String(e?.message ?? e));
        authNow = { token: '', source: 'error' };
      }
    }
    if (!authNow.token) {
      if (process.env.DSH_INBOX_ALLOW_NO_TOKEN !== '1') {
        return json(503, { error: 'inbox token not configured' });
      }
    } else {
      const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
      if (!tokenMatches(m ? m[1].trim() : '', authNow.token)) {
        return json(401, { error: 'unauthorized' });
      }
    }

    let size = 0;
    let aborted = false;
    const chunks = [];
    // 2026-11-30(修):连接自己出错要停手,否则aborted永假、chunks继续涨
    req.on('error', () => { aborted = true; });
    req.on('data', (c) => {
      if (aborted) return;
      size += c.length;
      if (size > MAX_BODY) {
        aborted = true;
        // 2026-11-29:回包写完再销毁连接,否则调用方还在灌数据、socket一直挂着
        const body = JSON.stringify({ error: 'payload too large' });
        res.writeHead(413, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': Buffer.byteLength(body),
          connection: 'close',
        });
        // 2026-11-30(修):先pause止血再回包,别让调用方继续灌满管道
        try { req.pause(); } catch { /* 可吞:流已断就无需pause */ }
        res.end(body, () => req.destroy());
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

  // 2026-11-30(修):热重载时旧实例close是异步的,新实例同tick listen会EADDRINUSE静默挂掉 ⇒ 退避重试
  let listenRetry = 0;
  let retryTimer = null;
  let disposed = false;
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
  });

  try {
    server.listen(port, '127.0.0.1', () => logger.info?.('[dsh-inbox] MCP已就绪 http://127.0.0.1:' + port + '/mcp'));
  } catch (e) {
    logger.warn?.('[dsh-inbox] 起不来:' + String(e?.message ?? e));
    return;
  }

  let offSession = null;
  try {
    offSession = ctx.on?.('session/event', (session, event) => {
      if (!event || event.type !== 'assistant/message') return;
      const text = extractMessageText(event?.data?.message);
      if (!text) return;
      const sessionId = session?.header?.id ?? session?.id ?? '?';
      const requestId = event?.data?.requestId ?? lastRequestBySession.get(String(sessionId)) ?? null;
      const row = { sessionId, requestId, text, at: new Date().toISOString() };
      replies.push(row);
      appendJsonl(REPLY_LOG, row);
    });
  } catch (e) {
    logger.warn?.('[dsh-inbox] 订阅session/event失败:' + String(e?.message ?? e));
  }

  const dispose = () => {
    disposed = true;
    if (retryTimer) { try { clearTimeout(retryTimer); } catch {} retryTimer = null; }
    try { clearInterval(sweepTimer); } catch { /* 可吞:退出时清定时器失败无补救 */ }
    if (typeof offSession === 'function') {
      try { offSession(); } catch { /* 可吞:取消监听失败不影响退出 */ }
      offSession = null;
    }
    try { server.close(); } catch { /* 可吞:插件退出时关本地server失败无补救 */ }
    // 2026-11-29:close只停监听，活着的keep-alive连接会拖住退出
    try { server.closeAllConnections?.(); } catch { /* 可吞:老 Node 没有这个方法 */ }
  };
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => dispose);
  }
  return { dispose };
}
