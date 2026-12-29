# Antigravity 侧开发规则

- 本目录包含 3 套自研 Antigravity 全局插件：`chief-partner`（人设与模型换班钩子）、`context-guard`（512K 上下文与安全红线闸）、`everything-search`（只读本机检索 MCP），另装有外部扩展 `chuanban-token-analytics`
- 严禁在本机跑 `node --check`、`verify-agy-plugins.mjs`、`*.cases.mjs`、`node --test`、`pytest`、`npm test` 等任何语法/Lint/单测/门禁命令（三仓全面本地零检查），全量门禁由 GitHub Actions 获批后手动触发 `.github/workflows/checks.yml`（`scope=agy` 或 `all`）执行
- `everything-search/server/content.mjs` 与 DSH `dsh-toolbox/lib/everything/` 同源；`core.mjs` 基于 DSH 裁剪并扩展熔断/自拉互斥/deadline；改动前核对 `sync-check-dsh.mjs --check` 口径(CI 跑，本地禁跑)
- `chief-partner` 人设卡、注入横幅与说明文档严守零全角句号 `U+3002`，保护前缀缓存（同模型未压缩无 L2 信号时钩子必须返回 `{}`）
- `context-guard` 所有钩子必须保持异常 fail-open（不阻塞正常干活），状态读写一律持跨进程锁 + 原子重命名
- 修改本目录后同步检查根目录与三侧文档计数是否漂移
