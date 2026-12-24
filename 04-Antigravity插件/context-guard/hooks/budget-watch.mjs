/**
 * 做什么: context-guard PreInvocation 上下文水位监控——读取 transcript 末尾估算 token 占比,在 65%/80%/90% 阈值一次性注入省流或收口提示
 * 入口: node hooks/budget-watch.mjs (stdin JSON: {conversationId, transcriptPath})
 * 判据: node --check hooks/budget-watch.mjs; verify-agy-plugins.mjs 中 budget-watch 探针 PASS
 * 变更: 2026-12-14 架构升级: 复用 state.tx* 增量偏移; 末窗 128KB->512KB->2MB 逐级回退 + CHECKPOINT 屏障 + <50% 低水位自愈
 * ⚠ 踩过: 倒扫遇到 CHECKPOINT 必须立即返回 null,严禁越过压缩点读旧 PLANNER_RESPONSE 毒化新一轮 alerted; 锁超时必须跳过告警防刷屏
 */
import {
  acquireStateLock,
  syncCompactions,
  loadState,
  readStdinJson,
  readTailText,
  saveState,
} from "./lib.mjs";

// === 阈值常量与输出辅助 ===
const _rawWin = Number(process.env.CONTEXT_GUARD_WINDOW);
const WINDOW_TOKENS = Number.isFinite(_rawWin) && _rawWin >= 1 ? Math.floor(_rawWin) : 512000;
const THRESHOLDS = [
  { pct: 65, level: "warn" },
  { pct: 80, level: "high" },
  { pct: 90, level: "critical" },
];

function out(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

// 先读末 128KB;若被大工具输出挤出 PLANNER_RESPONSE,按 512KB -> 2MB 回退;遇到 CHECKPOINT 立即止步返回 null
const TAIL_SCAN_WINDOWS = [131072, 524288, 2097152];
const SELF_HEAL_PCT = 50;
// === 尾部扫描与用量读取 ===
function getLatestTokenUsage(transcriptPath) {
  for (const win of TAIL_SCAN_WINDOWS) {
    const tail = readTailText(transcriptPath, win);
    if (!tail) continue;
    const lines = tail.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const ln = lines[i];
      if (!ln) continue;
      if (ln.includes('"CHECKPOINT"')) {
        try {
          if (JSON.parse(ln)?.type === "CHECKPOINT") return null;
        } catch {
          // ignore partial/malformed line
        }
      }
      if (!ln.includes('"PLANNER_RESPONSE"')) continue;
      try {
        const obj = JSON.parse(ln);
        if (obj?.type === "PLANNER_RESPONSE") {
          const inp = Number(obj.input_tokens) || 0;
          const cache = Number(obj.cache_read_tokens) || 0;
          const total = inp + cache;
          if (total > 0) {
            return { input: inp, cache, total, model: obj.model || "" };
          }
        }
      } catch {
        // skip partial first line or malformed entry
      }
    }
    if (Buffer.byteLength(tail) < win) break;
  }
  return null;
}

function fmtK(n) {
  return `${Math.round(n / 1000)}K`;
}

/** tx字段+compaction计数快照:用来判断本轮syncCompactions是否真的改了需要持久化的状态 */
function stateTxKey(state) {
  return JSON.stringify([state.compactions, state.txPath, state.txSize, state.txMtimeMs, state.txCarry]);
}

// === 预算监测主入口 ===
function main() {
  const payload = readStdinJson();
  const transcriptPath = payload?.transcriptPath;
  if (!transcriptPath) return out({});

  const convId = payload?.conversationId || "default";
  const release = acquireStateLock(convId);
  try {
    // 锁获取失败时跳过告警注入，防止无法持久化 alerted 导致次轮刷屏
    if (!release.acquired) return out({});

    const state = loadState(convId);
    const prevCompactions = state.compactions;
    const txBefore = stateTxKey(state);
    // 复用会话 state 中的持久化偏移,只扫新增字节并回写 tx 字段
    const compactions = syncCompactions(state, transcriptPath);
    let stateDirty = txBefore !== stateTxKey(state);
    if (prevCompactions !== compactions) {
      state.reads = [];
      state.alerted = [];
      stateDirty = true;
    }

    const usage = getLatestTokenUsage(transcriptPath);
    if (!usage) {
      if (stateDirty) saveState(convId, state);
      return out({});
    }

    const pct = (usage.total / WINDOW_TOKENS) * 100;
    // 水位自愈迟滞: 实际用量已回落至50%以下但alerted仍非空(如旧版毒化或窗口回缩)时自动清空
    if (pct < SELF_HEAL_PCT && state.alerted.length > 0) {
      state.alerted = [];
      stateDirty = true;
    }

    // Find the highest newly crossed threshold
    let triggered = null;
    for (const t of THRESHOLDS) {
      if (pct >= t.pct && !state.alerted.includes(t.pct)) {
        triggered = t;
      }
    }

    if (!triggered) {
      // 无告警:仅tx/compaction/alerted有变动才落盘;无变动零写
      if (stateDirty) saveState(convId, state);
      return out({});
    }

    // Mark all thresholds <= triggered.pct as alerted so lower levels don't fire later
    for (const t of THRESHOLDS) {
      if (t.pct <= triggered.pct && !state.alerted.includes(t.pct)) {
        state.alerted.push(t.pct);
      }
    }
    // 告警路径:alerted与tx合并一次落盘,不再先写一次再补写
    saveState(convId, state);

    const pctStr = pct.toFixed(1);
    const ratioStr = `${fmtK(usage.total)} / ${fmtK(WINDOW_TOKENS)} (${pctStr}%)`;

    if (triggered.level === "warn") {
      return out({
        injectSteps: [
          {
            systemMessage: {
              systemMessage:
                `[Context Guard · 65% 水位] 当前上下文已占用 ${ratioStr}，` +
                `接下来严守省流口径：大文件按行号精读、命令先聚合、超 10K 结果落盘留摘要`,
            },
          },
        ],
      });
    }

    if (triggered.level === "high") {
      return out({
        injectSteps: [
          {
            systemMessage: {
              systemMessage:
                `[Context Guard · 80% 高水位] 当前上下文已占用 ${ratioStr}，逼近 ${fmtK(WINDOW_TOKENS)} 上限，` +
                `请勿再输出或读取大段原文，尽快收口当前子任务（UI 已向用户展示 /compact 提示，回复中勿重复提醒）`,
              metadata: {
                user_markdown: `> **Context Guard**：当前会话上下文已达 **${ratioStr}**（80% 警戒线），建议在当前节点收口后使用 \`/compact\` 释放窗口`,
              },
            },
          },
        ],
      });
    }

    return out({
      injectSteps: [
        {
          systemMessage: {
            systemMessage:
              `[Context Guard · 90% 临界红线] 当前上下文已占用 ${ratioStr}，随时可能触顶截断！` +
              `请立即将关键中间结论写入 scratch/ 或文档，简洁收尾本轮（UI 已向用户展示 /compact 提示，回复中勿重复提醒）`,
            metadata: {
              user_markdown: `> **Context Guard · 临界警告**：当前会话上下文已达 **${ratioStr}**（≥90%），建议立即使用 \`/compact\` 或开新会话以免触发截断`,
            },
          },
        },
      ],
    });
  } finally {
    release();
  }
}

try {
  main();
} catch {
  out({});
}
