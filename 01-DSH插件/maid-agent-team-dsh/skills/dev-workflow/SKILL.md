---
name: dev-workflow
description: 本机开发流程SOP(**唯一真源**)——首屏＝轻重分流(T0/直通车/完整流程)/四条铁律/三态授权/路由；细则按册读(references三册：01写码与交付、02现役坐标与坑、lessons坑表；旧TUI史录已归档至docs/归档/dev-workflow-tui-archive/)，任何动代码/动文件的活开工前先读本首屏
---
# 开发流程SOP · v3(首屏)

> 2026-12-20:对齐三侧(`dsh`/`ab`/`agy`)`.github/workflows/checks.yml`手动批准 CI、补丁落盘四步与异步作业自动回报口径

## 轻重分流(开工先定档)
- **T0微调(纯文档/注释/人设微调)**：仅改文档、注释或人设文本且不碰运行逻辑时，**免跑`CI 检查`**；改人设只跑`node 01-DSH插件/maid-agent-team-dsh/scripts/gen-persona.mjs --write`(内置自核)即可
- **直通车(轻量改动)**：改动≤3个代码文件且不碰核心架构/存储结构/归档目录时直接走直通车——**免开`maid_flow`、免工序五件套、免写问询件/SPEC/PLAN**，直接读原文改完推仓标「待 CI」即可交差(本地零检查,检查全部交 GitHub Actions CI)
- **完整流程(重量改动)**：改动>3个代码文件、跨模块重构、动归档/不可逆操作或大人点名开团时，才启用完整流程(`maid_flow`/SPEC·PLAN)与仓根`.github/workflows/checks.yml`三侧门禁(仅获大人明确批准后手动触发,禁自动触发或轮询 CI)

## 何时用
任何动代码、动配置、动文档的活，开工前先读本节定档；细则按需读references三册

## 输入
- 一句话可观测目标
- 仓路径与判据入口(T0＝免跑`CI 检查`/人设只跑`node 01-DSH插件/maid-agent-team-dsh/scripts/gen-persona.mjs --write`；直通车＝本地零检查，改完直接提交推送标「待 CI」；完整流程＝仓根`.github/workflows/checks.yml`获批后手动触发三侧校验)
- 路由：写码与交付→references/01(01-写码与交付.md)；现役坐标、机制闸与补丁落盘四步→references/02(02-现役坐标与坑.md)；新坑→references/lessons

## 步骤
1. 定档与判据：先判「T0微调」「直通车」或「完整流程」，定可观测目标与 CI 判据入口(本地零检查,仅人设用 `gen-persona.mjs --write`)；重量改动冻结现场(`git status`、HEAD、行尾)
2. 最小改动,同类全修;同批改动合并落盘、一次提交推送交 CI(避免改一行拆成多步调用);补丁包落盘直覆活源并 `git commit`(详见 `references/02` 补丁落盘四步)
3. 改盘走git：status→改→提交(T0与直通车小改不强制`判据:`行，重量改动补齐完整`判据:`行)；禁留 `.bak`/`before/` 副本；后台探活或异步作业发出后立即停手等自动回报(禁前台干睡`>=3s`与反复调 `job_output` 轮询)
4. 重量任务流(仅完整流程/开团)：`maid_flow open`建单、`maid_review`/`maid_flow review`裁决(均禁写者自审)、退回后`maid_flow resubmit`重提

## 判据
- T0微调：肉眼复核文本口径即可，免跑`CI 检查`；人设改动跑`node 01-DSH插件/maid-agent-team-dsh/scripts/gen-persona.mjs --write`绿
- 直通车：本地零检查，`git status --porcelain`只含本批，推完停手报 commit hash 标「待 CI」等大人批准触发 CI
- 完整流程：仓根`.github/workflows/checks.yml`三侧命令(仅获大人批准后手动触发,禁轮询 CI)全绿；登记与留痕齐全(台账/回件按batch落)
- 涉及代码与运行态改动时，校验读数以获批 CI 或实机运行为准；「应该没问题」＝未完成（但 `git push`/复制/同源打包/写盘等确定性操作退出码为 0 即视为到位，**严禁**再调 `gh api` 复查推送或算哈希/MD5 自证）

## 常见坑
- 没有判据就开工；先改后想根因
- 假绿：重量改动只看局部结果，不看获批 CI 全量读数
- L3结构改动不分批，一次搬太多(反例：一次搬2975件误搬1098个真实文件)
- 混淆授权边界：须严格遵守三态授权(待命态＝原地不动只出纸面分工表，严禁派活或动盘，人齐即报「人齐待命」 / 只读态＝提问、吐槽、讨论或单给路径只查证作答、绝不动盘 / 执行态＝得大人开工令后在作用域内一路续跑完清单至交付，删除/移动已有正式件、动归档、不可逆或对外操作与开团仍须先报候准)，严禁越界动盘或绕过授权闸

## 产出
- T0微调：改动说明(人设附`node 01-DSH插件/maid-agent-team-dsh/scripts/gen-persona.mjs --write`读数)
- 直通车：改动说明＋commit hash(本地零检查，标「待 CI」等大人批准触发)
- 完整流程：SPEC(做成什么样＋验收)/PLAN(任务点)/SOP(每步怎么做)三层落纸；改动commit＋CI判据读数(获批后)＋未验
