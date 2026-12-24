/**
 * 做什么:把谷歌域名的 fetch 交给本地代理,宿主其余请求照旧直连
 * 入口:name、inject、apply(ctx, config = {})
 * 判据:重启后谷歌路由能出话;DeepSeek 路由不受影响;兼容 Request/URL 输入与热重载卸载还原;白名单内 301/302/303/307/308 安全跟随
 * 变更:2026-12-17(Gemini 4 Neon): hostname 精确匹配 https 域名(含 oauth2/storage 与 config.extraHosts);支持 config.proxyUrl 与大小写 https_proxy/http_proxy(仅允许 http:/https:,明确提示 socks5 不支持);单槽委托热重载重建 agent 并更新配置,未绑定 ctx.effect dispose 的旧 agent 显式 close;headersTimeout/bodyTimeout 放宽至 300s;底层强制 redirect=manual 防跨域名透出,安全跟随层尊重调用方 manual/error 策略并兼容 AsyncIterable 流式 body;统一使用 new undici.Headers
 * ⚠ 踩过:Node 的 fetch 不读系统代理,直接 url.includes 会误伤查询参数,覆盖 globalThis.fetch 不还原会在热重载时叠层
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

// === 代理常量与域名白名单 ===
const DEFAULT_PROXY_URL = "http://127.0.0.1:7890";
const PROXY_CONNECT_TIMEOUT_MS = 15_000;
const PROXY_HEADERS_TIMEOUT_MS = 300_000; // 60s 过短会误杀 Gemini 长思考首包,放宽至 300s
const PROXY_BODY_TIMEOUT_MS = 300_000;
const MAX_WHITELIST_REDIRECTS = 3;
const PROXIED_HOSTS = new Set([
  "generativelanguage.googleapis.com",
  "www.googleapis.com",
  "aiplatform.googleapis.com",
  "oauth2.googleapis.com",
  "storage.googleapis.com",
]);
const REQUEST_PASSTHROUGH_FIELDS = [
  "method",
  "headers",
  "body",
  "signal",
  "credentials",
  "cache",
  "mode",
  "referrer",
  "referrerPolicy",
  "integrity",
  "keepalive",
];
const SLOT = Symbol.for("dsh.googleProxy.slot");

export const name = "google-proxy";
export const inject = [];

// === 域名判断与代理地址解析 ===
/** 合并默认白名单主机与 config.extraHosts */
function buildHostSet(extraHosts) {
  const hosts = new Set(PROXIED_HOSTS);
  if (Array.isArray(extraHosts)) {
    for (const h of extraHosts) {
      const norm = String(h || "").trim().toLowerCase();
      if (norm) hosts.add(norm);
    }
  }
  return hosts;
}

/** 从字符串、URL实例或Request对象提取目标URL文本 */
function extractUrl(input) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input.url === "string") return input.url;
  return "";
}

/** 脱敏代理地址里的 user:pass@ 凭据,避免写入异常或日志 */
function maskProxyUrl(raw) {
  return String(raw ?? "").replace(/(:\/\/)([^/@\s]+)@/, "$1***@");
}

/** 轻量 NO_PROXY/no_proxy 匹配: 支持 *、精确主机、.suffix 与 domain 后缀 */
function isNoProxyHost(hostname) {
  const raw = String(process.env.NO_PROXY ?? process.env.no_proxy ?? "").trim();
  if (!raw) return false;
  const host = String(hostname || "").toLowerCase();
  for (const part of raw.split(",")) {
    const rule = part.trim().toLowerCase().replace(/:\d+$/, "");
    if (!rule) continue;
    if (rule === "*") return true;
    const bare = rule.startsWith(".") ? rule.slice(1) : rule;
    if (host === bare || host.endsWith("." + bare)) return true;
  }
  return false;
}

