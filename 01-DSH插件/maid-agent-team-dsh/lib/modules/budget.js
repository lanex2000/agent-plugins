/**
 * 做什么:budget.js —— token水位测量(2026-10-27 · 只测不调):挂llm/stream sinkhole透传，只记usage
 * 入口:usageRow、createObserver、mount
 * 判据:node --check；裸跑与挂观察者chunk深比全等、completion逐字相同；落盘jsonl字段齐
 *   (ts,pid,pane,prompt,cacheRead,completion,delta)，嵌套两层只记1行；变异吞一个delta ⇒ 全等=false能红
 * 变更:2026-11-23 纠正头块错位(做什么与判据串成一行)；2026-10-28 补五段头与「可吞:」注释
 * 2026-12-17(Gemini 4 Neon): v10 last 改按 sessionId 分桶的有限 Map(上限128)，防跨会话 delta 串扰
 * ⚠ 踩过:见文内带 ⚠ 的段落(逐条都在注释里)
 * modules/budget.js —— token水位测量(2026-10-27 · 只测不调)
 *
 * 挂llm/stream **sinkhole透传**(不改chunk、不拦工具、不改参数、不注入提示)，
 * 从usage块取prompt / cacheRead / completion记一行JSONL，阈值分档等两周数据再谈
 *
 * 字段名照dsh-cost-meter实测(~/dsh/profiles/desktop/node_modules/dsh-cost-meter/lib):
 * usage的键是inputTokens / outputTokens / cacheReadTokens ⇒ 这里兼容两种写法，
 * prompt = usage.promptTokens ?? usage.inputTokens，completion同源，别只认一种
 *
 * 为什么要ALS深度标记:包装路由(modlens等)在自己stream() 体内再调一次ctx.llm.stream()，
 * 瀑布每层都会走到本监听器 ⇒ 一次请求记 3 行、水位高估三倍，内层只透传不记账
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { makeJsonlWriter } from "../../../_shared/core/obs-writer.mjs";
import { resolveSessionId } from "../../../_shared/core/session-id.mjs";
import { join } from "node:path";
import { PLUGIN_ROOT } from "../core/paths.js";

const DEPTH = new AsyncLocalStorage();
const DEFAULT_DIR = () => process.env.DSH_BUDGET_LOG_DIR || join(PLUGIN_ROOT, "..", "_logs");
const MAX_SESSION_BUCKETS = 128;

/** 把usage折成一行(纯函数，探针直接量；delta由调用方给) */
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
