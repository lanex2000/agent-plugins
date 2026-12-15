# Everything 本机极速检索（`everything-search` v2.0.0）

Antigravity 本地 MCP 插件,把 DSH 侧 `dsh_find` 的检索能力同源搬到 Antigravity

## 包含内容
- **MCP Server**(`mcp_config.json` → `server/everything-mcp.mjs`):零第三方依赖纯 Node.js Stdio MCP 服务端,暴露只读工具 `everything_find`
- **同源实现**:`server/core.mjs` / `server/content.mjs` 是 DSH `dsh-toolbox/lib/everything` 的原文副本,只改导出与 import 路径
- **Skill**(`skills/everything-search/SKILL.md`):按需检索速查

## 能力对照(与 DSH 版一致)
- 名字/路径/正则:`mode`: name | path | regex
- 内容检索:`content`(需配 `path` 或 `paths`;`literal` 默认定串、`caseSensitive` 默认否)
- 多目录:`paths: ["dirA","dirB"]`(不拆分号)
- 过滤与排序:`ext`、`dirs`、`sort`、`desc`
- 翻页与上限:`offset` / `nextOffset`、`maxFiles`(2000/上限 20000)、`maxBytesPerFile`(1MB/上限 8MB)

## 依赖与配置
- 默认探测 `D:\Everything\Everything ES.exe`、`C:\Program Files\Everything\es.exe`、`C:\Program Files (x86)\Everything\es.exe`
- 覆盖:`AGY_EVERYTHING_ES` 或 `DSH_EVERYTHING_ES`
- Everything 未运行时会自动 `-startup` 拉起并重试;连不上时返回 `reason: es-ipc`,不静默当"没找到"
