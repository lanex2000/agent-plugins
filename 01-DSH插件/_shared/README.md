# _shared —— 共享层边界与维护口径

> 更新:2026-12-12
> 判据:①真源只改`core/rules/*.md`(6件),改后由云端 GitHub Actions `checks.yml` 校验13段一致(本地 `check-section-owners.mjs` 已于 2026-12-12 删除);②工具依赖在`_shared/node_modules`(不入git,`cd _shared && npm i`重装);③元数据时态真源唯一认`_registry/注册表.json`

## 一、目录构成与边界

| 处 | 路径 | 寿命 | 维护方式 |
| --- | --- | --- | --- |
| **规则真源** | `core/rules/*.md`(6件,行数以文件实读为准) | 长期(影响全部会话档) | 仅大人令级改动,改完由云端 `checks.yml` 校验 |
| **共享原语与注入器** | `core/{atomic-fs,session-id,obs-writer,dsh-paths,inject-sections}.mjs`、`fold-fallback.mjs`、`gate-modes.{json,mjs}` | 长期 | 跨插件单一真源,只加不删,改后全仓`node --check`与单测复核 |
| **工具依赖** | `node_modules/`(devDeps见`package.json`:`eslint`/`globals`) | 可再生(不入git) | 禁手改;升级改`package.json`+`npm i`,`package-lock.json`入git |
| **生成物** | 唯一现役生成物为`_registry/注册表.json` | 随生成刷新 | 禁另造第二套状态快照(旧`core/adapters/current-state.json`已删) |

## 二、真源:`core/rules/`(6件)

- 包含:`dev-sop.rules.md`、`dev-sop.answer.md`、`dev-sop.report.md`、`code-maid.rules.md`、`code-maid.quality.md`、`code-maid.testing.md`
- 消费者:`maid-agent-team-dsh/lib/core/kernel.js`启动时按`core/inject-sections.mjs`读文件注入,改md即时生效
- 纪律:不许把同一段纪律另抄一份进插件源码或SKILL.md,避免第二真源

## 三、判据入口与工具依赖

- 2026-12-04 判据编排件迁至 GitHub Actions(`checks.yml`);2026-12-12 清理`core/`下 6 个死文件(`check.mjs`、`eslint.config.mjs`、`desktop-abs-baseline.txt`、`gen-doc-index.mjs`、`post-restart-check.mjs`、`scan-exclude.json`)
- 仓根`eslint.config.mjs`与本目录`node_modules/`服务于 ESLint 检查;缺`node_modules`时需在本目录跑`npm i`恢复
- `gate-modes.mjs`封装`gate-modes.json`的 mtime 缓存供`dsh-toolbox`与`call-gate`共用,`fold-fallback.mjs`提供带对称`dispose`的回退句柄

## 四、不能改与回退

- 不在本目录手改`node_modules/`或跨边界修改各包业务代码;`.githooks/`已删
- 除`node_modules/`外全部入git,回退统一走`git restore <path>`/`git revert`,禁留`.bak`