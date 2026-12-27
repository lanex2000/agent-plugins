# agent-plugins — DSH、AB 与 Antigravity 插件仓库

> 完整设计文档、架构现状与插件详卷统一归口至 [lanex2000/dev-docs/04-项目文档/agent-plugins](https://github.com/lanex2000/dev-docs/tree/main/04-项目文档/agent-plugins)；本仓为评测与云端 CI 门禁快照，改动须回活源后再重新导出

> 本仓由原 `dsh-ab-plugins` 更名而来

## 目录

- `01-DSH插件/`：DSH 桌面端插件套件(`maid-agent-team-dsh` / `dsh-toolbox` / `bmpt-preset` / `_shared` / `_registry` / `google-proxy` / `scripts` / `spec`)
  - `dsh-toolbox`：六件合一(`obs` / `guards` / `stream` / `everything` / `inbox` / `maid-lore`)，22 个组件文件、11 个测试套件(`test/*.cases.mjs`)与 `check.mjs`
  - 核心护栏口径：`blocking-guard`(禁前台干睡 `>=3s` 或单独成句 `>=1s`、`sleep>=60s`)、`repo-guard`(禁重克隆与禁私仓)、`repeat-guard`(3 分钟内网络操作连续失败 2 次熔断)、`guards/index.js`(`STOP-RETRY` 同闸连续撞闸 ≥2 次熔断 + 脚本载荷前置检查 + `tamper-guard` 高敏核心层仅认本轮显式 `tamper` 审批票，死锁层已删净)、`gate-guard`(严格零本地检查，仅白名单 `gen-persona.mjs --write`)
  - `maid-agent-team-dsh`：桌面档 `cordis.patch.yml` 启用 `kernel.nativeSkillTool: true`(由原生 `dsh-tool-skill` 接管)，`antiEarlyExit: false` 默认关闭
- `02-AB侧/`：AstrBot 运行插件(`astr-core` / `astr-memory` / `astr-pulse` / `astr-tools` / `astr-tts` / `scripts` / `工具/`)
- `04-Antigravity插件/`：Antigravity 全局插件套件(`chief-partner` / `context-guard` / `everything-search` + `verify-agy-plugins.mjs`)

## CI 门禁

- 全仓唯一工作流 `.github/workflows/checks.yml`，仅获大人明确批准后手动触发(`workflow_dispatch`，支持 `inputs.scope`：`all` / `dsh` / `ab` / `agy`)，严禁自动触发或轮询 CI
- 三仓本地零检查(严禁一切语法/Lint/类型/干跑/单测检查，仅白名单 `gen-persona.mjs --write`)；改完直接推仓标「待 CI」，结果以获批触发的 GitHub Actions CI 为准
- 不入库：人设私密内容、`_logs/`、`astr-*/data/`、`node_modules/`、`05-DSH会话导出/`、`.bak`/`before/` 副本
- 上游依赖 `T-Auto/dsh-ops` 现役 npm 0.5.11(不随本仓携带，profile 补丁已重放 bmpt 映射与 outcomeSchema 收口；`ops_glob`/`ops_grep` 不提供，文件检索统一走 `dsh_find`)