/** 仅按解析后的hostname精确匹配,且限制标准HTTPS端口并遵守NO_PROXY */
function shouldProxy(url, hosts = PROXIED_HOSTS) {
  if (!url) return false;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") return false;
    if (u.port !== "" && u.port !== "443") return false;
    const host = u.hostname.toLowerCase();
    if (!hosts.has(host)) return false;
    if (isNoProxyHost(host)) return false;
    return true;
  } catch {
    return false;
  }
}

/** 解析并校验代理地址,优先 config.proxyUrl,仅允许合法 http:/https: URL */
function resolveProxyUrl(configProxyUrl) {
  const candidates = [
    configProxyUrl,
    process.env.HTTPS_PROXY,
    process.env.https_proxy,
    process.env.HTTP_PROXY,
    process.env.http_proxy,
    DEFAULT_PROXY_URL,
  ];
  const raw = candidates.map((v) => String(v ?? "").trim()).find(Boolean) || DEFAULT_PROXY_URL;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`google-proxy:无效代理地址 ${maskProxyUrl(raw)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `google-proxy:代理协议仅支持 http:/https:,收到 ${parsed.protocol}(undici ProxyAgent 不支持 socks5,请改配本地 HTTP 代理端口如 http://127.0.0.1:7890)`,
    );
  }
  return parsed.href;
}

/** 宿主安装目录不确定,按候选根逐个试,能解析出undici的才算数 */
function runtimeRequire() {
  const roots = [];
  if (process.env.DSH_DESKTOP_DSH_DIR) roots.push(process.env.DSH_DESKTOP_DSH_DIR);
  if (typeof process.resourcesPath === "string" && process.resourcesPath !== "") {
    roots.push(join(process.resourcesPath, "app.asar", "dsh"));
  }
  const entry = process.argv[1] ?? "";
  const asarAt = entry.indexOf("app.asar");
  if (asarAt > 0) roots.push(join(entry.slice(0, asarAt), "app.asar", "dsh"));
  let dir = dirname(process.execPath);
  for (let hop = 0; hop < 5; hop += 1) {
    roots.push(join(dir, "resources", "app.asar", "dsh"));
    roots.push(join(dir, "app.asar", "dsh"));
    dir = dirname(dir);
  }
  for (const root of roots) {
    try {
      const requireFromRoot = createRequire(join(root, "package.json"));
      requireFromRoot.resolve("undici");
      return requireFromRoot;
    } catch {
      continue;
    }
  }
  try {
    const fallbackReq = createRequire(import.meta.url);
    fallbackReq.resolve("undici");
    return fallbackReq;
  } catch { /* fall through */ }
  throw new Error("google-proxy:没有找到带undici的dsh运行时根目录");
}

// === 请求构建与安全重定向 ===
/** 按白名单透传Request字段并叠加init,底层强制 redirect=manual 防 3xx 绕过白名单,同时保留调用方 redirect 策略供安全跟随层执行 */
function buildUndiciInit(input, init, agent, undici) {
  const merged = {};
  const isReq = input && typeof input === "object" && !(input instanceof URL) && typeof input.url === "string";
  const origBody = isReq ? input.body : null;
  if (isReq) {
    for (const field of REQUEST_PASSTHROUGH_FIELDS) {
      if (input[field] !== undefined) merged[field] = input[field];
    }
  }
  if (init && typeof init === "object") {
    for (const [k, v] of Object.entries(init)) {
      if (v !== undefined) merged[k] = v;
    }
  }
  const callerRedirect = String(
    (init && typeof init === "object" && init.redirect !== undefined ? init.redirect : undefined)
    ?? (isReq && input.redirect !== undefined ? input.redirect : undefined)
    ?? "follow",
  ).toLowerCase();
  // 底层强制 manual,避免 3xx Location 跳转到非白名单域名时继续借代理通道透出
  merged.redirect = "manual";
  merged.dispatcher = agent;
  if (merged.headers != null) merged.headers = new undici.Headers(merged.headers);
  const method = String(merged.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || merged.body == null) {
    delete merged.body;
    delete merged.duplex;
  } else if (!merged.duplex) {
    merged.duplex = "half";
  }
  if (origBody && origBody !== merged.body && typeof origBody.cancel === "function") {
    Promise.resolve(origBody.cancel()).catch(() => { /* 可吞:取消被覆盖旧流失败不阻断请求 */ });
  }
  return { init: merged, redirectMode: callerRedirect };
}

