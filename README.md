# DSH、AB 与 Antigravity 插件仓库

> 快照导出,供网页端评审与云端 CI 门禁;这不是开发主仓,改动须回活源后再重新导出

## 目录

- `01-DSH插件/`:DSH桌面端插件套件(`maid-agent-team-dsh` / `dsh-toolbox` / `bmpt-preset` / `_shared` / `_registry` / `google-proxy` / `spec` / `docs`)
- `02-AB侧/`:AstrBot插件(`运行插件/astr-core` / `astr-memory` / `astr-pulse` / `astr-tools` / `astr-tts` / `scripts` 与 `工具/`,无独立 `02-AB侧/.github/`)
- `03-第三方-dsh-ops/`:dsh-ops上游件快照(第三方),**不含`runtime/`二进制**(约126MB);只作只读参考,别在这里改
- `04-Antigravity插件/`:Antigravity 全局插件套件(`chief-partner` / `context-guard` / `everything-search` + `verify-agy-plugins.mjs`)
- `05-DSH会话导出/`:2026-12 起的 DSH 会话原始档(按工作区/会话分目录,`session.v4.jsonl.zstd`;清单见该目录 `README.md`)
- 仓级指引:根 `AGENTS.md`、`01-DSH插件/AGENTS.md`、`02-AB侧/AGENTS.md`、`04-Antigravity插件/AGENTS.md`

## 检查

- 全仓唯一工作流 `.github/workflows/checks.yml`,**仅手动触发**(`workflow_dispatch`,支持可选 `inputs.scope`:`all` / `dsh` / `ab` / `agy`,默认 `all`):Actions 页 Run workflow,或 `gh workflow run checks.yml`
- DSH 侧:`node --check` 全量语法、`dsh-toolbox` 11 套 `test/*.cases.mjs` 护栏用例(全跑完汇总失败项)与 `dsh-toolbox/check.mjs`、`maid-agent-team-dsh` 10 项自检(`gen-persona --check` / `verify-sister-persona` / `mode-gate-selftest` / `ask-selftest` / `review-selftest` / `merged-tools-selftest` / `check-section-owners` / `check-tool-hook-order` / `check-surface` / `check-chain-pointer`)
- AB 侧:`compileall` 与 `flake8`(覆盖 5 插件、`scripts/` 与 `工具/`)、`core_const` 边界校验、`abshared.py`/`pluginlog.py`/`abnet.py` 五端同源校验(`shared-sync.py --check`)、`prune-logs.py --selftest`、`ab-cli.py selftest` 与 `ab-smoke.py`
- Antigravity 侧:`node 04-Antigravity插件/verify-agy-plugins.mjs`(语法、`everything-search` 同源与 MCP、`context-guard` 钩子与安全回归、`chief-partner` 人设与换班)
- 三仓本地严禁跑测试与门禁(仅允许单文件 `node --check`、`python -m py_compile`、`gen-persona.mjs --write`),结果以 GitHub Actions 为准

## 未包含

- 人格与人设私密内容、`astr-*/data`、日志、`node_modules`、dsh-ops 的 runtime 二进制

## 许可

- 自有部分随各目录文档;上游第三方许可收在 `03-第三方-dsh-ops/licenses/`
