---
name: maid-review
description: 任务级裁决(对应GitHub PR Review)——审什么、怎么写裁决、本地零检查与推仓 CI 读数口径
---
# 任务级裁决

> 2026-12-22(Gemini 4 Neon): 输入补批末单一脚本读数或改动卡/变更单(多轮精修只复核 diff 与定点行号,不重读全篇)，常见坑补无目的全篇重读打回项

## 何时用
改动完工、置complete之前；跨任务提交前

## 输入
- task_id、commit短号、声明的写作用域
- 改动卡(`maid_review(action=scope)`)与校验读数(本地零检查，未获准触发 CI 时标「待 CI」；完整流程附仓根`.github/workflows/checks.yml`三侧校验读数(获大人批准手动触发))
- 批末单一脚本读数或改动卡/变更单(多轮精修只复核 diff 与定点行号,不重读全篇)

## 步骤
1. 跑`maid_review(action=scope)`看改动卡：件数、命中作用域、越界清单
2. 按档复核：本地严禁跑任何语法/Lint/单测/局部检查(严禁自动触发或轮询 `CI 检查`)；完整流程以大人批准手动触发的 CI 固定集读数为准
3. 审六条：CI读数或「待 CI」状态｜越界为空｜diff逐条删除行去向已核(防修A抹B)｜被改函数或正则边界逻辑已人工复核｜同表阈值与调用方签名全扫｜正本回灌后工作树已clean
4. 出裁决：`maid_review(action=verdict, verdict=approved|changes_requested, notes)`；`maid_flow`与`maid_review`均禁止写者自审(`writer !== reviewer`)，退回每条带`文件:行号`；错别字/标点/明显语病和几字微调可由女仆长顺手预修省轮次，情节走向/人物口吻/大段增删必退回执笔女仆重改，后续审阅把关照走不省；多节任务**同轮并发派审 + 合并记账**，等待审阅减少无效 `list_agents` 密集轮询，遇审阅意见明显分歧须简短冒泡报大人

## 判据
- `review-selftest.mjs`由 CI 校验，不在本地运行
- 本地零检查；完整流程对齐仓根`.github/workflows/checks.yml`三侧命令(由大人批准手动触发,禁轮询 CI)
- `maid_flow`/`maid_review`均禁写者自审(`writer !== reviewer`)；approved可空notes；changes_requested至少 1 条带行号

## 常见坑
- 只看diff不核 CI 状态；或重量改动只看单条读数当全绿
- T0/直通车小改擅自触发整仓 `CI 检查` 浪费往返
- 采信执行者口头自证：验证格一律复核 `git diff` 与 CI 原始读数
- 越界件用「顺手」解释放行
- 退回理由不落行号，执行格无法改
- 发无目的「从头精读到末行」口令,或多格各自复读整篇,无基线/变更单直接打回

## 产出
裁决记录(verdict＋notes)＋改动卡与CI状态/读数；退回项清单
- 豁免：T0/直通车本地零检查，严禁擅自触发整仓 `CI 检查`
