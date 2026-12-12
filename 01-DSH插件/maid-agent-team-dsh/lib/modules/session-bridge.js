/**
 * 做什么:session-bridge —— 跨会话互通统一入口 maid_session(list/send/read)，send 支持 waitMs 短等回执，走本机 dsh-inbox MCP
 * 入口:registerSessionBridge(ctx, deps)
 * 判据:maid_session(list) 返回会话表;maid_session(send) 返回 requestId 并可选在 waitMs(<=8000) 内轮询回执;maid_session(read) 取回回复
 * 变更:2026-12-08 新建(先走 sessionController.prompt 被拒);改走 inbox MCP;接入超时与 detail 截断
 * 2026-12-12 改用统一 resolveSessionId；加 256KB 响应流字节上限与 res.on('error')；list 在 live.ok===false 时透传失败不吞错
 * 2026-12-12(Neon小姐): 合并 session_list/session_send/session_read 为 maid_session，send 新增 waitMs(0~8000ms) 短等回执轮询
 * ⚠ 踩过:① sessionController.prompt 是内部低位接口,缺授权上下文一律 rejected,严禁直调;② render 必须放 output 里,放顶层能注册成功但不发面
 */
import { request } from 'node:http';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { defineTool } from '../core/define-tool.js';
import { resolveSessionId } from '../../../_shared/core/session-id.mjs';

const ENDPOINT = { host: '127.0.0.1', port: 8799, path: '/mcp' };
const TOKEN_PATH = join(homedir(), '.dsh', 'inbox-token');
const RPC_TIMEOUT_MS = 20000;
const MAX_RESP_BYTES = 256 * 1024;
const DETAIL_MAX = 4000;
const WAIT_MS_MAX = 8000;
const POLL_INTERVAL_MS = 400;

function clipDetail(s) {
  const str = String(s ?? '');
  return str.length > DETAIL_MAX ? str.slice(0, DETAIL_MAX) + '...(已截断)' : str;
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (t && typeof t.unref === 'function') t.unref();
  });
}

function clampWaitMs(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(WAIT_MS_MAX, Math.trunc(n));
}

function extractRequestId(detail) {
  const m = /requestId=([0-9a-fA-F-]{8,})/.exec(String(detail ?? ''));
  return m ? m[1] : '';
}

function extractSessionId(detail) {
  const m = /已投进会话\s+(\S+?)\(/.exec(String(detail ?? ''));
  return m ? m[1] : '';
}

function hasReceipt(readRes) {
  if (!readRes?.ok) return false;
  const text = String(readRes.detail ?? '').trim();
  return Boolean(text) && !text.includes('暂无缓存的助手回复');
}

function formatRpcError(e) {
  const codes = [];
  if (e?.code) codes.push(String(e.code));
  if (Array.isArray(e?.errors)) {
    for (const sub of e.errors) {
      if (sub?.code) codes.push(String(sub.code));
    }
  }
  const rawMsg = String(e?.message || '').trim()
    || (Array.isArray(e?.errors) ? e.errors.map((sub) => String(sub?.message || sub?.code || '')).filter(Boolean).join('; ') : '')
    || String(e || '未知错误');
  const isDown = codes.some((c) => c === 'ECONNREFUSED' || c === 'ENOENT' || c === 'EHOSTUNREACH')
    || /ECONNREFUSED|AggregateError/i.test(rawMsg)
    || (e && e.name === 'AggregateError');
  if (isDown) {
    return '本机 dsh-inbox 服务未启动或不可达(' + ENDPOINT.host + ':' + ENDPOINT.port + ')：请确认 DSH 宿主与 dsh-inbox MCP 已运行（降级跳过跨会话互通，不影响当前会话）';
  }
  return rawMsg.slice(0, 300);
}

function rpc(toolName, args, timeoutMs = RPC_TIMEOUT_MS) {
  let token = String(process.env.INBOX_TOKEN || '').trim();
  if (!token) {
    try { token = String(readFileSync(TOKEN_PATH, 'utf8')).split(/\r?\n/)[0].trim(); } catch { /* 可吞:取不到 token 照发,由服务端回 401 */ }
  }
  const effTimeout = Math.max(50, Math.min(RPC_TIMEOUT_MS, Number.isFinite(Number(timeoutMs)) ? Math.trunc(Number(timeoutMs)) : RPC_TIMEOUT_MS));
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName, arguments: args || {} } });
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (settled) return; settled = true; resolve(v); };
    const req = request({
      ...ENDPOINT,
      method: 'POST',
      timeout: effTimeout,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
    }, (res) => {
      const chunks = [];
      let bytes = 0;
      res.on('data', (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buf.length;
        if (bytes > MAX_RESP_BYTES) {
          req.destroy();
          done({ ok: false, detail: 'RPC 响应超过 ' + MAX_RESP_BYTES + ' 字节上限已中止' });
          return;
        }
        chunks.push(buf);
      });
      res.on('error', (e) => done({ ok: false, detail: String(e?.message || e).slice(0, 300) }));
      res.on('end', () => {
        if (settled) return;
        const raw = Buffer.concat(chunks).toString('utf8');
        let payload = null;
        try { payload = JSON.parse(raw); } catch { /* 可吞:非 JSON 原样回传,便于看清服务端原话 */ }
        const errText = payload?.error
          ? (typeof payload.error === 'string'
              ? payload.error
              : (payload.error.message
                  ? (payload.error.code !== undefined ? `[${payload.error.code}] ${payload.error.message}` : String(payload.error.message))
                  : JSON.stringify(payload.error)))
          : null;
        const text = errText ?? payload?.result?.content?.[0]?.text ?? raw;
        done({ ok: res.statusCode === 200 && !payload?.error && payload?.result?.isError !== true, detail: clipDetail(text) });
      });
    });
    req.on('timeout', () => req.destroy(new Error('RPC timeout')));
    req.on('error', (e) => done({ ok: false, detail: formatRpcError(e) }));
    req.write(body);
    req.end();
  });
}

