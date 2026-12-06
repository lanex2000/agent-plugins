---
name: maid-ask-panel
description: Use when a decision from the user is needed and a real GUI card is required — propose a multi-question card with no 120-second timeout via propose_action action=maid_ask_panel.
---
# 提问卡（GUI 弹窗，多题，无超时）

## 何时用
需要大人**当场拍板**时；尤其一屏问多题、或可能隔很久才答的场合

## 怎么用

调一次 `propose_action`：

```json
{
  "action": "maid_ask_panel",
  "title": "这轮先做哪件",
  "brief": "三选一，选完我立刻开工",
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

## 口径
- 题目一次列全（最多 12 题），不做多轮追问
- `kind`：approval（同意/拒绝）、single（单选）、multi（多选，配 `maxSelect`）、fill（填空，配 `placeholder`）
- 大人点「提交」后，决策进 Session 日志，下一轮我能读到 `data.answers`
- 与 `maid_ask` 的分工：**要 GUI 弹窗用本卡**；要在磁盘留可续答的多轮面板才用 `maid_ask`

## 判据
卡片出现在对话里、点提交后下一轮能读到答案；无 120 秒超时，隔夜答也认
