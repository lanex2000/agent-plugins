> RETIRED（2026-11-26 B4）：旧根文档退役，仅作追溯；现行入口见根 README 指向的新四件。

# CONTRIBUTING(DSH插件仓)

> 通用规则见E:\Dev\Projects\dev-standards\修改体系.md；本件只写本仓差异。

## scope词表
插件名(如`maid-agent-team-dsh` / `core-skills-dsh` / `sister-mode-dsh`)；横跨多插件的改动用`shared`。(2026-11-20改；原两例`code-master-dsh`/`dev-sop-dsh`已于2026-10-28并入`lane-rules-dsh`，现无此包)

## 检查分级(G0–G3，真源dev-standards/extras/检查分级与减负.md)

| 级 | 何时 | 本仓做什么 |
| --- | --- | --- |
| **G0默认** | 每次改动 | 静态三条：搜引用、改前改后各读一眼、对一次sha。不跑命令 |
| **G1提交** | `git commit` | 钩子只两条：禁物、新增文件头注释 |
| **G2按需** | 合入前 | 只跑`node --check <改的文件>`；改插件入口 → 重启一次看日志 |
| **G3里程碑** | 一周最多一次 | 全量清剿、跨插件一致性核查 |

## 改完怎么验
1. 语法：`node --check <file>`(ESM二进制`.mjs`同)
2. 插件可载入：重启DSH会话或对应插件热重载，看日志无`Cannot find module` / `SyntaxError`
3. 判据只跑仓内固定集：`node _shared/core/fixed-checks.mjs`(默认6条，清单以`fixed-checks.json`为准)
   没有固定件就人工核对并在报告写「未验」；**不许现写测试或夹具**；新增判据须经批并先进`fixed-checks.json`

## 不许碰
- `_registry`(由工具改，不手改)
- `_logs`里的历史台账(只追加，不回改)
- 别的插件的`skills/`与`lib/`

## 钩子
```sh
git config core.hooksPath .githooks
```
