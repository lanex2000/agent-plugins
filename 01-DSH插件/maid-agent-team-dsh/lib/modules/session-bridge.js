/**
 * 做什么:session-bridge —— 跨会话互通统一入口 maid_session(list/send/read)，send 支持 waitMs 短等回执，走本机 dsh-inbox MCP
 * 入口:registerSessionBridge(ctx, deps)
 * 判据:maid_session(list) 返回会话表;maid_session(send) 返回 requestId 并可选在 waitMs(<=8000) 内轮询回执;maid_session(read) 取回回复
 * 变更:2026-12-08 新建;2026-12-12 合并 maid_session、token 剥 BOM 校验 ASCII、rpc 兜底与非 JSON 判失败、独立 deadline 定时器与轮询错误透传、text/limit 边界与 list 截断
 * ⚠ 踩过:① sessionController.prompt 是内部低位接口,缺授权上下文一律 rejected,严禁直调;② render 必须放 output 里,放顶层能注册成功但不发面
 */
import { request } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineTool } from '../core/define-tool.js';
import { resolveSessionId } from '../../../_shared/core/session-id.mjs';
import { getDshHome } from '../../../_shared/core/dsh-paths.mjs';

// === 端点与限额常量 ===
const ENDPOINT = { host: '127.0.0.1', port: 8799, path: '/mcp' };
const RPC_TIMEOUT_MS = 20000;
const MAX_RESP_BYTES = 256 * 1024;
const DETAIL_MAX = 4000;
const TEXT_MAX = 32000;
const WAIT_MS_MAX = 8000;
const POLL_INTERVAL_MS = 400;
const LIMIT_MIN = 1;
const LIMIT_MAX = 50;
const TOKEN_RE = /^[\x21-\x7E]+$/;

// === 辅助校验函数 ===
function clipDetail(s) {
  const str = String(s ?? '');
  return str.length > DETAIL_MAX ? str.slice(0, DETAIL_MAX) + '...(已截断)' : str;
}

function toReply(ok, detail) {
  return { ok: Boolean(ok), detail: clipDetail(detail) };
}

function sanitizeToken(raw) {
  const t = String(raw ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)[0].trim();
  return t && TOKEN_RE.test(t) ? t : '';
}

