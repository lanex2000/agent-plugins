# Antigravity 侧开发规则

- 本目录包含 3 套 Antigravity 全局插件：`chief-partner`（人设与模型换班钩子）、`context-guard`（512K 上下文与安全红线闸）、`everything-search`（只读本机检索 MCP）
- 严禁在本机跑 `verify-agy-plugins.mjs`、`*.cases.mjs`、`node --test`、`pytest`、`npm test`；本地只允许 `node --check <改动文件>` 做静态语法校验，全量门禁由 GitHub Actions 手动触发 `.github/workflows/checks.yml`（`scope=agy` 或 `all`）执行
- `everything-search/server/content.mjs` 与 `core.mjs` 关键纯函数与 `01-DSH插件/dsh-toolbox/lib/everything/` 保持同源，改动前核对 `sync-check-dsh.mjs --check` 口径
- `chief-partner` 人设卡、注入横幅与说明文档严守零全角句号 `U+3002`，保护前缀缓存（同模型未压缩无 L2 信号时钩子必须返回 `{}`）
- `context-guard` 所有钩子必须保持异常 fail-open（不阻塞正常干活），状态读写一律持跨进程锁 + 原子重命名
- 修改本目录后同步检查根目录与三侧文档计数是否漂移
