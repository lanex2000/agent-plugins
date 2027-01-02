# AGENTS.md — DSH-Plugins

> 2026-12-16建｜2027-01-02按现役校正｜适用于`E:\Dev\DSH-Plugins`；全局环境事实见`%USERPROFILE%\.dsh\AGENTS.md`

## 仓范围

- 本目录是DSH侧唯一正本源码，工作副本已删；四包自研:`maid-agent-team-dsh`、`dsh-toolbox`、`bmpt-preset`、`google-proxy`，另有`_shared/`共享层.`dsh-ops`为上游件，当前desktop profile依赖与bundles均无它，旧补丁声明已随2027-01-02清理移除，仅剩`@dsh-ops/bash-win32-x64`运行时依赖，勿当现役，不属本仓自研.
- 根文档:`00-索引.md`、`结构说明.md`、`功能与实现.md`、`现状卡.md`、`已知问题清单.md`、`插件规范.md`、`PTC四范式.md`、`工具调用方法论-方案稿.md`、`插件侧长任务分块思考优化清单.md`
- 评审快照: GitHub `lanex2000/agent-plugins`的`01-DSH插件/`，单向导出，改动不回灌

## 判据与常用命令

- 全量门禁: GitHub Actions `lanex2000/agent-plugins`的`.github/workflows/checks.yml`（需审批触发）
- 严禁在本地跑AB / DSH / 反重力的任何语法/Lint/类型/干跑/测试、用例或门禁脚本（含`node --check`，无任何逃生口，仅唯一白名单`gen-persona.mjs --write`；全量门禁走云端获批CI）
- 人设: `node maid-agent-team-dsh/scripts/gen-persona.mjs --write`生成
- 纪律真源: `_shared/core/rules/*.md`（6件：`code-maid.quality.md`、`code-maid.rules.md`、`code-maid.testing.md`、`dev-sop.answer.md`、`dev-sop.report.md`、`dev-sop.rules.md`）；改后由云端CI校验，不另抄一份
- 源码四件走profile `link:`直连，改源码即改运行态，需重启桌面端生效；不另设工作副本或回灌步骤

## 合并调用与卫生

- **合并工具调用（PTC优先）**: 读取2+ 文件、目录探测、哈希/差异比对等只读与批处理动作，必须合并进同1个`run_code`（`Promise.all`或单脚本）一次返回摘要，禁止一文件一轮；补丁/压缩包限两步收工（第1步解压+读说明+全量比对，第2步覆盖+`git commit/push`+清理），禁止先`7z l`再分步；同文件多处修改优先`apply_patch`
- **零物理备份与禁跨目录对比**: Git仓内禁止建`before/`、`backup/`、`.bak`或工作克隆副本（留痕用`git diff`/`git commit`，回退用`git restore`）；禁止`git diff --no-index`/`Compare-Object`/`diff -r`/`fc`跨目录或逐文件对比（补丁包读完说明直接覆盖）；禁止直接调用`Everything ES.exe`/`es.exe`做无超时全盘`content:`检索（统一走`dsh_find`并限定`path`/`paths`）；`run_code`内`spawnSync`/`execFileSync`/`execSync`必须显式设置`timeout <= 30000`
- `_logs/`、`data/`、`node_modules/`不入库；归档/临时件放`E:\Dev\Cache\dsh-scratch\<日期>-<任务>`
- 文档中文命名；文本口径按全局AGENTS（正文不用全角句号、中英之间不留空格等）
- 改文档或结构后同步更新`00-索引.md`、`结构说明.md`、`现状卡.md`相关条目
