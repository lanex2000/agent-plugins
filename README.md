# DSH与AB插件仓库

> 快照导出,供网页端评审;这不是开发主仓,改动不回灌

## 目录

- `01-DSH插件/`:DSH桌面端插件套件(`maid-agent-team-dsh` / `dsh-toolbox` / `bmpt-preset` / `_shared` / `_registry` / `google-proxy` / `spec` / `docs`)
- `02-AB侧/`:AstrBot插件(`运行插件/astr-core` / `astr-memory` / `astr-pulse` / `astr-tools` / `astr-tts` / `scripts`,无独立`02-AB侧/.github/`)
- `03-第三方-dsh-ops/`:dsh-ops上游件快照(第三方),**不含`runtime/`二进制**(约126MB);只作只读参考,别在这里改
- 仓级指引:根 `AGENTS.md`、`01-DSH插件/AGENTS.md`、`02-AB侧/AGENTS.md`

## 检查

- 全仓唯一工作流`.github/workflows/checks.yml`,**仅手动触发**:Actions页Run workflow,或`gh workflow run checks.yml`
- DSH侧:`node --check`全量语法、`dsh-toolbox`9套`test/*.cases.mjs`护栏用例、`maid-agent-team-dsh`6项自检(`mode-gate-selftest` / `ask-selftest` / `review-selftest` / `check-section-owners` / `check-tool-hook-order` / `check-surface`)
- AB侧:`compileall`、`abshared.py`/`pluginlog.py`同源校验(`shared-sync.py --check`)、`prune-logs.py --selftest`
- 本地不再保留总闸脚本,结果以Actions为准

## 未包含

- 人格与人设私密内容、`astr-*/data`、日志、`node_modules`、dsh-ops的runtime二进制

## 许可

- 自有部分随各目录文档;上游第三方许可收在`03-第三方-dsh-ops/licenses/`
