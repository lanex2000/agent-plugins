# DSH 与 AB 插件仓库

> 快照导出,供网页端评审;这不是开发主仓,改动不回灌

## 目录

- `01-DSH插件/`:DSH 桌面端插件套件(maid-agent-team-dsh / dsh-toolbox / bmpt-preset / _shared / google-proxy / spec / docs)
- `02-AB侧/`:AstrBot 插件(astr-core / astr-memory / astr-pulse / astr-tools / astr-tts / scripts)
- `03-第三方-dsh-ops/`:dsh-ops 上游件快照(第三方),**不含 `runtime/` 二进制**(约 126MB);只作只读参考,别在这里改

## 检查

- 工作流 `.github/workflows/checks.yml`,**仅手动触发**:Actions 页 Run workflow,或 `gh workflow run checks.yml`
- DSH 侧:语法、8 套 case、人设与结构判据
- AB 侧:`compileall`、abshared 同源、10 套快检
- 本地不再保留检查脚本,结果以 Actions 为准

## 未包含

- 人格与人设私密内容、`astr-*/data`、日志、`node_modules`、dsh-ops 的 runtime 二进制

## 许可

- 自有部分随各目录文档;上游第三方许可收在 `03-第三方-dsh-ops/licenses/`
