---
name: local-projects
description: LANE 本机核心工程资产速查卡（DSH 插件正本、AB 插件现役坐标、云端 CI 校验口径与禁碰红线）；当任务涉及 DSH-Plugins、AstrBot、astr-*、maid-agent-team-dsh、dsh-toolbox、agent-plugins、插件门禁或提交核查时按需读取，免去重复摸盘探路
---

# LANE 本机核心工程资产速查卡

> 2026-12-20 刷新：旧工作副本 `E:\Dev\工作\DSH插件`／`E:\Dev\工作\AB插件` 已撤除；两仓现均在 `main` 直接改，云端汇总与 CI 仓已定名为 `lanex2000/agent-plugins`，三仓全面实行本地零检查与手动批准 CI

## 一、两套核心插件坐标（单一正本）

| 体系 | 正本仓（直接在此改） | 分支 | 云端汇总仓 |
| --- | --- | --- | --- |
| **DSH 插件** | `E:\Dev\DSH-Plugins` | `main` | `lanex2000/agent-plugins` (`01-DSH插件/`) |
| **AB 插件（AstrBot）** | `%USERPROFILE%\.astrbot\data\plugins` | `main` | `lanex2000/agent-plugins` (`02-AB侧/`) |

- **DSH 日志根**：`E:\Dev\DSH-Plugins\_logs`（含 `maid-agent-team-dsh\logs\`、`dsh-guards.log`、`obs-YYYYMMDD.jsonl`、`budget-YYYYMMDD.jsonl`）
- **DSH Desktop 实跑真源**：`D:\DeepSeek Harness\resources\app.asar`（`DeepSeek Harness.exe` 的 Electron `asarIntegrity=0`）；`%USERPROFILE%\.dsh\profiles\node_modules\@deepseek-ai\*` 只是指向 `E:\Dev\Node\Mise\...` CLI 版的软链，改它对 Desktop 无效
- **DSH 会话存储**：`%USERPROFILE%\.dsh\sessions\`（多帧拼接 `.jsonl.zstd`，严禁用单帧 `zstdDecompressSync` 整写覆盖以免丢后续帧）与 `%USERPROFILE%\.dsh\storages\workspace.json`
- **DSH 临时落盘根**：`E:\Dev\Cache\dsh-scratch`（`output-guard` 落盘目录 `tool-outputs\<YYYYMMDD>\`）
- **AstrBot 日志根**：`%USERPROFILE%\.astrbot\data\logs\`（主日志 `astrbot_debug.log`、插件日志 `plugins\astr-*-YYYY-MM-DD.log`）

## 二、绝对禁碰红线

1. **`dsh-ops/`**：上游件，不随 `lanex2000/agent-plugins` 携带，现由 profile 装 npm 0.5.11(`ops_glob`/`ops_grep` 不提供，DSH 侧文件检索统一走 `dsh_find`)，上游源码严禁改写
2. **`bmpt-preset/cordis.patch.yml`**：压缩触发比例（`thresholdRatio: 0.7`、`tool-result-pruner: 8192`）严禁随意调低，保全 `99.6%+` Prefix Cache
3. **根 `docs/归档/`**：只读归档目录，未经用户明示不改动、不同步覆盖
4. **AstrBot 运行期 `data/` 与数据库**：改 AB 插件只碰 `astr-*` 源码，不动 `data/`、`*.db`、`*.sqlite*` 与运行时数据
5. **不自动重启服务、不自动 `git push`、不擅改仓可见性或无端脱敏**：改完留本地提交与回滚点，推送、重启与 CI 触发均由用户自行决定

## 三、现役校验口径（2026-12-20，三仓本地零检查 + CI 唯一真源）

- **统一硬规**：DSH / AB / Antigravity 三仓本地**严禁**执行任何语法/Lint/类型/干跑/单测/门禁检查(含 `node --check`、`flake8`、`py_compile`、`shared-sync.py --check`/`--write`、`prune-logs.py --selftest`、`*.cases.mjs`、`*selftest*.mjs`)；全仓唯一本地白名单是改 `maid-agent-team-dsh\docs\persona\sisters-persona.md` 后跑 `node maid-agent-team-dsh/scripts/gen-persona.mjs --write`
- **云端唯一工作流**：`lanex2000/agent-plugins` 根 `.github/workflows/checks.yml` 仅通过 `workflow_dispatch` 手动触发(`scope`：`all`/`dsh`/`ab`/`agy`)——推送本身不触发 CI，必须获用户明确批准后手动触发且严禁轮询 CI
- **CI 覆盖清单**：
  - `guard-regression`：禁入库 `05-DSH会话导出/`、`*.zstd`/`*.db`/`*.sqlite*` 与本机用户名路径残留
  - `dsh`：`node --check`、`dsh-toolbox/check.mjs` 与 `dsh-toolbox/test/*.cases.mjs`（注：`maid-agent-team-dsh` 8 项脚本当前未接入 `.github/workflows/checks.yml`）
  - `ab`：`python3 -m compileall -q '02-AB侧'`、`02-AB侧/运行插件/scripts/shared-sync.py --check`、`02-AB侧/运行插件/scripts/ab-smoke.py` 与 `python3 -m flake8 --config '02-AB侧/.flake8' '02-AB侧'`（F821）
  - `agy`：`node 04-Antigravity插件/verify-agy-plugins.mjs`
- **本地不留测试件**：`dsh-toolbox/test/*.cases.mjs` 与 `*selftest*.mjs` 只留云端仓，本地不要新建或恢复
- **共享件口径**：AB 侧 `abshared.py`/`pluginlog.py`/`abnet.py` 为五件同源，改动时直接同步编辑各包源码，不依赖本地检查脚本
- **提交正文口径**：T0 与直通车小改不强制 `判据：` 行；重量改动补齐 `判据：` 行(未获准跑 CI 时标「待 CI」)；AB 仓若启用本地 `pre-commit` 钩子则按钩子格式附 `判据：` 行

## 四、改动与留痕口径
- 两仓均直接改正本，不再有单独工作副本；收到的补丁包按「解压到 `dsh-scratch` 跳过测试件 → 直覆活源并 `git commit` → 按需脱离重启 AB → 清临时件」四步落盘
- 禁留 `.bak` 与 `before/` 副本(比对与回退统一走 `git diff`/`stash`/`restore`)
- AB 改动范围只含 `astr-core`、`astr-memory`、`astr-pulse`、`astr-tools`、`astr-tts` 与 `scripts/` 源码，跳过 `data/` 与 `__pycache__/`
- 临时探针/抓取物一律落 `E:\Dev\Cache\dsh-scratch\`，不写进两仓

## 五、AB 脱离重启防呆（对齐 `maid-ab-restart`）
- **严禁挂工具壳直启**：Antigravity 工具壳结束时会按进程树/Job Object 回收普通子进程；默认实路径 `<ASTRBOT_DIR>` 为 `D:\AstrBot`（以环境变量为准）；停旧拉新前如不确定宿主是否允许脱离，先拉起轻量探针验证命令返回后仍存活：
  ```powershell
  $si = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly
  Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'powershell -NoProfile -Command Start-Sleep -Seconds 5'; CurrentDirectory = 'D:\AstrBot'; ProcessStartupInformation = $si }
  ```
- **脱离隐窗拉起优先级**：
  1. **优先**：杀旧前先用 `Test-Path "$env:USERPROFILE\Desktop\AstrBot-WebUI.lnk"` 校验快捷方式存在，再用 `explorer.exe` 拉起桌面快捷方式（无黑窗且天然脱离工具壳进程树）：`explorer.exe "$env:USERPROFILE\Desktop\AstrBot-WebUI.lnk"`
  2. **无桌面/兜底**：停旧进程后只做**一次** WMI 脱离拉起，必须带 `ShowWindow = 0` 隐窗防弹 CMD 黑框，并显式传 `CurrentDirectory`：
     ```powershell
     $si = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly
     Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'cmd.exe /c "D:\AstrBot\.run-backend.cmd"'; CurrentDirectory = 'D:\AstrBot'; ProcessStartupInformation = $si }
     ```
- **跨端排障顺序**：常驻服务在无崩溃日志情况下突然消失时，先查反重力/DSH 最近会话是否动过相关进程，再翻本端日志
- **跨调用就绪校验（禁只报「刚拉起 2 秒」PID）**：拉起命令结束后，必须通过**独立工具调用**核验四项全绿：① `127.0.0.1:6199`（WS）监听就绪；② `http://127.0.0.1:6185/` 返回 200；③ `astrbot_debug.log` 出现新的 `AstrBot started.`；④ 后端仅 1 个常驻进程（任一失败必须明报「未起来」，严禁口头宣告完成）
