---
name: dev-workflow
description: 本机开发流程SOP(**唯一真源**)——首屏＝轻重分流(T0/直通车/完整流程)/四条铁律/三态授权/路由；细则按册读(references三册：01写码与交付、02现役坐标与坑、lessons坑表；旧TUI史录已归档至docs/归档/dev-workflow-tui-archive/)，任何动代码/动文件的活开工前先读本首屏
---
# 开发流程SOP · v3(首屏)

> 2026-12-01(Gemini 4 Neon):顶部确立工序轻重分流「直通车」，明确直通车小改只跑改动文件局部检查、提交不强制`判据:`行，重量改动再跑固定集与完整判据
> 2026-12-02(Gemini 4 Neon):补T0纯文档/注释/人设微调免跑`CI 检查`档，限定`>3个代码文件`与代码/运行态改动才要求命令＋读数，人设改动只跑`node maid-agent-team-dsh/scripts/gen-persona.mjs --write`
> 2026-12-08(Gemini 4 Neon):将本地 `CI checks` 改为 GitHub Actions `checks.yml`(手动触发)，补全 `maid-agent-team-dsh/scripts/` 路径前缀，对齐三态授权并清除全角句号

## 轻重分流(开工先定档)
- **T0微调(纯文档/注释/人设微调)**：仅改文档、注释或人设文本且不碰运行逻辑时，**免跑`CI 检查`**；改人设只跑`node maid-agent-team-dsh/scripts/gen-persona.mjs --write`(内置自核)即可
- **直通车(轻量改动)**：改动≤3个代码文件且不碰核心架构/存储结构/归档目录时直接走直通车——**免开`maid_flow`、免工序五件套、免写问询件/SPEC/PLAN**，直接读原文改完并跑改动文件的局部检查(如`node --check`或对应单测)即可利落交差
- **完整流程(重量改动)**：改动>3个代码文件、跨模块重构、动归档/不可逆操作或大人点名开团时，才启用完整流程(`maid_flow`/SPEC·PLAN)与整仓门禁(GitHub Actions `checks.yml`，手动触发)

## 何时用
任何动代码、动配置、动文档的活，开工前先读本节定档；细则按需读references三册

## 输入
- 一句话可观测目标
- 仓路径与判据入口(T0＝免跑`CI 检查`/人设只跑`node maid-agent-team-dsh/scripts/gen-persona.mjs --write`；直通车＝改动文件局部检查；完整流程＝仓内关联自测＋GitHub Actions `checks.yml`手动触发)
- 路由：写码与交付→references/01(01-写码与交付.md)；现役坐标与机制闸→references/02(02-现役坐标与坑.md)；新坑→references/lessons

## 步骤
1. 定档与判据：先判「T0微调」「直通车」或「完整流程」，定可观测目标与校验命令；重量改动冻结现场(`git status`、HEAD、行尾)
2. 最小改动,同类全修;同批改动合并落盘、一次打包验证(避免改一行拆成多步调用)
3. 改盘走git：status→改→提交(T0与直通车小改不强制`判据:`行，重量改动补齐完整`判据:`行)；合并由大人定
4. 重量任务流(仅完整流程/开团)：`maid_flow open`建单、`maid_review`/`maid_flow review`裁决、退回后`maid_flow resubmit`重提

## 判据
- T0微调：肉眼复核文本口径即可，免跑`CI 检查`；人设改动跑`node maid-agent-team-dsh/scripts/gen-persona.mjs --write`绿
- 直通车：改动文件局部检查绿；`git status --porcelain`只含本批
- 完整流程：仓内关联自测与 GitHub Actions `checks.yml`(手动触发)全绿；改动件语法检查过；登记与留痕齐全(台账/回件按batch落)
- 涉及代码与运行态改动时，每条结论有命令＋读数；「应该没问题」＝未完成

## 常见坑
- 没有判据就开工；先改后想根因
- 假绿：重量改动只跑一条局部检查，不跑固定集
- L3结构改动不分批，一次搬太多(反例：一次搬2975件误搬1098个真实文件)
- 混淆授权边界：须严格遵守三态授权(日常读写与低风险修改自决留痕 / 不可逆且非我资产、两条路相反且代价相当、花大钱长时间、判据互相矛盾时先停手候准 / 红线项直接禁行)，不以笼统自决越过候准与禁行边界

## 产出

- T0微调：改动说明(人设附`node maid-agent-team-dsh/scripts/gen-persona.mjs --write`读数)
- 直通车：改动说明＋局部检查读数(＋必要时commit)
- 完整流程：SPEC(做成什么样＋验收)/PLAN(任务点)/SOP(每步怎么做)三层落纸；改动commit＋全量判据读数＋未验
