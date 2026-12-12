/**
 * 做什么:session-bridge —— 跨会话互通(列会话/投消息/读回执)，走本机 dsh-inbox MCP
 * 入口:registerSessionBridge(ctx, deps)
 * 判据:session_list 返回会话表;session_send 返回 requestId;session_read 能取回该 requestId 的回复
 * 变更:2026-12-08 新建(先走 sessionController.prompt 被拒);改走 inbox MCP;接入超时与 detail 截断
 * 2026-12-12 改用统一 resolveSessionId；加 256KB 响应流字节上限与 res.on('error')；session_list 在 live.ok===false 时透传失败不吞错
 * ⚠ 踩过:① sessionController.prompt 是内部低位接口,缺授权上下文一律 rejected;② render 必须放 output 里,放顶层能注册成功但不发面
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

function clipDetail(s) {
  const str = String(s ?? '');
  return str.length > DETAIL_MAX ? str.slice(0, DETAIL_MAX) + '...(已截断)' : str;
}

function rpc(toolName, args) {
  let token = '';
  try { token = String(readFileSync(TOKEN_PATH, 'utf8')).split(/\r?\n/)[0].trim(); } catch { /* 可吞:取不到 token 照发,由服务端回 401 */ }
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName, arguments: args || {} } });
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (settled) return; settled = true; resolve(v); };
    const req = request({
      ...ENDPOINT,
      method: 'POST',
      timeout: RPC_TIMEOUT_MS,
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
        const text = payload?.result?.content?.[0]?.text ?? raw;
        done({ ok: payload?.result?.isError !== true && res.statusCode === 200, detail: clipDetail(text) });
      });
    });
    req.on('timeout', () => req.destroy(new Error('RPC timeout')));
    req.on('error', (e) => done({ ok: false, detail: String(e?.message || e).slice(0, 300) }));
    req.write(body);
    req.end();
  });
}

const REPLY_OUT = {
  schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, detail: { type: 'string', required: true } } },
  render: (_a, v) => [{ type: 'text', text: (v?.ok ? 'OK｜' : '失败｜') + String(v?.detail ?? '') }],
};

export function registerSessionBridge(ctx, deps = {}) {
  const LOGGER = deps.LOGGER;
  const offs = [];

  offs.push(ctx.tools.register(defineTool({
    name: 'session_list',
    description: '列出桌面端会话(id/标题/更新时间),用于挑跨会话投递目标;走 dsh-inbox',
    parameters: {},
    output: REPLY_OUT,
    async execute(_args, context) {
      const live = await rpc('inbox_list', {});
      const mine = resolveSessionId(context, { fallback: '', useEnv: true });
      const hint = mine ? '｜本会话 id=' + mine + '（投递时带上，对方才能回）' : '';
      if (!live.ok) return { ok: false, detail: live.detail + hint };
      if (!/当前没有会话/.test(live.detail)) return { ok: true, detail: live.detail + hint };
      return { ok: true, detail: '宿主登记表不列持久会话（宿主行为，非故障），用显式 id 仍可投递' + hint };
    },
  })));

  offs.push(ctx.tools.register(defineTool({
    name: 'session_send',
    description: '把一条消息投进另一个 DSH 会话让那边开一轮;排队投递,对方处理完当前轮再接上',
    parameters: {
      text: { type: 'string', required: true, description: '要交给对方的正文' },
      to: { type: 'string', description: '目标会话 id,取自 session_list;尽量显式传入目标会话 id,避免盲投无关窗口(省略时默认投最近更新的会话)' },
      mode: { type: 'string', description: 'queue=排下一轮(默认),steer=插进当前轮' },
      from: { type: 'string', description: '回程会话 id;缺省取本次调用所属会话' },
    },
    output: REPLY_OUT,
    execute: (args, context) => {
      const mine = resolveSessionId(context, { explicit: args?.from, fallback: '', useEnv: true });
      const raw = String(args?.text ?? '');
      const text = mine && !raw.includes(mine) ? raw + '\n\n[from ' + mine + ']' : raw;
      return rpc('inbox_send', {
        text,
        ...(args?.to ? { sessionId: String(args.to) } : {}),
        ...(args?.mode ? { mode: String(args.mode) } : {}),
      });
    },
  })));

  offs.push(ctx.tools.register(defineTool({
    name: 'session_read',
    description: '取回被投递会话最近缓存的助手回复,可按 requestId 精确对应某次投递',
    parameters: {
      to: { type: 'string', description: '会话 id;省略则不限会话' },
      requestId: { type: 'string', description: '投递时返回的 requestId' },
      limit: { type: 'integer', description: '取最近几条,默认 1' },
    },
    output: REPLY_OUT,
    execute: (args) => rpc('inbox_read', {
      ...(args?.to ? { sessionId: String(args.to) } : {}),
      ...(args?.requestId ? { requestId: String(args.requestId) } : {}),
      ...(args?.limit ? { limit: Number(args.limit) } : {}),
    }),
  })));

  LOGGER?.info('会话互通注册返回：' + offs.map((o) => typeof o).join('/'));
  return () => { for (const off of offs) { try { off?.(); } catch { /* 可吞:卸载失败不影响加载 */ } } };
}
