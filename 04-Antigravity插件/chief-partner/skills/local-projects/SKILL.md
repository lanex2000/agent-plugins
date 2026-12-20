---
name: local-projects
description: LANE 本机核心工程资产速查卡（DSH 插件正本、AB 插件现役坐标、现役校验命令与禁碰红线）.当任务涉及 DSH-Plugins、AstrBot、astr-*、maid-agent-team-dsh、dsh-toolbox、插件门禁或提交核查时按需读取，免去重复摸盘探路.
---

# LANE 本机核心工程资产速查卡

> 2026-12-14 刷新：旧工作副本 `E:\Dev\工作\DSH插件`／`E:\Dev\工作\AB插件` 已撤除；两仓现均在 `main` 直接改，旧 `_gates/run-gates.mjs` 与 `scripts/run-all-gates.py` 已不存在.

## 一、两套核心插件坐标（单一正本）

| 体系 | 正本仓（直接在此改） | 分支 |
| --- | --- | --- |
| **DSH 插件** | `E:\Dev\DSH-Plugins` | `main` |
| **AB 插件（AstrBot）** | `C:\Users\LANE\.astrbot\data\plugins` | `main` |

- **DSH 日志根**：`E:\Dev\DSH-Plugins\_logs`（含 `maid-agent-team-dsh\logs\`、`dsh-guards.log`、`obs-YYYYMMDD.jsonl`、`budget-YYYYMMDD.jsonl`）
- **DSH Desktop 实跑真源**：`D:\DeepSeek Harness\resources\app.asar`（`DeepSeek Harness.exe` 的 Electron `asarIntegrity=0`）；`C:\Users\LANE\.dsh\profiles\node_modules\@deepseek-ai\*` 只是指向 `E:\Dev\Node\Mise\...` CLI 版的软链，改它对 Desktop 无效
- **DSH 会话存储**：`C:\Users\LANE\.dsh\sessions\`（多帧拼接 `.jsonl.zstd`，严禁用单帧 `zstdDecompressSync` 整写覆盖以免丢后续帧）与 `C:\Users\LANE\.dsh\storages\workspace.json`
- **DSH 临时落盘根**：`E:\Dev\Cache\dsh-scratch`（`output-guard` 落盘目录 `tool-outputs\<YYYYMMDD>\`）
- **AstrBot 日志根**：`C:\Users\LANE\.astrbot\data\logs\`（主日志 `astrbot_debug.log`、插件日志 `plugins\astr-*-YYYY-MM-DD.log`）

## 二、绝对禁碰红线

1. **`dsh-ops/`**：上游原生件，严禁改写源码与文档（上游不适配 DSH 0.3.0，停用不等于删除）.
2. **`bmpt-preset/cordis.patch.yml`**：压缩触发比例（`thresholdRatio: 0.7`、`tool-result-pruner: 8192`）严禁随意调低，保全 `99.6%+` Prefix Cache.
3. **根 `docs/归档/`**：只读归档目录，未经用户明示不改动、不同步覆盖.
4. **AstrBot 运行期 `data/` 与数据库**：改 AB 插件只碰 `astr-*` 源码，不动 `data/`、`*.db`、`*.sqlite*` 与运行时数据.
5. **不自动重启服务、不自动 `git push`**：改完留本地提交与回滚点，重启与推送由用户自行决定.

## 三、现役校验命令（2026-12-14 实测口径）

### DSH 侧（在 `E:\Dev\DSH-Plugins` 跑）
- 单文件语法：`node --check <file>`；全仓 JS 语法：对 `git ls-files '*.js' '*.mjs' '*.cjs'` 逐项 `node --check`（现役 104 件）
- 人设真源链：改 `maid-agent-team-dsh\docs\persona\sisters-persona.md` 后跑 `node maid-agent-team-dsh/scripts/gen-persona.mjs --write`（自动内置自核），再验 `gen-persona.mjs --check` 与 `node maid-agent-team-dsh/scripts/verify-sister-persona.mjs`
- 本地不留检查类件：`dsh-toolbox/test/*.cases.mjs` 与七项 `scripts/*selftest*.mjs` 只存在云端仓，由 GitHub Actions `.github/workflows/checks.yml` 执行；本地不要新建或恢复这些文件
- 改动分层：纯人设/注释走重生成自核；≤3 文件小改跑改动文件 `node --check` 与定向探针；重量改动在本地跑全部可跑的语法与脚本后等用户推送由 CI 跑云端套件
- 正本提交：提交正文写 `判据：<命令或探针 => 读数>`；提交只落本地，不自动 push

### AB 侧（在 `C:\Users\LANE\.astrbot\data\plugins` 跑）
- 单文件语法：`python -X utf8 -m py_compile <file>`；整包：`python -X utf8 -m compileall -q astr-core astr-memory astr-pulse astr-tools astr-tts`
- 风格检查：`python -X utf8 -m flake8 astr-core astr-memory astr-pulse astr-tools astr-tts --exclude=__pycache__`
- 共享件同源：`python -X utf8 scripts/shared-sync.py --check`（`abshared.py`/`pluginlog.py`/`abnet.py` 四份同源）；改 `astr-core` 共享件后跑 `python -X utf8 scripts/shared-sync.py --write` 再 `--check`
- 日志清理自测：`python -X utf8 scripts/prune-logs.py --selftest`
- 现役提交钩子：commit 正文必须含全角冒号的 `判据：` 行；提交只落本地，不自动 push

## 四、改动与留痕口径
- 两仓均直接改正本；不再有单独工作副本，也不需要手工单向回灌
- 云端仓同步与 GitHub Actions 由用户明确指示后执行；助手不自动 push
- AB 改动范围只含 `astr-core`、`astr-memory`、`astr-pulse`、`astr-tools`、`astr-tts` 与 `scripts/` 源码，跳过 `data/` 与 `__pycache__/`
- 临时探针/抓取物只落 `E:\Dev\Cache\dsh-scratch\`，不写进两仓
