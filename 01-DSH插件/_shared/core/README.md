# core —— 跨插件共享原语与规则真源

> 更新:2026-12-12
> 定位:DSH 侧跨插件唯一单一真源层,承载 6 段纪律真源与 5 个 `.mjs` 基础原语

## 一、现役模块一览

| 文件/目录 | 职责 | 主要消费者 |
| --- | --- | --- |
| `rules/*.md`(6件) | 六段工程与代码纪律真源 | `maid-agent-team-dsh/lib/core/kernel.js` |
| `inject-sections.mjs` | 六段纪律的段名/文件/order 偏移单一真源 | `maid-agent-team-dsh/lib/core/kernel.js`、`scripts/check-section-owners.mjs` |
| `dsh-paths.mjs` | `DSH_HOME` 与 `DSH_SCRATCH` 路径推导单一真源 | `dsh-toolbox/lib/components/{output-guard,ask-lifecycle}.js`、`maid-agent-team-dsh/lib/persona/{index,naming}.js` |
| `obs-writer.mjs` | JSONL 观测写入器(`bjTimestamp`/`dayStamp`/`makeJsonlWriter`) | `dsh-toolbox/lib/{obs/components/obs-log,stream/components/dedupe,guards/index,components/ask-lifecycle}.js`、`maid-agent-team-dsh/lib/{modules/budget,persona/index}.js` |
| `session-id.mjs` | 跨插件统一会话 ID 解析(`resolveSessionId`,2026-12-12 自 `maid-agent-team-dsh/lib/core/session-id.js` 上浮) | `dsh-toolbox/lib/{guards/index,components/team-gate,components/ptc-monitor}.js`、`maid-agent-team-dsh/lib/{index,core/call-gate,modules/session-bridge}.js` |
| `atomic-fs.mjs` | 跨插件统一原子写盘原语(`atomicWriteText`/`atomicWriteJson`,带 Windows 句柄短重试与 `.tmp` 清理,2026-12-12 上浮) | `maid-agent-team-dsh/lib/{modules/division,modules/ask,flow/store}.js`、`dsh-toolbox/lib/inbox/inbox-store.js` |
| `params/` | 历史参数总表留档(`参数总表-20261031.md`) | 只读参考 |

## 二、已清理的旧文件(2026-12-12)

原 `core/` 下 6 个已退役死文件已删除:`check.mjs`、`eslint.config.mjs`、`desktop-abs-baseline.txt`、`gen-doc-index.mjs`、`post-restart-check.mjs`、`scan-exclude.json`;更早退役的 `check-rules.mjs` 与 `fixed-checks.*` 已迁至 GitHub Actions(`checks.yml`)与各包自检脚本

## 三、工具位与配置

| 工具 | 位置 | 谁用 | 重装 |
| --- | --- | --- | --- |
| `eslint` + `globals` | `_shared/node_modules`(devDependency,已入 `.gitignore`) | 仓根 ESLint 语法与命名检查 | `cd _shared && npm i` |
| ESLint 配置 | **仓根** `eslint.config.mjs` | 同上 | 改规则只改这一件 |

> **为什么配置在仓根**:ESLint 9+ 以配置文件所在目录为 basePath,放 `_shared/core` 会让兄弟插件目录落在 basePath 外被拒不扫

## 四、跨包依赖口径

**本机插件一律「整仓加载」(profile 里 `link:` 直连源码目录),不发 npm 包**

- 各插件直接相对路径 `import` `_shared/core/*.mjs` 属正常且受 `maid-agent-team-dsh/lib/core/readiness.js` 启动前校验保护
- **只加不删铁律**:共享原语导出名与 `inject-sections.mjs` 段表只许增量扩展,不许破坏既有消费者调用签名
- 改纪律段只改 `rules/*.md`,改后跑 `node maid-agent-team-dsh/scripts/check-section-owners.mjs` 与全仓 `node --check` 验证