function readToken() {
  const envTok = sanitizeToken(process.env.INBOX_TOKEN);
  if (envTok) return envTok;
  try { return sanitizeToken(readFileSync(join(getDshHome(), 'inbox-token'), 'utf8')); } catch { return ''; }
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

function clampLimit(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(LIMIT_MIN, Math.min(LIMIT_MAX, Math.trunc(n)));
}

function extractMeta(payload, rawText) {
  const sources = [
    payload?.result?.structuredContent,
    payload?.result,
    payload?.result?._meta,
    payload?.result?.meta,
  ];
  let requestId = '';
  let sessionId = '';
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    if (!requestId && typeof src.requestId === 'string' && src.requestId.trim()) requestId = src.requestId.trim();
    if (!sessionId && typeof src.sessionId === 'string' && src.sessionId.trim()) sessionId = src.sessionId.trim();
  }
  const full = String(rawText ?? '');
  if (!requestId) {
    const m = /requestId=([0-9a-fA-F-]{8,})/.exec(full);
    if (m) requestId = m[1];
  }
  if (!sessionId) {
    const m = /已投进会话\s+(\S+?)\(/.exec(full);
    if (m) sessionId = m[1];
  }
  return { requestId, sessionId };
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

// === RPC通信与轮询 ===
function rpc(toolName, args, timeoutMs = RPC_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    let totalTimer = null;
    const done = (v) => {
      if (settled) return;
      settled = true;
      if (totalTimer) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
      resolve(v);
    };
    try {
      const token = readToken();
      const effTimeout = Math.max(50, Math.min(RPC_TIMEOUT_MS, Number.isFinite(Number(timeoutMs)) ? Math.trunc(Number(timeoutMs)) : RPC_TIMEOUT_MS));
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName, arguments: args || {} } });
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
            done({ ok: false, detail: 'RPC 响应超过 ' + MAX_RESP_BYTES + ' 字节上限已中止', meta: { requestId: '', sessionId: '' } });
            return;
          }
          chunks.push(buf);
        });
        res.on('error', (e) => done({ ok: false, detail: String(e?.message || e).slice(0, 300), meta: { requestId: '', sessionId: '' } }));
        res.on('end', () => {
          if (settled) return;
          const raw = Buffer.concat(chunks).toString('utf8');
          let payload = null;
          try { payload = JSON.parse(raw); } catch { /* 非 JSON 一律判失败 */ }
          if (!payload || typeof payload !== 'object') {
            done({ ok: false, detail: clipDetail(raw || ('非 JSON 响应 (HTTP ' + res.statusCode + ')')), meta: { requestId: '', sessionId: '' } });
            return;
          }
          const errText = payload.error
            ? (typeof payload.error === 'string'
                ? payload.error
                : (payload.error.message
                    ? (payload.error.code !== undefined ? `[${payload.error.code}] ${payload.error.message}` : String(payload.error.message))
                    : JSON.stringify(payload.error)))
            : null;
          const rawText = errText ?? payload.result?.content?.[0]?.text ?? raw;
          const ok = res.statusCode === 200 && !payload.error && payload.result?.isError !== true;
          done({ ok, detail: clipDetail(rawText), meta: extractMeta(payload, rawText) });
        });
      });
      totalTimer = setTimeout(() => {
        if (settled) return;
        req.destroy(new Error('RPC total timeout (' + effTimeout + 'ms)'));
      }, effTimeout);
      if (totalTimer && typeof totalTimer.unref === 'function') totalTimer.unref();
      req.on('timeout', () => req.destroy(new Error('RPC timeout')));
      req.on('error', (e) => done({ ok: false, detail: formatRpcError(e), meta: { requestId: '', sessionId: '' } }));
      req.write(body);
      req.end();
    } catch (e) {
      done({ ok: false, detail: formatRpcError(e), meta: { requestId: '', sessionId: '' } });
    }
  });
}

function pollReceipt(sessionId, requestId, waitMs) {
  return new Promise((resolve) => {
    let finished = false;
    const finish = (v) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(v);
    };
    const deadline = Date.now() + waitMs;
    const timer = setTimeout(() => finish({ receipt: null, error: '' }), waitMs);
    (async () => {
      while (!finished && Date.now() < deadline) {
        const rem = deadline - Date.now();
        if (rem <= 0) break;
        const step = rem <= POLL_INTERVAL_MS ? Math.max(1, Math.floor(rem / 2)) : POLL_INTERVAL_MS;
        await sleep(step);
        if (finished) return;
        const left = deadline - Date.now();
        if (left <= 0) break;
        const readRes = await rpc('inbox_read', {
          ...(sessionId ? { sessionId } : {}),
          requestId,
          limit: 1,
        }, left);
        if (finished) return;
        if (!readRes?.ok) {
          finish({ receipt: null, error: String(readRes?.detail || 'inbox_read 失败') });
          return;
        }
        if (hasReceipt(readRes)) {
          finish({ receipt: readRes, error: '' });
          return;
        }
      }
      finish({ receipt: null, error: '' });
    })().catch((e) => finish({ receipt: null, error: formatRpcError(e) }));
  });
}

const REPLY_OUT = {
  schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, detail: { type: 'string', required: true } } },
  render: (_a, v) => [{ type: 'text', text: (v?.ok ? 'OK｜' : '失败｜') + String(v?.detail ?? '') }],
};

