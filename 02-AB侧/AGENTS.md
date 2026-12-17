# AGENTS.md — AB 插件活源

> 2026-12-17 更新｜适用于 `C:\Users\LANE\.astrbot\data\plugins`；全局环境事实见 `C:\Users\LANE\.dsh\AGENTS.md`

## 仓范围

- 本目录是 AstrBot 插件的唯一活源（程序根 `D:\AstrBot`）；改完需重启后端
- 运行插件: `astr-core`、`astr-memory`、`astr-pulse`、`astr-tools`、`astr-tts`
- 根文档: `00-索引.md`、`结构说明.md`、`功能与实现.md`、`现状卡.md`、`插件规范.md`、`CHANGELOG.md`、`CONTRIBUTING.md`
- 评审快照: GitHub `lanex2000/dsh-ab-plugins` 的 `02-AB侧/`，由活源单向导出，不从快照回改
- 运行期数据 `astr-*/data/` 不入库；人设存 `data_v4.db`，磁盘镜像在 `E:\Dev\文档\04-数据与媒体\AB存档\人格\`

## 判据与常用命令

- 全量 CI: 快照仓库 `lanex2000/dsh-ab-plugins` 的 `.github/workflows/checks.yml`（`workflow_dispatch` 手动触发，支持 `inputs.scope=all/ab`），`ab` 作业做 `compileall` 与 `flake8 F821`（覆盖运行插件、`scripts/` 与 `工具/`）、`core_const` 边界、`shared-sync --check`、`prune-logs --selftest`、`ab-cli.py selftest` 与 `ab-smoke.py`
- 本地严禁跑测试与门禁套件，仅允许单文件 `python -m py_compile` 语法检查
- 共享原语真源在 `astr-core/abshared.py`、`pluginlog.py` 与 `abnet.py`（五端同源），由 `scripts/shared-sync.py` 单向同步，同源校验走 CI
- 重启: 结束后端进程树后走 `D:\AstrBot\.run-backend.cmd`；就绪判据=6185 返 200 且 6199 在听（2026-12-02 实测约 13 秒）

## 存放与卫生

- `astr-*/data/`、`pulse.db`、日志不入库；不写 `.bak`；临时件放 `E:\Dev\Cache\dsh-scratch\<日期>-<任务>`
- 覆盖/同步时排除 `astr-*/data/` 运行期真数据
- 文档中文命名；文本口径按全局 AGENTS
