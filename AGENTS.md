# AGENTS.md — dsh-ab-plugins 快照仓库

> 2026-12-16 建｜本仓是评测快照，不是开发主仓

## 对应关系

| 本仓目录 | 对应活源 |
| --- | --- |
| `01-DSH插件/` | `E:\Dev\DSH-Plugins` |
| `02-AB侧/` | `C:\Users\LANE\.astrbot\data\plugins` |
| `03-第三方-dsh-ops/` | 上游 dsh-ops 只读快照 |
| `04-Antigravity插件/` | `C:\Users\LANE\.gemini\config\plugins` |

## 规矩

- 本仓是快照导出，改动回活源后再重新导出，不在这里直接开发
- 全仓唯一工作流 `.github/workflows/checks.yml`，仅手动触发；结果以 Actions 为准
- 不入库: `_logs/`、`astr-*/data/`、`node_modules/`、dsh-ops runtime 二进制、人设私密内容
- 两侧各有 `AGENTS.md` 说明其活源范围与判据；根环境事实见 `C:\Users\LANE\.dsh\AGENTS.md`