async function pollReceipt(sessionId, requestId, waitMs) {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const rem = deadline - Date.now();
    if (rem <= 0) break;
    const step = rem <= POLL_INTERVAL_MS ? Math.max(1, Math.floor(rem / 2)) : POLL_INTERVAL_MS;
    await sleep(step);
    const left = deadline - Date.now();
    if (left <= 0) break;
    const readRes = await rpc('inbox_read', {
      ...(sessionId ? { sessionId } : {}),
      requestId,
      limit: 1,
    }, left);
    if (!readRes?.ok) return null;
    if (hasReceipt(readRes)) return readRes;
  }
  return null;
}

const REPLY_OUT = {
  schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, detail: { type: 'string', required: true } } },
  render: (_a, v) => [{ type: 'text', text: (v?.ok ? 'OK｜' : '失败｜') + String(v?.detail ?? '') }],
};

export function registerSessionBridge(ctx, deps = {}) {
  const LOGGER = deps.LOGGER;
  const offs = [];

  offs.push(ctx.tools.register(defineTool({
    name: 'maid_session',
    description: '跨会话互通统一入口(走本机 dsh-inbox MCP):list 列桌面端会话;send 投递消息并可选 waitMs(0~8000ms) 短等即时回执;read 按会话或 requestId 取回助手回复',
    parameters: {
      action: { type: 'string', required: true, description: 'list | send | read' },
      text: { type: 'string', description: 'send 用:要交给对方的正文' },
      to: { type: 'string', description: 'send/read 用:目标会话 id,取自 list;send 省略默认最近更新会话,read 省略不限会话' },
      mode: { type: 'string', description: 'send 用:queue=排下一轮(默认),steer=插进当前轮' },
      from: { type: 'string', description: 'send 用:回程会话 id;缺省取本次调用所属会话' },
      waitMs: { type: 'integer', description: 'send 用:可选短等回执毫秒数,默认 0,上限钳制 8000;>0 时轮询 dsh-inbox 获取即时回执' },
      requestId: { type: 'string', description: 'read 用:投递时返回的 requestId' },
      limit: { type: 'integer', description: 'read 用:取最近几条,默认 1' },
    },
    output: REPLY_OUT,
    async execute(args = {}, context) {
      const action = String(args?.action ?? '').trim().toLowerCase();
      if (action === 'list') {
        const live = await rpc('inbox_list', {});
        const mine = resolveSessionId(context, { fallback: '', useEnv: true });
        const hint = mine ? '｜本会话 id=' + mine + '（投递时带上，对方才能回）' : '';
        if (!live.ok) return { ok: false, detail: live.detail + hint };
        if (!/当前没有会话/.test(live.detail)) return { ok: true, detail: live.detail + hint };
        return { ok: true, detail: '宿主登记表不列持久会话（宿主行为，非故障），用显式 id 仍可投递' + hint };
      }
      if (action === 'send') {
        const raw = String(args?.text ?? '');
        if (!raw.trim()) return { ok: false, detail: 'send 缺少 text 正文' };
        const mine = resolveSessionId(context, { explicit: args?.from, fallback: '', useEnv: true });
        const text = mine && !raw.includes(mine) ? raw + '\n\n[from ' + mine + ']' : raw;
        const sendRes = await rpc('inbox_send', {
          text,
          ...(args?.to ? { sessionId: String(args.to) } : {}),
          ...(args?.mode ? { mode: String(args.mode) } : {}),
        });
        const waitMs = clampWaitMs(args?.waitMs);
        if (!sendRes.ok || waitMs <= 0) return sendRes;
        const requestId = extractRequestId(sendRes.detail);
        if (!requestId) return sendRes;
        const targetSid = args?.to ? String(args.to) : extractSessionId(sendRes.detail);
        const receipt = await pollReceipt(targetSid, requestId, waitMs);
        if (receipt) {
          return { ok: true, detail: clipDetail(sendRes.detail + '\n[即时回执] ' + receipt.detail) };
        }
        return {
          ok: true,
          detail: clipDetail(sendRes.detail + '\n[短等 ' + waitMs + 'ms 暂未收到回执，可稍后用 maid_session({ action: "read", requestId: "' + requestId + '" }) 读取]'),
        };
      }
      if (action === 'read') {
        return rpc('inbox_read', {
          ...(args?.to ? { sessionId: String(args.to) } : {}),
          ...(args?.requestId ? { requestId: String(args.requestId) } : {}),
          ...(args?.limit ? { limit: Number(args.limit) } : {}),
        });
      }
      return { ok: false, detail: '未知 action：' + (action || '(空)') + '（仅支持 list／send／read）' };
    },
  })));

  LOGGER?.info('会话互通注册返回：' + offs.map((o) => typeof o).join('/'));
  return () => { for (const off of offs) { try { off?.(); } catch { /* 可吞:卸载失败不影响加载 */ } } };
}
