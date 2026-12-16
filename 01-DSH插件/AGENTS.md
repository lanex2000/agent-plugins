# AGENTS.md — DSH-Plugins

> 2026-12-16 建｜适用于 `E:\Dev\DSH-Plugins`；全局环境事实见 `C:\Users\LANE\.dsh\AGENTS.md`

## 仓范围

- 本目录是 DSH 侧唯一正本源码，工作副本已删；四包自研: `maid-agent-team-dsh`、`dsh-toolbox`、`bmpt-preset`、`google-proxy`，另有 `_shared/` 共享层
- 根文档: `00-索引.md`、`结构说明.md`、`功能与实现.md`、`现状卡.md`、`已知问题清单.md`、`插件规范.md`、`PTC四范式.md`、`工具调用方法论-方案稿.md`
- 评审快照: GitHub `lanex2000/dsh-ab-plugins` 的 `01-DSH插件/`，单向导出，改动不回灌

## 判据与常用命令

- 全量门禁: GitHub Actions `lanex2000/dsh-ab-plugins` 的 `.github/workflows/checks.yml`（手动触发）
- 本地不留旧测试用例与结构核脚本（2026-12-12 令）；改代码至少做目标文件语法检查
- 人设: `node maid-agent-team-dsh/scripts/gen-persona.mjs --write` 生成，`node maid-agent-team-dsh/scripts/verify-sister-persona.mjs` 复核
- 纪律真源: `_shared/core/rules/*.md`（6 件）；改后由云端 CI 校验，不另抄一份
- 源码四件走 profile `link:` 直连，改源码即改运行态，需重启桌面端生效；`dsh-ops` 0.5.7 已从 bundles 摘除停用（2026-12-13）

## 存放与卫生

- `_logs/`、`data/`、`node_modules/` 不入库；不写 `.bak` 副本；归档/临时件放 `E:\Dev\Cache\dsh-scratch\<日期>-<任务>`
- 文档中文命名；文本口径按全局 AGENTS（正文不用全角句号、中英之间不留空格等）
- 改文档或结构后同步更新 `00-索引.md`、`结构说明.md`、`现状卡.md` 相关条目
