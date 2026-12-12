# AGENTS.md — 本机全局（跨项目环境事实）

> 只放**环境事实**（工具在哪、机器规矩）。各仓自己的命令与结构写在**那个仓**的 `AGENTS.md` 里。
> 行为纪律（判据/留痕/不许假绿）由 `maid-agent-team-dsh` 内核注入`_shared/core/rules`六段纪律(2026-11-26核) ⇒ 此处不重复 ✗。

## 一、工具（绝对路径，别猜）

- 插件根：`E:\Dev\DSH-Plugins\`；技能＝`<插件>\skills\<名>\SKILL.md`（**放下目录即注册**，无需改码）
- 工作副本：已删(2026-12-04)；只在正本 `E:\Dev\DSH-Plugins` 改，改完即生效
- AB 侧：程序根 `D:\AstrBot`；**真正被 AstrBot 加载的是活源** `C:\Users\LANE\.astrbot\data\plugins`(工作副本已删)
- 改 AB 只改活源 `C:\Users\LANE\.astrbot\data\plugins`，改完重启后端；覆盖时排除 `astr-*/data/`（`pulse.db`、记忆、独白都是运行时真数据）
- AB 人设不在文件里，在 `data_v4.db` 的 `personas` 表（`烟青`／`烟青-群聊`）；磁盘镜像在 `E:\Dev\文档\04-数据与媒体\AB存档\人格\`
- DSH 桌面端插件目录：`C:\Users\LANE\.dsh\profiles\desktop`；装包用 `pnpm add`，**加载与否看 `package.json` 的 `dsh.profile.bundles`**（不在列表里＝装了也不加载）；CLI 不管 desktop profile，改完要重启桌面端

## 二、环境

- Windows ＋ PowerShell 7；DSH 两套并存：桌面 Electron 宿主 `0.2.2-rc.5`（2026-11-19 核）／CLI `dsh -V`＝`0.2.2-rc.1`
- 本机已无 WezTerm（2026-11-19 连 `~/.wezterm.lua` 与 PATH 条目一起删；TUI 退役后不再需要）
- profile（2026-11-19 核）：现役 `desktop`（2026-12-04 核：17 个 bundle；`dsh-dream-skin` 已卸）／`web`；`exp-ops44` 因依赖的 `DSH-Exp` 实验构建已删除而一并移除；`desktop` 由 Electron 独占托管（CLI 调它会**故意拒接**，不是故障）
- 插件现役(2026-12-08 核)：`dsh-toolbox` 1.1.0、`maid-agent-team-dsh` 1.1.0、`bmpt-preset` 1.1.0、`google-proxy` 1.0.0(四件 `link:` 直连源码)；`dsh-ops` 0.5.7(npm＋pnpm 补丁 `bmpt→ops-ptc`)、`dsh-context` 0.90.1、`dsh-session-manager` 0.7.13
- 邮箱 IMAP 凭据：`C:\Users\LANE\.dsh\secrets\qq-mail-imap.txt`（QQ 邮箱 sunny.lane@qq.com，仅当前用户可读；整理邮件时直接用，不要写进任何仓）
- AB 重启（2026-12-02 实测）：`taskkill /PID <后端python> /T /F` → `cmd /c D:\AstrBot\.run-backend.cmd`（隐藏窗口，输出重定向到 `backend-stdout/stderr.log`）；就绪判据＝`6185` 返 200 且 `6199` 在听，实测约 13 秒
- 两侧都要重启才换码：文件落盘不等于生效（2026-12-02 两边各踩一次）；DSH 桌面端重启后工具面与皮肤才刷新
- `D:\AstrBot\README-脚本清单.md` 里写的 `ab-service.ps1` 实际不存在，别照它找
- 系统截图已禁(2026-12-08)：`...\SystemApps\MicrosoftWindows.Client.Core_cw5n1h2txyewy\ScreenClippingHost.exe` 加 `Everyone:(DENY)(X)` 后 `Win+Shift+S` 不响应；**IFEO 对该进程无效**(`%1` 与 `cmd /c exit` 两版都试过)；回退 `icacls <path> /remove:d "Everyone"`；累积更新可能重置 ACL
- 截图走 ShareX(`D:\ShareX`)：`Alt+Shift+S` 矩形区域，`Ctrl/Alt/Shift+PrtSc` 另有分工；**单独 `PrtSc` 未绑定**
- 跨会话互通(2026-12-08)：`session_list`/`session_send`/`session_read` 走本机 `dsh-inbox` MCP(`127.0.0.1:8799`，token 在 `~/.dsh/inbox-token`)；`sync-mirror` 清单禁推 `_logs/`、`.bak`、`.log`

## 三、几条最容易犯的（本机实测）

1. **`.cmd` 只 ASCII ＋ CRLF**：中文注释／裸 LF 会让 cmd 把相邻行读串 ✗
2. **PowerShell**：形参别叫 `$Args`（自动变量，会变成空参）；`dsh` 等 `.ps1` shim 不设 `$LASTEXITCODE`（用 `$?`）；**判退出码不带管道**（`| Select-String` 会污染它）
3. **删除一律走回收站**（`…FileInfo/FileSystem::DeleteFile(..., 'SendToRecycleBin')`），不用 `Remove-Item` 直删
4. **找文件不许扫盘**：禁 `readdirSync` 递归、`find /`、`Get-ChildItem -Recurse` 全盘遍历（慢且卡）；一律用 `dsh_find`（Everything 索引，几十毫秒），搜内容先按名字或 `path` 圈定范围，再在同一范围内用 `content:` 搜。**run_code 里同样适用**：写 `await tools.dsh_find({...})`，别 `import("node:fs").readdirSync` 逐层列目录
5. **`python` 曾是空壳**：`WindowsApps\python.exe` 是 0 字节 reparse（Store 别名，机器 PATH 压过用户 PATH），真解释器在 `E:\Dev\Python\Python314`。2026-11-07 已把空壳送回收站，`python -V` 现在直接出 3.14.10；若哪天又没输出，先查这两处
6. **AB 日志有占用**：`D:\AstrBot\backend-stdout.log`／`backend-stderr.log` 被后端进程持有，运行中清不掉；要清先停进程，或起进程前清

## 四、文字口径（**硬**·大人令 2026-10-08）

（本节是文本卫生唯一真源；提示词㉚只引用不复述）

> 为什么破例写进"环境事实"文件：人设由 `maid-agent-team-dsh` 内核注入（原 `sister-mode-dsh` 2026-11-23 并入），现仅 `desktop` 档加载；
> 而助手输出在本GUI里**直渲染、无后处理缝**（`text-clean-dsh` 2026-11-05 已摘除）⇒ 模型不写对就没人修。故此处明写一条。

- **少用句号**：正文不用「。」，断句用「.」或直接换行；示例、引用与代码块保留原标点（大人 2026-11-03 口述）
- **中英数字之间不留空格**：写`TUI侧`✓、`TUI 侧`✗；写`1处`✓、`1 处`✗
- **术语内部自带空格保留**：`DSH TUI`／`DeepSeek Harness`／`Real-ESRGAN`✓（只收"中文旁"与"连续两个以上"）
- **连续空格压一格**；**全角`／`→半角`/`**；**全角`（）`→半角`()`**；零宽/BOM不留
- 代码块与行内代码内的字符**一律不动**（原样保留，归一规则只管正文）
- **汇报口径**（大人令 2026-11-07）：重启／起服务这类，只说结果——成了就一句「好了」，没成就说哪儿没起来. PID、端口、心跳时间、版本号、文件 mtime 一律不进正文，那些是留证据用的

## 五、助手临时脚本与产物

- 助手的临时脚本、抓取数据、预览图统一放 `E:\Dev\Cache\dsh-scratch\`（按 `<日期>-<任务>` 建子目录），**不要写进 AstrBot 工作区或项目目录**；用完自行清理。
- **禁写 .py 与 .ps1 办事**（大人令 2026-11-07）：一行命令能做的就一行，不许为一次性任务落脚本文件，也不许拿别的语言包一层去调

## 六、能力与通道（自我介绍别再说串）

| 能力 | 承载 | 不是 |
| --- | --- | --- |
| 命令执行 | `ops_bash`（MSYS Bash）与宿主 `pwsh` 都可用；长等待闸与搜索闸会拦，必要时加 `BLOCKING_OK=1` 或改用 `dsh_find` | 不是 python |
| 后台作业 | `ops_bash` 或 `pwsh` 的 `run_in_background`（job id 形如 `bash-…`／`pwsh-…`），`job_output` 收 | 不是前台跑 |
| 持久终端会话 | `terminal_*`，Windows 上后端 `shellDialect: pwsh` | 不是 bash 常驻 |
| 文件读写 | 常驻 `ops_inspect_local_file`；`glob/grep/read_files/edit_file` 先用 `ops_load_sdk` 按需加载（dsh-ops 0.5.7 披露策略） | 不是宿主 `read`（本档已不常驻） |
| 找文件 | `dsh_find`（Everything 索引，`es.exe`）；用法见三.4 | 不是 find/glob 扫盘 |
| 搜文件内容 | `dsh_find` 的 `content:` 前缀；先按名字或 `path` 圈小范围（三.4） | 不是 `ops_grep`/grep/findstr 扫盘 |
| 上网搜与抓页面 | `web_search`／`web_fetch` → HTTP 到 DeepSeek 官方接口 | 不是 python、不是 bash |
| 看图读图 | 宿主 `read_image` → 附件存储 → 多模态模型 | 不是 OCR |
| Office 读写 | `python-docx`／`python-pptx`／`openpyxl`（三件都走 python） | 不是 Node 原生 |
| 转 PDF／渲染预览 | LibreOffice Kit | 不是 python-docx |
| 压缩解压 | `D:\Modern 7-Zip\7z.exe`（不在 PATH，写全路径；中文加 `-sccUTF-8`） | 不是 tar、不是系统 7z |
| 交付展示 | 宿主提示里的`present`工具本档未挂；成品走正文/附件或`propose_action` | 不是`present` |

## 七、日志在哪（AB／NapCat）

- AstrBot 主日志：`C:\Users\LANE\.astrbot\data\logs\astrbot_debug.log`；插件日志：同目录下 `plugins\astr-<插件>-<日期>.log`
- 后端输出：`D:\AstrBot\backend-stdout.log`／`backend-stderr.log`
- NapCat 三处：`C:\ProgramData\NapCatQQ Desktop\logs\desktop`、`logs\bots`、`components\NapCatQQ\logs`


