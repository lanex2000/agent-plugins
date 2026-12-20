# agent-plugins — DSH、AB 与 Antigravity 插件仓库

> 完整设计文档、架构现状与插件详卷统一归口至 [lanex2000/dev-docs/04-项目文档/agent-plugins](https://github.com/lanex2000/dev-docs/tree/main/04-项目文档/agent-plugins)。本仓为评测与云端 CI 门禁快照，改动须回活源后再重新导出。

> 本仓由原 `dsh-ab-plugins` 更名而来。

## 目录

- `01-DSH插件/`：DSH 桌面端插件套件(`maid-agent-team-dsh` / `dsh-toolbox` / `bmpt-preset` / `_shared` / `_registry` / `google-proxy` / `spec`)
- `02-AB侧/`：AstrBot 运行插件(`astr-core` / `astr-memory` / `astr-pulse` / `astr-tools` / `astr-tts` / `scripts` / `工具/`)
- `04-Antigravity插件/`：Antigravity 全局插件套件(`chief-partner` / `context-guard` / `everything-search` + `verify-agy-plugins.mjs`)

## CI 门禁

- 全仓唯一工作流 `.github/workflows/checks.yml`，仅手动触发(`workflow_dispatch`，支持 `inputs.scope`：`all` / `dsh` / `ab` / `agy`)。
- 三仓本地严禁跑全套测试与门禁(仅允许单文件 `node --check`、`python -m py_compile`、`gen-persona.mjs --write`)，结果以 GitHub Actions 为准。
- 不入库：人设私密内容、`_logs/`、`astr-*/data/`、`node_modules/`、`05-DSH会话导出/`。
- 上游依赖 `T-Auto/dsh-ops`(v0.5.7) 不再随本仓携带，按包依赖或子模块另行获取。
<!-- ci-trigger 2026-12-20 -->
