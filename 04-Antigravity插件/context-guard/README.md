# Context Guard (512K)

面向 Antigravity 512K 上下文窗口的轻量护栏插件（纯 Node.js ESM，零外部依赖）。

## 包含组件

- `rules/AGENTS.md`：3 条极简硬口径（大文件切片、命令先聚合、超载落盘留摘要）。
- `hooks/read-guard.mjs`（`PreToolUse`）：
  - 对 >400 行或 >24KB 的纯文本无切片 `read_file`/`view_file` 自动 `overwrite` 收口为 `1–200` 行，零额外轮次；
  - 检测同一 `compactions` 周期内未修改大文件（>150 行）的完全重复读取并拦截提示。
- `hooks/budget-watch.mjs`（`PreInvocation`）：
  - 尾部增量读取 `transcript.jsonl` 最新 `PLANNER_RESPONSE` 的 `input_tokens + cache_read_tokens`；
  - 平时 0 注入，仅在跨过 **65% / 80% / 90%**（相对 512K）时各触发一次提醒（`/compact` 后自动重置）。
- `skills/context-audit/SKILL.md` + `scripts/audit.mjs`：按需审计单会话或最近会话的峰值水位、>12K 异常块与重复读次数。
