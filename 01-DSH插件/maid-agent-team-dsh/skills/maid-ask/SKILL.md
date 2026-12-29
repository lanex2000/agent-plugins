---
name: maid-ask
description: Use when a decision from the user is needed — use ask_user_question for quick confirmations and team/maid_mode approvals, or maid_ask for multi-question / resumable disk panels (open then paste questions, answer to record decisions).
---
# 提问（双工具分工）

> 2026-12-23: 对齐现役开团审批口径——开团/拉人确认统一走弹窗 `ask_user_question`（非开团的多题慢答/落盘留痕才走 `maid_ask`），且 `maid_mode(confirm=true)` 不可绕过

## 一、短平快确认与开团审批：用 ask_user_question

1–2 个简短问题、轻量二选一、参数拍板，以及**开团/拉人（`duo`/`team`）确认**，统一直接调 `ask_user_question`：

- 宿主原生弹窗交互，点选即放行，不把选项卡落到磁盘状态文件
- 开团/拉人场景在弹窗获准后再调 `maid_mode(confirm=true)`（`confirm=true` 不可绕过，且首次进团强制 `standby=true` 待命只读锁）
- 一次问清关键缺口，不拆成多轮零碎追问

## 二、多题汇总与落盘留痕：用 maid_ask 工具

`maid_ask` 是磁盘状态卡（不渲染 GUI）：适合多题一屏列清、断点续答、需跨轮留痕的结构化审批回执：

1. 调 `maid_ask` 的 `open` 建卡并写明题目与选项
2. **立即在对话正文里贴出完整题面**请大人作答（磁盘卡本身不会弹窗）
3. 大人答复后调 `answer` 回填，工具返回结构化 `approval`（`deny > defer > approve`）
4. 中途可用 `status` 查未答项，全结后调 `close` 收口

## 分工一句话
- **短平快确认 / 开团与拉人审批 / plan 模式(只读)** → `ask_user_question`（弹窗直签，不落盘）
- **多题 / 断点续答 / 需落盘留痕的非开团审批** → `maid_ask`（`open` 后贴题面、`answer` 回填）

## 判据
短问与开团确认走 `ask_user_question` 弹窗且未绕过 `confirm=true`；使用 `maid_ask` 时 `open` 后对话正文可见完整题面，`answer` 回填后 `status` 未答项清零且回执落盘
