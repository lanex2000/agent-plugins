/**
 * 做什么:把谷歌域名的fetch交给本地代理,宿主其余请求照旧直连
 * 入口:apply(ctx, config)(宿主载入插件时调用)
 * 判据:重启后谷歌路由能出话;DeepSeek路由不受影响;兼容Request/URL输入与热重载卸载还原;白名单内307/308安全跟随
 * 变更:2026-11-28 首版
 * 2026-11-28(Gemini 4 Neon): 兼容Request与URL对象,改用hostname精确匹配,支持HTTPS_PROXY/HTTP_PROXY覆盖并挂ctx.effect卸载还原
 * 2026-11-29(deepseek):补inject;只代理https;init过滤undefined且headers过undici.Headers;卸载走活动槽+透传
 * 2026-12-07(Gemini 4 Neon): activeAgent 改为 apply() 内局部变量 liveAgent 防热重载链式闭包复活,兼容小写 https_proxy/http_proxy
 * 2026-12-12: 强制 redirect=manual 防跨域名重定向上代理;校验 http:/https: proxyUrl 并设 ProxyAgent 超时;覆盖 body 时取消旧流;保留单槽委托防热重载叠层
 * 变更:2026-12-14: PROXY_HEADERS_TIMEOUT_MS 60s→300s防误杀Gemini长思考首包;热重载existing.active时不再空return,重建agent并更新同槽代理URI
 * 变更:2026-12-14(终审返工): 旧槽未绑定ctx.effect dispose时覆盖/清空前显式close旧ProxyAgent;已绑定dispose的仍由旧cleanup收尾防重复误伤
 * 变更:2026-12-16(Gemini 4 Neon): 补 bodyTimeout=300s 防流式大包中断;扩充 oauth2/storage 白名单主机;对白名单内 307/308 重定向安全跟随(最多3跳);明确提示 socks5 不受支持避免静默直连误判
 * 变更:2026-12-17(Gemini 4 Neon): v10 尊重调用方 redirect 策略(manual/error);isStreamBody 兼容 Symbol.asyncIterator;统一使用 new undici.Headers;apply(ctx, config = {}) 支持 config.proxyUrl 与 config.extraHosts
 * ⚠ 踩过:Node的fetch不读系统代理,直接url.includes会误伤查询参数,覆盖globalThis.fetch不还原会在热重载时叠层
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const DEFAULT_PROXY_URL = "http://127.0.0.1:7890";
const PROXY_CONNECT_TIMEOUT_MS = 15_000;
const PROXY_HEADERS_TIMEOUT_MS = 300_000; // 2026-12-14: 60s过短会误杀Gemini长思考首包,放宽至300s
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

/** 仅按解析后的hostname精确匹配,防止查询参数或路径伪造 */
function shouldProxy(url, hosts = PROXIED_HOSTS) {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && hosts.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** 解析并校验代理地址,优先 config.proxyUrl,仅允许合法 http:/https: URL */
function resolveProxyUrl(configProxyUrl) {
  const raw = String(
    configProxyUrl
    || process.env.HTTPS_PROXY
    || process.env.https_proxy
    || process.env.HTTP_PROXY
    || process.env.http_proxy
    || DEFAULT_PROXY_URL,
  ).trim();
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`google-proxy:无效代理地址 ${raw}`);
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
  throw new Error("google-proxy:没有找到带undici的dsh运行时根目录");
}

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

/** 在白名单域名内安全跟随 307/308/302/301 重定向(尊重调用方 manual/error 策略,非白名单直接返回原 3xx 防止 SSRF 透出) */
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
    // 按 Fetch 规范: 303 或 POST 遇 301/302 改 GET 并剥 body; 其余保留 body 的 3xx 遇流式 body(ReadableStream 或 AsyncIterable)不可重放则直接返回原响应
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
      nextInit.method = "GET";
      delete nextInit.body;
      delete nextInit.duplex;
      nextHeaders.delete("content-length");
      nextHeaders.delete("content-type");
    }
    // 跨 origin 跳转剥离敏感认证头,防止凭据透传或干扰 GCS 签名 URL
    try {
      if (new URL(nextUrl).origin !== new URL(currentUrl).origin) {
        nextHeaders.delete("authorization");
        nextHeaders.delete("x-goog-api-key");
        nextHeaders.delete("cookie");
      }
    } catch { /* 可吞:URL 解析已在上文校验 */ }
    nextInit.headers = nextHeaders;
    currentUrl = nextUrl;
    currentInit = nextInit;
  }
}

/** 安全关闭被替换且无dispose兜底的旧ProxyAgent(失败只记日志,不影响新实例) */
function closeAgentQuietly(agent) {
  try {
    if (agent && typeof agent.close === "function") {
      Promise.resolve(agent.close()).catch(() => { /* 可吞:旧代理连接池关闭失败不阻断新实例 */ });
    }
  } catch { /* 可吞:同步close异常不影响新实例 */ }
}

export function apply(ctx, config = {}) {
  const existing = globalThis[SLOT];
  // 2026-12-14: 不再因existing.active直接return;热重载重建agent并写回同一slot,代理URI/超时配置才会更新(单槽委托仍防叠层)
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

    // 单槽委托:仅当原槽位仍在调用链顶(或处于活跃链)且未被外层直接覆写脱离时复用
    let slot = existing && globalThis.fetch === existing.wrapper ? existing : null;
    if (slot) {
      // 2026-12-14终审返工: 被替换的旧agent若旧槽未绑定ctx.effect dispose(无effect重复apply),在此显式回收防连接池孤儿;已绑定dispose的交给旧cleanup收尾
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
  } catch (error) {
    console.error("google-proxy:载入失败(谷歌请求将退回直连,请检查代理配置)", error);
  }
}
