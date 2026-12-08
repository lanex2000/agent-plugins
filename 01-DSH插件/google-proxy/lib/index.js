/**
 * 做什么:把谷歌域名的fetch交给本地代理,宿主其余请求照旧直连
 * 入口:apply(ctx)(宿主载入插件时调用)
 * 判据:重启后谷歌路由能出话;DeepSeek路由不受影响;兼容Request/URL输入与热重载卸载还原
 * 变更:2026-11-28 首版
 * 2026-11-28(Gemini 4 Neon): 兼容Request与URL对象,改用hostname精确匹配,支持HTTPS_PROXY/HTTP_PROXY覆盖并挂ctx.effect卸载还原(判据:node --check与Request/URL单测)
 * 2026-11-29(deepseek):补inject;只代理https;init过滤undefined且headers过undici.Headers;卸载走活动槽+透传
 * 2026-12-07(Gemini 4 Neon): activeAgent 改为 apply() 内局部变量 liveAgent 防热重载链式闭包复活,兼容小写 https_proxy/http_proxy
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
    // 2026-11-29:只认https——明文http打到谷歌域名本来就走不通，还会把带key的请求送进代理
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

/** 组装透传给undici.fetch的参数,完整保留Request的method/headers/body/signal */
function buildUndiciInit(input, init, agent, undici) {
  const isReq = input && typeof input === "object" && !(input instanceof URL) && typeof input.url === "string";
  const base = {};
  if (isReq) {
    if (input.method) base.method = input.method;
    // 2026-11-29:Headers取undici导出，别依赖全局(Node16无全局Headers，eslint no-undef也会红)
    if (input.headers) base.headers = new undici.Headers(input.headers);
    if (input.body != null) {
      base.body = input.body;
      base.duplex = "half";
    }
    if (input.signal) base.signal = input.signal;
  }
  // 2026-11-29:init里值为undefined的键不能原样塞进去——undici会把它当真值覆盖掉默认
  const extra = {};
  for (const [k, v] of Object.entries(init || {})) {
    if (v !== undefined) extra[k] = v;
  }
  const merged = { ...base, ...extra, dispatcher: agent };
  // 2026-11-29:headers统一过一遍undici.Headers，别把普通对象直接递给undici
  if (merged.headers != null) merged.headers = new undici.Headers(merged.headers);
  // 2026-12-02(Gemini 4 Neon):合并后method为GET/HEAD或body为空时删body与duplex防undici抛错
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
    // 2026-12-07(Gemini 4 Neon): 兼容小写 https_proxy/http_proxy
    const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || DEFAULT_PROXY_URL;
    const agent = new undici.ProxyAgent(proxyUrl);
    const original = globalThis.fetch;
    // 2026-12-07(Gemini 4 Neon): 改为 apply() 局部 liveAgent,卸载置 null,防热重载链式闭包复活
    let liveAgent = agent;
    const proxiedFetch = function proxiedFetch(input, init) {
      const url = extractUrl(input);
      const live = liveAgent;
      // 2026-11-29:槽被置空就整条透传——外层摘不掉时也不许打到已关闭的连接池
      if (!live || !shouldProxy(url)) {
        return original.call(globalThis, input, init);
      }
      // 走宿主自带的undici,内置fetch不认外部agent实例
      return undici.fetch(url, buildUndiciInit(input, init, live, undici));
    };
    globalThis.fetch = proxiedFetch;
    globalThis[INSTALLED] = true;
    if (ctx && typeof ctx.effect === "function") {
      ctx.effect(() => () => {
        if (globalThis.fetch === proxiedFetch) globalThis.fetch = original;
        // 2026-11-29:INSTALLED一律清掉，否则外层被别的插件包住时，下一次载入直接早退、插件等于死的
        delete globalThis[INSTALLED];
        // 2026-12-07(Gemini 4 Neon): 局部槽置 null 使旧闭包永久透传,再关连接池
        liveAgent = null;
        if (typeof agent.close === "function") {
          Promise.resolve(agent.close()).catch(() => { /* 可吞:卸载关闭代理连接池失败不阻断退出 */ });
        }
      });
    }
  } catch (error) {
    // 插件坏掉不该拖垮宿主启动,只留一行日志
    console.error("google-proxy:载入失败", error);
  }
}
