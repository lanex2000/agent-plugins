---
name: everything-search
description: 使用本机 Everything 索引（MCP 工具 everything_find）做毫秒级只读文件检索。当需要在本机查找文件、按扩展名/修改时间/体积定位目标，或跨目录检索而不必递归扫盘时使用。
---

# Everything 本机极速检索指引

当 `everything_find` MCP 工具可用时，优先用它替代漫长的全盘/大目录递归扫描：

- **常用查法**：
  - 按目录找最近改过的文件：`{ query: "ext:md", path: "E:/Dev/DSH-Plugins", sort: "date", desc: true, max: 20 }`
  - 排除某目录/词：`{ query: "output-guard !node_modules !.git", path: "E:/Dev" }`
  - 只找目录：`{ query: "astr-", path: "E:/Dev", dirs: "only" }`
  - 正则模式：`{ query: ".*\\.cases\\.mjs$", path: "E:/Dev/DSH-Plugins", mode: "regex" }`
  - 内容检索：`{ content: "GATES", path: "E:/Dev/DSH-Plugins/dsh-toolbox", ext: "js,mjs", max: 5 }`
  - 多目录一次查：`{ query: "plugin.json", paths: ["C:/Users/LANE/.gemini/config/plugins", "E:/Dev/DSH-Plugins"], max: 10 }`
  - 翻页：上次结果用 `nextOffset` 作为下次的 `offset`
- **边界**：
  - 仅覆盖 Everything 已建立索引的磁盘，纯只读，不修改/不打开文件。
  - 若报 `Error 8 IPC not found`，服务端会自动后台拉起 `Everything.exe -startup` 并重试；查不到会明确回 0 条，无需反复换同义词硬撞。