// === 会话桥工具注册 ===
export function registerSessionBridge(ctx, deps = {}) {
  const LOGGER = deps.LOGGER;
  const offs = [];

  offs.push(ctx.tools.register(defineTool({
    name: 'maid_session',
    description: '跨会话互通统一入口(走本机 dsh-inbox MCP):list 列桌面端会话;send 投递消息并可选 waitMs(0~8000ms) 短等即时回执;read 按会话或 requestId 取回助手回复',
    parameters: {
      action: { type: 'string', required: true, description: 'list | send | read' },
      text: { type: 'string', description: 'send 用:要交给对方的正文（上限 32000 字）' },
      to: { type: 'string', description: 'send/read 用:目标会话 id,取自 list;send 省略默认最近更新会话,read 省略不限会话' },
      mode: { type: 'string', description: 'send 用:queue=排下一轮(默认),steer=插进当前轮' },
      from: { type: 'string', description: 'send 用:回程会话 id;缺省取本次调用所属会话' },
      waitMs: { type: 'integer', description: 'send 用:可选短等回执毫秒数,默认 0,上限钳制 8000;>0 时轮询 dsh-inbox 获取即时回执' },
      requestId: { type: 'string', description: 'read 用:投递时返回的 requestId' },
      limit: { type: 'integer', description: 'read 用:取最近几条,默认 1,范围 [1, 50]' },
    },
    output: REPLY_OUT,
    async execute(args = {}, context) {
      const action = String(args?.action ?? '').trim().toLowerCase();
      if (action === 'list') {
        const live = await rpc('inbox_list', {});
        const mine = resolveSessionId(context, { fallback: '', useEnv: true });
        const hint = mine ? '｜本会话 id=' + mine + '（投递时带上，对方才能回）' : '';
        if (!live.ok) return toReply(false, live.detail + hint);
        const body = /当前没有会话/.test(live.detail)
          ? '宿主登记表不列持久会话（宿主行为，非故障），用显式 id 仍可投递'
          : live.detail;
        return toReply(true, body + hint);
      }
      if (action === 'send') {
        const raw = String(args?.text ?? '');
        if (!raw.trim()) return toReply(false, 'send 缺少 text 正文');
        if (raw.length > TEXT_MAX) return toReply(false, 'send 正文超过长度上限（最多 ' + TEXT_MAX + ' 字，当前 ' + raw.length + ' 字）');
        const mine = resolveSessionId(context, { explicit: args?.from, fallback: '', useEnv: true });
        const text = mine && !raw.includes(mine) ? raw + '\n\n[from ' + mine + ']' : raw;
        const sendRes = await rpc('inbox_send', {
          text,
          ...(args?.to ? { sessionId: String(args.to) } : {}),
          ...(args?.mode ? { mode: String(args.mode) } : {}),
        });
        const waitMs = clampWaitMs(args?.waitMs);
        if (!sendRes.ok || waitMs <= 0) return toReply(sendRes.ok, sendRes.detail);
        const requestId = sendRes.meta?.requestId || '';
        if (!requestId) return toReply(true, sendRes.detail);
        const targetSid = args?.to ? String(args.to) : (sendRes.meta?.sessionId || '');
        const pollRes = await pollReceipt(targetSid, requestId, waitMs);
        if (pollRes.receipt) {
          return toReply(true, sendRes.detail + '\n[即时回执] ' + pollRes.receipt.detail);
        }
        const errNote = pollRes.error ? '（轮询异常：' + pollRes.error + '）' : '';
        return toReply(
          true,
          sendRes.detail + '\n[短等 ' + waitMs + 'ms 暂未收到回执' + errNote + '，可稍后用 maid_session({ action: "read", requestId: "' + requestId + '" }) 读取]'
        );
      }
      if (action === 'read') {
        const lim = clampLimit(args?.limit);
        const res = await rpc('inbox_read', {
          ...(args?.to ? { sessionId: String(args.to) } : {}),
          ...(args?.requestId ? { requestId: String(args.requestId) } : {}),
          ...(lim !== null ? { limit: lim } : {}),
        });
        return toReply(res.ok, res.detail);
      }
      return toReply(false, '未知 action：' + (action || '(空)') + '（仅支持 list／send／read）');
    },
  })));

  LOGGER?.info('会话互通注册返回：' + offs.map((o) => typeof o).join('/'));
  return () => { for (const off of offs) { try { off?.(); } catch { /* 可吞:卸载失败不影响加载 */ } } };
}
