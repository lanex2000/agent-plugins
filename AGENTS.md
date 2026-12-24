# AGENTS.md — agent-plugins

> 完整文档详卷见 [lanex2000/dev-docs/04-项目文档/agent-plugins](https://github.com/lanex2000/dev-docs/tree/main/04-项目文档/agent-plugins)｜本仓为评测快照，不是开发主仓

## 核心规矩

- **改动回活源**：不在本仓直接开发；所有改动回到对应本地活源后再重新导出
- **CI 唯一真源**：全仓仅通过 `.github/workflows/checks.yml` 手动触发校验(仅获大人明确批准后触发,禁自动触发或轮询 CI)；本地严禁任何语法/Lint/类型/单测/门禁检查(仅允许 `gen-persona.mjs --write`)
- **运行态文件保护**：`04-Antigravity插件/chief-partner/rules/AGENTS.md` 与 `personas/` 为插件运行态读取文件，正本必须保留在代码仓(`04-Antigravity插件/context-guard/` 无 `rules/AGENTS.md`)
- **现行关键护栏**：`dsh-toolbox/lib/guards` 统一编排拦截链与脚本载荷前置检查(含 `tamper-guard` 两层防篡改闸：死锁层无审批口硬拦 / 高敏核心层仅认本轮显式 `tamper` 审批票)；禁前台干睡(`>=3s` 或单独成句 `>=1s`)与 `sleep>=60s`；后台作业起完即停手等自动回报，禁反复调 `job_output` 轮询；禁重复 `git clone`/`gh repo clone`、禁擅建私仓或擅改既有仓可见性、禁无端脱敏；文件检索统一走 `dsh_find`(`dsh-ops`/TUI/`DshRelay` 已退役)；3 分钟内网络操作连续失败 2 次触发 `[网络熔断]`；同闸连续撞闸 ≥2 次触发 `[STOP-RETRY]`
- **禁入库与留痕**：`_logs/`、`astr-*/data/`、`node_modules/`、`05-DSH会话导出/`、`*.zstd`、`*.db`、私密向人设内容、`.bak` 与 `before/` 副本(比对与回退统一走 `git diff`/`stash`/`restore`)
