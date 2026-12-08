---
name: maid-review
description: 任务级裁决(对应GitHub PR Review)——审什么、怎么写裁决、可跑判据与T0/直通车局部检查口径
---
# 任务级裁决

> 2026-12-08(Gemini 4 Neon): 补全 `maid-agent-team-dsh/scripts/` 路径前缀，统一 T0/直通车局部检查口径并清除全角句号

## 何时用
改动完工、置complete之前；跨任务提交前

## 输入
- task_id、commit短号、声明的写作用域
- 改动卡(`maid_change_scope`)与校验读数(T0/直通车为改动文件局部检查；完整流程为关联固定集或 GitHub Actions `checks.yml`)

## 步骤
1. 跑`maid_change_scope`看改动卡：件数、命中作用域、越界清单
2. 按档复跑验真：T0/直通车仅跑改动文件局部检查(严禁触发整仓 `CI 检查`)；完整流程复跑关联固定集并贴原文读数
3. 审六条：判据复跑｜越界为空｜diff逐条删除行去向已核(防修A抹B)｜被改函数或正则附一正一反一边界手测读数｜同表阈值与调用方签名全扫｜正本回灌后工作树已clean
4. 出裁决：`maid_review(verdict=approved|changes_requested, notes)`；退回每条带`文件:行号`

## 判据
- `node maid-agent-team-dsh/scripts/review-selftest.mjs`过
- `node maid-agent-team-dsh/scripts/pre-commit-cross-task.mjs --check <commit>`过
- T0/直通车改动只核局部检查读数；完整流程核关联固定集与 GitHub Actions `checks.yml`(手动触发)
- approved可空notes；changes_requested至少 1 条带行号

## 常见坑
- 只看diff不跑判据；或重量改动只跑一条局部检查当全绿
- T0/直通车小改误跑整仓 `CI 检查` 浪费往返
- 采信执行者自报读数：验证格一律自己重跑，只认自己跑出来的数
- 越界件用"顺手"解释放行
- 退回理由不落行号，执行格无法改

## 产出
裁决记录(verdict＋notes)＋改动卡与判据读数；退回项清单
- 豁免：T0/直通车改用改动文件局部检查，严禁跑整仓 `CI 检查`
