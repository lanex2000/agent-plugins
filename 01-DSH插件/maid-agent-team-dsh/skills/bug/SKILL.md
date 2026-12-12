---
name: bug
description: Use when the user reports a bug or asks to capture one — inspect local logs and code first, ask only what cannot be verified locally, then produce a structured bug report the team can act on.
---
# 缺陷单

> 2026-12-12: 输入栏补齐双侧日志锚点(DSH `dsh-guards.log` 与 AB `pluginlog`)

## 何时用
用户报障、或要把一次故障落成可复现的缺陷条目时

## 输入
- 现象(看到了什么)与期望(应该怎样)
- 复现步骤、环境(系统/版本/配置)
- 相关日志或`文件:行号`（日志锚点：DSH 侧`dsh-guards.log`、AB 侧各插件`pluginlog`）

## 步骤
1. 先自查日志与代码：把「现象 vs 期望」写成两行，优先翻本机日志、报错栈与可疑代码区，能直接复现或定位的直接落`文件:行号`与根因假设
2. 再补问缺口：只在现场查不到关键事实时追问 1–3 个必要问题(如触发前操作、特定环境、偶发频次)，绝不对日志或代码里已有证据的内容先停下问人
3. 成稿：标题/现象/最小复现/环境/影响/假设(标明是假设)/建议修法或绕过

## 判据
- 复现步骤能照做；不能复现的写"未复现"并给证据
- 每条假设带行号或命令读数
- 未知项标"待确认"，不编环境细节

## 常见坑
- 有现成日志与代码不先自查，开口就停下追问
- 把猜测写成结论
- 只贴报错不贴上下文
- 追着问无关信息，迟迟不出稿

## 产出
一页缺陷单(可执行的最小复现＋影响面＋建议)，必要时附一段日志摘录
