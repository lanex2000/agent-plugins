# AGENTS.md — agent-plugins

> 完整文档详卷见 [lanex2000/dev-docs/04-项目文档/agent-plugins](https://github.com/lanex2000/dev-docs/tree/main/04-项目文档/agent-plugins)｜本仓为评测快照，不是开发主仓。

## 核心规矩

- **改动回活源**：不在本仓直接开发；所有改动回到对应本地活源后再重新导出。
- **CI 唯一真源**：全仓仅通过 `.github/workflows/checks.yml` 手动触发校验；本地严禁跑测试与门禁(仅允许单文件语法检查与 `gen-persona.mjs --write`)。
- **运行态文件保护**：`04-Antigravity插件/chief-partner/rules/AGENTS.md`、`context-guard/rules/AGENTS.md` 与 `personas/` 为插件运行态读取文件，正本必须保留在代码仓。
- **禁入库清单**：`_logs/`、`astr-*/data/`、`node_modules/`、`05-DSH会话导出/`、`*.zstd`、`*.db`、私密向人设内容、`.bak` 备份文件。