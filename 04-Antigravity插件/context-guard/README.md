# Context Guard (512K)

面向 Antigravity 512K 上下文窗口的轻量护栏插件（纯 Node.js ESM，零外部依赖）

## 包含组件

- `rules/AGENTS.md`：4 条极简硬口径（大文件切片、命令先聚合、超载落盘留摘要、改码优先局部编辑）
- `hooks/read-guard.mjs`（`PreToolUse`，`read_file|view_file`）：
  - 对 >400 行或 >24KB 的纯文本无切片 `read_file`/`view_file` 自动 `overwrite` 收口为 `1–200` 行，零额外轮次；过宽切片同样自动收口
  - 单行超长(平均行长 >4KB)拒读并引导改用 `ByteOffset`
  - 检测同一 `compactions` 周期内未修改大文件（>150 行）的完全重复读取并拦截提示
- `hooks/safety-guard.mjs`（`PreToolUse`，`run_command|write_file|edit_file`）：
  - 硬红线物理闸，拦截强制 `git push` / `git reset --hard` / `git clean -f` / `git branch -D`、删 `.git` 与禁碰红线路径、三仓本地测试/门禁脚本与 `node --check`/`py_compile`/`pytest`/`eslint` 等本地语法Lint检查，以及自动触发/轮询 GitHub Actions
  - 普通 `git push` 与 `Invoke-Expression` / `-EncodedCommand` 等动态执行转 `ask`，引号与注释内假阳性放行，异常 fail-open
- `hooks/output-guard.mjs`（`PostToolUse`，`run_command|call_mcp_tool`）：
  - 写时截断护栏，单次工具输出超过 10KB 时将完整原文另存至 `scratch/tool-outputs/` 并返回头尾预览 `overwriteResult`
  - 未超阈值、已含截断横幅或读不到原文件时严格 fail-open 输出 `{}`
- `hooks/budget-watch.mjs`（`PreInvocation`）：
  - 尾部增量读取 `transcript.jsonl` 最新 `PLANNER_RESPONSE` 的 `input_tokens + cache_read_tokens`
  - 平时 0 注入，仅在跨过 **65% / 80% / 90%**（相对 512K）时各触发一次提醒（`/compact` 后自动重置）
- `skills/context-audit/SKILL.md` + `scripts/audit.mjs`：按需审计单会话或最近会话的峰值水位、>12K 异常块与重复读次数
