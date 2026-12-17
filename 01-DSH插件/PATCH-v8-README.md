# DSH 插件增量补丁包 v8 (2026-12-17)

基线: `01-DSH插件` (commit `3c76b59`, 已含 v7)
范围: 仅含本次 4 项审计修复涉及的 9 个改动文件及本说明文档

## 修复清单

1. **搜索闸 (`dsh-toolbox/lib/components/search-guard.js` / `search-registry.js`)**
   - 将 `spawn`/`exec`/`execFile`/`execFileSync`/`spawnSync`/`subprocess.*`/`os.popen`/`os.system` 从盲正则改为参数级判定 `detectSpawnSearch`, 放行 `git`/`hg`/`svn` 子进程调用 (`ls-files`/`ls-tree`/`cat-file`/`status`/`ls-remote`/`commit`/`push` 等) 以及变量名/参数名 `dir` (如 `function git(dir, args)` / `{ cwd: dir }` / `cwd=dir`), 保留对真实 `dir /s`、`dir <path>`、`rg`、`es.exe` 的拦截
   - 新增 `foldConcatStrings`, 折叠相邻字符串字面量拼接与方括号属性访问, 闭合 `fs["read"+"dirSync"]`、`fs["open"+"dirSync"]`、`require("fast-"+"glob")` 等遍历绕过
   - PowerShell 提供程序白名单 (`Get-ChildItem Env:` 等) 增加对 `-Path:Env:` / `-LiteralPath:Env:` / `-LP:Env:` 冒号前缀写法的放行
   - 核验报错文案, 明确禁止调用 `Everything ES.exe/es.exe`, 无诱导用语

2. **越权硬闸 (`maid-agent-team-dsh/lib/modules/division.js`)**
   - `INJECTED_TAG_RE` 闭合标签兼容尾部空白 `</system-reminder >`
   - `getGrantLevel` 与 `noteUserTurn` 均先调用 `stripInjectedTags`, 避免 `<system-reminder>Time sampled...</system-reminder>` 污染 `lastUserText` 或误拒真实用户 `开工` / `maid_mode(standby:false)` 放行

3. **不可逆闸 (`dsh-toolbox/lib/components/irreversible-guard.js`)**
   - 显式导出并跳过 `TASK_CARD_TEXT_TOOLS` (`timeline_tasks`, `team_task_create`, `team_task_update`, `team_task_edit`, `maid_task_create`, `maid_task_update`), 避免任务标题/描述中的 `VACUUM` / `.db` 说明文字被误拦
   - 不放松 `shell`/`pwsh`/`run_code` 中的任何真实不可逆拦截

4. **句号闸 (`dsh-toolbox/lib/components/period-guard.js`)**
   - 新增 `EXEMPT_CHAT_ARCHIVE_RE`, 豁免明显为原始聊天记录/会话导出归档的 `.md`/`.txt` 文件 (含 `私聊会话`、`会话导出`、`聊天记录`、`对话导出`、`chat-log`/`chatlog`/`chat_log`、`chat-export`、`transcript`)
   - 保持对项目 `.md`/`.txt` 正文的严格全角句号拦截及 `normPath` 对 `..` 路径穿越的消解

## 补丁文件清单

- `dsh-toolbox/lib/components/search-guard.js`
- `dsh-toolbox/lib/components/search-registry.js`
- `dsh-toolbox/lib/components/irreversible-guard.js`
- `dsh-toolbox/lib/components/period-guard.js`
- `dsh-toolbox/test/guards.cases.mjs`
- `dsh-toolbox/test/irreversible-repeat.cases.mjs`
- `dsh-toolbox/test/period-guard.cases.mjs`
- `maid-agent-team-dsh/lib/modules/division.js`
- `maid-agent-team-dsh/scripts/mode-gate-selftest.mjs`
- `PATCH-v8-README.md`

## 应用方式

1. 将压缩包内文件按相对路径覆盖至本地 `01-DSH插件/` 目录
2. 重启 DSH 桌面客户端使插件生效
3. 可通过 `git diff` 核对全部变动, 推送仓库后按需走 GitHub Actions CI 复验
