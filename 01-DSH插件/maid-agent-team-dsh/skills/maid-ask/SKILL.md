---
name: maid-ask
description: Use when a decision from the user is needed — use ask_user_question for quick confirmations, or maid_ask for multi-question / resumable disk panels (open then paste questions, answer to record decisions).
---
# 提问（双工具分工）

> 2026-12-08(Gemini 4 Neon): 移除仓内不存在的 `propose_action` 主推用法，对齐真实工具面 `ask_user_question` 与 `maid_ask`

## 一、短平快确认：用 ask_user_question

1–2 个简短问题、只需大人当场确认且无需落盘留痕时，直接调 `ask_user_question`：

- 宿主原生交互提问，回复即用，适合轻量二选一、参数拍板或快速放行
- 一次问清关键缺口，不拆成多轮零碎追问

## 二、多题汇总或需落盘留痕：用 maid_ask 工具

`maid_ask` 是磁盘状态卡（不渲染 GUI）：适合多题一屏列清、断点续答、或需要结构化审批回执的场合：

1. 调 `maid_ask` 的 `open` 建卡并写明题目与选项
2. **立即在对话正文里贴出完整题面**请大人作答（磁盘卡本身不会弹窗）
3. 大人答复后调 `answer` 回填，工具返回结构化 `approval`（deny > defer > approve）
4. 中途可用 `status` 查未答项，全结后调 `close` 收口

## 分工一句话
- **短平快确认** → `ask_user_question`
- **多题 / 断点续答 / 需留痕审批** → `maid_ask`（`open` 后贴题面、`answer` 回填）

## 判据
短问一轮拍板；使用 `maid_ask` 时 `open` 后对话正文可见完整题面，`answer` 回填后 `status` 未答项清零且回执落盘
