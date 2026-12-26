---
name: context-audit
description: 审计 Antigravity 会话的 512K 上下文水位、>12K 异常工具输出块、同文件重复整读与压缩次数，用于验收 context-guard 省流效果或定位高消耗会话。
---

# Context Audit

使用随插件自带的零依赖脚本 `scripts/audit.mjs`，一轮输出精简统计表（严禁把 `transcript_full.jsonl` 原文读入上下文）。

## 常用命令

```powershell
# 审计最近 10 个活跃会话（默认窗口 512K）
node "$env:USERPROFILE\.gemini\config\plugins\context-guard\scripts\audit.mjs" --top 10

# 审计指定会话（支持 8 位前缀）
node "$env:USERPROFILE\.gemini\config\plugins\context-guard\scripts\audit.mjs" --id 1c28132d
```

## 读数判据（验收线）

- **PeakCtx (%512K)**：单会话峰值上下文 `max(input_tokens + cache_read_tokens)`；常规任务应压在 65% 以下，触及 80% 应执行 `/compact`。
- **>12K**：单条超过 12,000 字符的异常工具输出块数（目标 ≤ 3）。
- **DupFullRead**：同一会话内无切片重复整读同一文件的次数（目标 = 0）。
- **Ckpt**：真实 `CHECKPOINT` 压缩次数。
