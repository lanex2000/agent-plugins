/**
 * 做什么:budget.js —— token 水位测量(只测不调:挂 llm/stream sinkhole 透传,兼容 promptTokens/inputTokens 与 completionTokens/outputTokens)
 * 入口:usageRow、createObserver、mount
 * 判据:node --check；裸跑与挂观察者 chunk 深比全等、completion 逐字相同；落盘 jsonl 字段齐(ts,pid,pane,prompt,cacheRead,completion,delta)
 * 变更:2026-10-28 补五段头；2026-11-23 纠头块错位；2026-12-17(Gemini 4 Neon) last 改按 sessionId 分桶的有限 Map(上限 128)防跨会话串扰
 * ⚠ 踩过:宿主把监听器急切串联,next() 必须在 DEPTH.run 内调用,否则嵌套路由(如 modlens)一次请求会记多行
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { makeJsonlWriter } from "../../../_shared/core/obs-writer.mjs";
import { resolveSessionId } from "../../../_shared/core/session-id.mjs";
import { join } from "node:path";
import { PLUGIN_ROOT } from "../core/paths.js";

// === 常量与上下文 ===
const DEPTH = new AsyncLocalStorage();
const DEFAULT_DIR = () => process.env.DSH_BUDGET_LOG_DIR || join(PLUGIN_ROOT, "..", "_logs");
const MAX_SESSION_BUCKETS = 128;

/** 把usage折成一行(纯函数，探针直接量；delta由调用方给) */
// === 用量行与观察器 ===
export function usageRow(usage, pane, delta) {
  const prompt = Number(usage?.promptTokens ?? usage?.inputTokens) || 0;
  const cacheRead = Number(usage?.cacheReadTokens) || 0;
  const completion = Number(usage?.completionTokens ?? usage?.outputTokens) || 0;
  return { pid: process.pid, pane: String(pane ?? "?"), prompt, cacheRead, completion, delta };
}

/** 造观察者；write注入(探针换内存sink) */
export function createObserver(write, paneOf) {
  const lastBySid = new Map();
  return function observe(options, next) {
 // ⚠ 2026-10-27 实测:next() 必须在深度标记内调用，宿主把监听器**急切**串起来(外层一进
 // 就调next() 拉下一条)，若在标记外调用，内层监听器入口读不到标记 ⇒ 同一次请求记两行
 // cost-meter的写法是「适配器在pull体内再发llm.stream()」，那种嵌套天然在标记内；
 // 本件要兼容急切串联，故把next() 也包进DEPTH.run
    const downstream = DEPTH.run(1, () => next());
    if (DEPTH.getStore() !== undefined) return downstream;   // 内层：透传不记账
    return (async function* budgetStream() {
      let usage = null;
      let it;
      let done = false;
      try {
        it = downstream[Symbol.asyncIterator]();
        for (;;) {
          const r = await DEPTH.run(1, () => it.next());
          if (r.done) break;
          if (r.value?.type === "usage" && r.value.usage != null) usage = r.value.usage;
          yield r.value;   // 原样吐出，一个字节都不改
        }
        done = true;
      } finally {
 // 手写for(；；) 没有for-await的自动关闭:消费方提前break时必须把return() 传下去，
 // 否则上游HTTP流会跑完(供应商照计token，usage却没人读)
        if (!done) { try { await it?.return?.(); } catch { /* 可吞：流已被放弃，关闭失败无补救且不该挡返回 */ } }
        if (usage !== null) {
          const sid = resolveSessionId(options, { fallback: "global" });
          const prev = lastBySid.get(sid) ?? 0;
          const row = usageRow(usage, paneOf(options), 0);
          row.delta = prev ? row.prompt - prev : 0;   // 本次 prompt − 上次(首行记 0)
          if (lastBySid.has(sid)) lastBySid.delete(sid);
          lastBySid.set(sid, row.prompt);
          while (lastBySid.size > MAX_SESSION_BUCKETS) {
            const oldest = lastBySid.keys().next().value;
            if (oldest === undefined) break;
            lastBySid.delete(oldest);
          }
          write(row);
        }
      }
    })();
  };
}

const paneOf = () => String(process.env.WEZTERM_PANE ?? "dsh");

/** 挂载；开关DSH_BUDGET_OFF=1 或config.enabled=false */
// === 预算日志挂载 ===
export function mount(ctx, config = {}) {
  if (config.enabled === false || process.env.DSH_BUDGET_OFF === "1") return { enabled: false, reason: "disabled" };
  if (typeof ctx?.on !== "function") return { enabled: false, reason: "no-on" };
  const write = makeJsonlWriter({ dir: DEFAULT_DIR, prefix: "budget" });
  const offStream = ctx.on("llm/stream", createObserver(write, paneOf));
  // 2026-11-29:热重载要把监听解掉，否则旧实例的观察者一直挂在流上
  if (typeof ctx?.effect === "function") {
    ctx.effect(() => () => { if (typeof offStream === "function") offStream(); });
  }
  return { enabled: true };
}