/** 在白名单域名内安全跟随 301/302/303/307/308 重定向(尊重调用方 manual/error 策略,非白名单直接返回原 3xx 防止 SSRF 透出) */
async function fetchWithSafeRedirects(url, reqSpec, undici, hosts = PROXIED_HOSTS) {
  let currentUrl = url;
  let currentInit = reqSpec.init;
  const redirectMode = reqSpec.redirectMode || "follow";
  for (let hop = 0; hop <= MAX_WHITELIST_REDIRECTS; hop += 1) {
    const res = await undici.fetch(currentUrl, currentInit);
    const status = res?.status ?? 0;
    const isRedirect = [301, 302, 303, 307, 308].includes(status);
    if (!isRedirect) return res;
    if (redirectMode === "manual") return res;
    if (redirectMode === "error") {
      if (res.body && typeof res.body.cancel === "function") {
        Promise.resolve(res.body.cancel()).catch(() => { /* 可吞:取消响应体失败不影响抛错 */ });
      }
      throw new TypeError(`google-proxy: redirect mode is 'error' (status=${status})`);
    }
    if (hop === MAX_WHITELIST_REDIRECTS) return res;
    const loc = res.headers?.get?.("location");
    if (!loc) return res;
    let nextUrl;
    try {
      nextUrl = new URL(loc, currentUrl).href;
    } catch {
      return res;
    }
    if (!shouldProxy(nextUrl, hosts)) return res;
    // 按 Fetch 规范: 303(非 HEAD 改 GET)或 POST 遇 301/302 改 GET 并剥 body; 其余保留 body 的 3xx 遇流式 body(ReadableStream 或 AsyncIterable)不可重放则直接返回原响应
    const curMethod = String(currentInit.method || "GET").toUpperCase();
    const shouldDropBody = status === 303 || ((status === 301 || status === 302) && curMethod === "POST");
    const isStreamBody = Boolean(
      currentInit.body
      && typeof currentInit.body === "object"
      && (typeof currentInit.body.getReader === "function" || typeof currentInit.body[Symbol.asyncIterator] === "function"),
    );
    if (!shouldDropBody && isStreamBody) return res;
    if (res.body && typeof res.body.cancel === "function") {
      Promise.resolve(res.body.cancel()).catch(() => { /* 可吞:重定向旧响应体取消失败不影响后续跳 */ });
    }
    const nextInit = { ...currentInit };
    const nextHeaders = new undici.Headers(currentInit.headers || undefined);
    if (shouldDropBody) {
      if (status !== 303 || curMethod !== "HEAD") nextInit.method = "GET";
      delete nextInit.body;
      delete nextInit.duplex;
      nextHeaders.delete("content-length");
      nextHeaders.delete("content-type");
    }
    // 跨 origin 跳转剥离敏感认证头,防止凭据透传或干扰 GCS 签名 URL
    try {
      if (new URL(nextUrl).origin !== new URL(currentUrl).origin) {
        nextHeaders.delete("authorization");
        nextHeaders.delete("proxy-authorization");
        nextHeaders.delete("x-goog-api-key");
        nextHeaders.delete("cookie");
      }
    } catch { /* 可吞:URL 解析已在上文校验 */ }
    nextInit.headers = nextHeaders;
    currentUrl = nextUrl;
    currentInit = nextInit;
  }
}

/** 安全关闭被替换且无dispose兜底的旧ProxyAgent(失败静默吞掉,不影响新实例) */
function closeAgentQuietly(agent) {
  try {
    if (agent && typeof agent.close === "function") {
      Promise.resolve(agent.close()).catch(() => { /* 可吞:旧代理连接池关闭失败不阻断新实例 */ });
    }
  } catch { /* 可吞:同步close异常不影响新实例 */ }
}

