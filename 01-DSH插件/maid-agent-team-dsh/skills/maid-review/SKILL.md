---
name: maid-review
description: 任务级裁决(对应GitHub PR Review)——审什么、怎么写裁决、四条可跑判据。
---
# 任务级裁决

## 何时用
改动完工、置complete之前；跨任务提交前。

## 输入
- task_id、commit短号、声明的写作用域
- 改动卡(`maid_change_scope`)与固定集读数

## 步骤
1. 跑`maid_change_scope`看改动卡：件数、命中作用域、越界清单。
2. 复跑固定集，贴原文读数。
3. 审六条：判据复跑｜越界为空｜diff逐条删除行去向已核(防修A抹B)｜被改函数或正则附一正一反一边界手测读数｜同表阈值与调用方签名全扫｜正本回灌后工作树已clean。
4. 出裁决：`maid_review(verdict=approved|changes_requested, notes)`；退回每条带`文件:行号`。

## 判据
- `node scripts/review-selftest.mjs`过
- `node scripts/pre-commit-cross-task.mjs --check <commit>`过
- approved可空notes；changes_requested至少 1 条带行号

## 常见坑
- 只看diff不跑判据；或只跑一条当全绿。
- 采信执行者自报读数：验证格一律自己重跑，只认自己跑出来的数。
- 越界件用"顺手"解释放行。
- 退回理由不落行号，执行格无法改。

## 产出
裁决记录(verdict＋notes)＋改动卡与判据读数；退回项清单。
- 豁免:T0/直通车改用局部检查,严禁跑`CI 检查`
