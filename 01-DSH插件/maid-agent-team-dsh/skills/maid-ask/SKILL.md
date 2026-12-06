---
name: maid-ask
description: Use when a decision from the user is needed — propose one GUI card that asks every question at once (no 120-second timeout), or read back a pending disk panel with the maid_ask tool.
---
# 提问（唯一入口）

## 一、要 GUI 弹窗：用卡片

需要大人当场拍板、尤其一屏问多题时，调一次 `propose_action`：

```json
{
  "action": "maid_ask",
  "title": "这轮先做哪件",
  "brief": "选完我立刻开工",
  "details": {
    "questions": [
      { "id": "q1", "title": "先做哪件", "kind": "single", "options": [
        { "value": "core", "label": "core_merge 事件唤醒" },
        { "value": "store", "label": "pulse_store 异步化" }
      ]},
      { "id": "q2", "title": "要不要重启 AB", "kind": "approval" }
    ],
    "note": "选完点提交"
  }
}
```

- 卡片原生渲染在对话里，点「提交」后决策进 Session 日志，下一轮我读到 `data.answers`
- **没有 120 秒超时**，隔夜答也认
- 题目一次列全（最多 12 题）；`kind` 四选一：approval / single / multi（配 `maxSelect`）/ fill（配 `placeholder`）

## 二、要在磁盘留可续答面板：用 maid_ask 工具

`maid_ask` 是磁盘状态卡（不渲染 GUI）：适合断点续答、逐题落盘、或卡片机制不可用的场合
`open` → `status` → `answer` → `close`；`answer` 会返回结构化 `approval`（deny > defer > approve）

## 分工一句话
- **要大人看见** → 卡片（`propose_action action=maid_ask`）
- **要在盘上留存续答** → `maid_ask` 工具

## 判据
卡片出现在对话里、点提交后下一轮能读到答案；磁盘面板 `status` 能看到未答项