// === 插件挂载与fetch劫持 ===
export function apply(ctx, config = {}) {
  const existing = globalThis[SLOT];
  // 热重载重建 agent 并写回同一 slot,代理 URI/超时配置才会更新(单槽委托仍防叠层)
  try {
    const requireFromRuntime = runtimeRequire();
    const undici = requireFromRuntime("undici");
    const proxyUrl = resolveProxyUrl(config?.proxyUrl);
    const hosts = buildHostSet(config?.extraHosts);
    const agent = new undici.ProxyAgent({
      uri: proxyUrl,
      connectTimeout: PROXY_CONNECT_TIMEOUT_MS,
      headersTimeout: PROXY_HEADERS_TIMEOUT_MS,
      bodyTimeout: PROXY_BODY_TIMEOUT_MS,
    });

    // 单槽委托:仅当原槽位仍在调用链顶且未被外层直接覆写脱离时复用
    let slot = existing && globalThis.fetch === existing.wrapper ? existing : null;
    if (slot) {
      // 被替换的旧 agent 若旧槽未绑定 ctx.effect dispose(无 effect 重复 apply),在此显式回收防连接池孤儿;已绑定 dispose 的交给旧 cleanup 收尾
      const prevAgent = slot.agent;
      if (prevAgent && prevAgent !== agent && !(slot.disposeBound && slot.disposeBound.has(prevAgent))) closeAgentQuietly(prevAgent);
      slot.agent = agent;
      slot.undici = undici;
      slot.hosts = hosts;
      slot.active = true;
    } else {
      if (existing) {
        const prevAgent = existing.agent;
        existing.active = false;
        existing.agent = null;
        if (prevAgent && prevAgent !== agent && !(existing.disposeBound && existing.disposeBound.has(prevAgent))) closeAgentQuietly(prevAgent);
      }
      const original = globalThis.fetch;
      slot = { active: true, agent, undici, hosts, original, wrapper: null };
      const proxiedFetch = async function proxiedFetch(input, init) {
        const url = extractUrl(input);
        const activeHosts = slot.hosts || PROXIED_HOSTS;
        if (!slot.active || !slot.agent || !shouldProxy(url, activeHosts)) {
          return slot.original.call(globalThis, input, init);
        }
        return fetchWithSafeRedirects(url, buildUndiciInit(input, init, slot.agent, slot.undici), slot.undici, activeHosts);
      };
      slot.wrapper = proxiedFetch;
      globalThis.fetch = proxiedFetch;
      globalThis[SLOT] = slot;
    }

    if (ctx && typeof ctx.effect === "function") {
      if (!slot.disposeBound) slot.disposeBound = new WeakSet();
      slot.disposeBound.add(agent);
      ctx.effect(() => () => {
        try { slot.disposeBound?.delete(agent); } catch { /* 可吞:清理标记失败不影响卸载 */ }
        if (slot.agent === agent) {
          slot.active = false;
          slot.agent = null;
          if (globalThis.fetch === slot.wrapper) {
            globalThis.fetch = slot.original;
            delete globalThis[SLOT];
          }
        }
        closeAgentQuietly(agent);
      });
    }
    const safeProxy = maskProxyUrl(proxyUrl);
    if (typeof ctx?.logger?.info === "function") {
      ctx.logger.info(`google-proxy:已挂载(proxy=${safeProxy}, hosts=${hosts.size})`);
    }
  } catch (error) {
    const safeMsg = maskProxyUrl(error?.message || error);
    const errOut = error instanceof Error ? new Error(safeMsg) : safeMsg;
    if (typeof ctx?.logger?.error === "function") {
      ctx.logger.error("google-proxy:载入失败(谷歌请求将退回直连,请检查代理配置)", errOut);
    } else {
      console.error("google-proxy:载入失败(谷歌请求将退回直连,请检查代理配置)", errOut);
    }
  }
}
