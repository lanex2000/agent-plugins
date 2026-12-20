---
name: maid-ask
description: Use when a decision from the user is needed — use ask_user_question for quick confirmations, or maid_ask for multi-question / resumable disk panels and maid_team* team-approval tickets (open then paste questions, answer to record decisions).
---
# 提问（双工具分工）

> 2026-12-12: 对齐现役开团审批口径——开团/拉人须先走 `maid_ask` 的 `maid_team*` 提问票且 `maid_mode(confirm=true)` 不可绕过

## 一、短平快确认：用 ask_user_question

1–2 个简短问题、只需大人当场确认且无需落盘留痕时，直接调 `ask_user_question`：

- 宿主原生交互提问，回复即用，适合轻量二选一、参数拍板或快速放行
- 一次问清关键缺口，不拆成多轮零碎追问

## 二、多题汇总、落盘留痕或开团审批：用 maid_ask 工具

`maid_ask` 是磁盘状态卡（不渲染 GUI）：适合多题一屏列清、断点续答、结构化审批回执，以及开团/拉人前的必经提问票：

1. 调 `maid_ask` 的 `open` 建卡并写明题目与选项；若涉及开团/拉人(`duo`/`team`)审批，须令 `dedupeKey` 或题 `id` 以 `maid_team` 开头(`maid_team*`)
2. **立即在对话正文里贴出完整题面**请大人作答（磁盘卡本身不会弹窗）
3. 大人答复后调 `answer` 回填，工具返回结构化 `approval`（`deny > defer > approve`）
4. 开团场景须等 `maid_team*` 提问票获准后再调 `maid_mode(confirm=true)`（`confirm=true` 不可绕过，且首次进团强制 `standby=true` 待命只读锁）；中途可用 `status` 查未答项，全结后调 `close` 收口

## 分工一句话
- **短平快确认(1–2 个轻量二选一/参数拍板,无需落盘留痕)** → `ask_user_question`
- **多题 / 断点续答 / 需留痕审批 / 开团 `maid_team*` 票** → `maid_ask`（`open` 后贴题面、`answer` 回填）

## 判据
短问一轮拍板；使用 `maid_ask` 时 `open` 后对话正文可见完整题面，`answer` 回填后 `status` 未答项清零且回执落盘；开团审批走 `maid_team*` 提问票且未绕过 `confirm=true`
