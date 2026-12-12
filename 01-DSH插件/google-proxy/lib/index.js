/**
 * 做什么:把谷歌域名的fetch交给本地代理,宿主其余请求照旧直连
 * 入口:apply(ctx)(宿主载入插件时调用)
 * 判据:重启后谷歌路由能出话;DeepSeek路由不受影响;兼容Request/URL输入与热重载卸载还原
 * 变更:2026-11-28 首版
 * 2026-11-28(Gemini 4 Neon): 兼容Request与URL对象,改用hostname精确匹配,支持HTTPS_PROXY/HTTP_PROXY覆盖并挂ctx.effect卸载还原
 * 2026-11-29(deepseek):补inject;只代理https;init过滤undefined且headers过undici.Headers;卸载走活动槽+透传
 * 2026-12-07(Gemini 4 Neon): activeAgent 改为 apply() 内局部变量 liveAgent 防热重载链式闭包复活,兼容小写 https_proxy/http_proxy
 * 2026-12-12: buildUndiciInit 按白名单全量透传 Request 字段并在出口单次归一 headers/duplex
 * ⚠ 踩过:Node的fetch不读系统代理,直接url.includes会误伤查询参数,覆盖globalThis.fetch不还原会在热重载时叠层
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const DEFAULT_PROXY_URL = "http://127.0.0.1:7890";
const PROXIED_HOSTS = new Set([
  "generativelanguage.googleapis.com",
  "www.googleapis.com",
  "aiplatform.googleapis.com",
]);
const REQUEST_PASSTHROUGH_FIELDS = [
  "method",
  "headers",
  "body",
  "signal",
  "redirect",
  "credentials",
  "cache",
  "mode",
  "referrer",
  "referrerPolicy",
  "integrity",
  "keepalive",
];
const INSTALLED = Symbol.for("dsh.googleProxy.installed");

export const name = "google-proxy";
export const inject = [];

/** 从字符串、URL实例或Request对象提取目标URL文本 */
function extractUrl(input) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input.url === "string") return input.url;
  return "";
}

/** 仅按解析后的hostname精确匹配,防止查询参数或路径伪造 */
function shouldProxy(url) {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && PROXIED_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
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

/** 按白名单透传Request字段并叠加init,出口单次归一headers与body/duplex */
function buildUndiciInit(input, init, agent, undici) {
  const merged = {};
  const isReq = input && typeof input === "object" && !(input instanceof URL) && typeof input.url === "string";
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
  merged.dispatcher = agent;
  if (merged.headers != null) merged.headers = new undici.Headers(merged.headers);
  const method = String(merged.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || merged.body == null) {
    delete merged.body;
    delete merged.duplex;
  } else if (!merged.duplex) {
    merged.duplex = "half";
  }
  return merged;
}

export function apply(ctx) {
  if (globalThis[INSTALLED] === true) return;
  try {
    const requireFromRuntime = runtimeRequire();
    const undici = requireFromRuntime("undici");
    const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || DEFAULT_PROXY_URL;
    const agent = new undici.ProxyAgent(proxyUrl);
    const original = globalThis.fetch;
    // apply()局部槽,卸载置null使旧闭包永久透传,防热重载链式闭包复活
    let liveAgent = agent;
    const proxiedFetch = function proxiedFetch(input, init) {
      const url = extractUrl(input);
      const live = liveAgent;
      if (!live || !shouldProxy(url)) {
        return original.call(globalThis, input, init);
      }
      return undici.fetch(url, buildUndiciInit(input, init, live, undici));
    };
    globalThis.fetch = proxiedFetch;
    globalThis[INSTALLED] = true;
    if (ctx && typeof ctx.effect === "function") {
      ctx.effect(() => () => {
        if (globalThis.fetch === proxiedFetch) globalThis.fetch = original;
        delete globalThis[INSTALLED];
        liveAgent = null;
        if (typeof agent.close === "function") {
          Promise.resolve(agent.close()).catch(() => { /* 可吞:卸载关闭代理连接池失败不阻断退出 */ });
        }
      });
    }
  } catch (error) {
    console.error("google-proxy:载入失败", error);
  }
}
