# dsh-toolbox

## 一句话

六件合一:观测、拦截链、流去重与阶梯折旧、本机检索、外部入站口、女仆世界书动态注入,一个包、六条子路径、一份 cordis patch

- 2026-11-05:输出侧归一(`text-clean`)已摘除
- 2026-12-03:`stream` 补阶梯折旧(跨回合清旧思考链 + 整块折旧旧工具结果),与去重并列为两件
- 2026-12-12:`guards/index.js` 纯编排器化(拆出 `team-gate`、`resident-process-guard`、`ask-lifecycle`、`ptc-monitor`、`guard-state` 五件),删除冗余壳 `lib/obs/obs-writer.js`,观测/会话 ID/原子写盘统一复用 `_shared/core/`

## 装法

本机件,走 link 装配:

- 在 profile 的 `package.json` 里加 `"dsh-toolbox": "link:<插件仓根>/dsh-toolbox"`
- 在 `dsh.profile.bundles` 里写 `dsh-toolbox` 一条,位置放在 `maid-agent-team-dsh` 之前
- 在 profile 目录跑 `pnpm install`,确认 `node_modules/dsh-toolbox` 存在

## 开关

每个条目在 `cordis.patch.yml` 里各自独立:

- `dsh-toolbox-obs`:`config.obsLog.enabled`
- `dsh-toolbox-guards`:`config.foreground.enabled` 与 `config.repoGuard.enabled`;各闸模式在 `_shared/gate-modes.json` 的 `dsh-guards` 段按名字给 `block`/`warn`/`warn-once`/`off`
- `dsh-toolbox-stream`:`config.enabled`(关整件);去重 `config.dedupe.enabled`;折旧 `config.dedupe.compact`(对象,`false` 关)或环境变量 `CTX_COMPACT_DISABLED=1`;整件关 `CTX_DEDUPE_DISABLED=1`
- `dsh-toolbox-everything`:`config.enabled`;`esPath` 可指定 `es.exe`
- `dsh-toolbox-inbox`:`config.enabled`;`port` 与 `sessionId`
- `dsh-toolbox-maid-lore`:`config.enabled`;按关键词动态注入女仆世界书段落

## 判据

- 本地仅允许单文件 `node --check <file>` 语法核对;三仓严禁在本地运行测试与门禁套件
- 远端 CI:GitHub Actions `checks.yml`(`workflow_dispatch` 手动触发,`scope=dsh` 或 `all`)统一执行 `node 01-DSH插件/dsh-toolbox/check.mjs`(校验 `lib/` 语法与 6 条 exports 导入)与 `dsh-toolbox/test/` 下全部 11 套 `*.cases.mjs`(`approval-gate`、`ctx-compact`、`everything`、`gate-guard`、`guards`、`inbox`、`irreversible-repeat`、`maid-lore`、`output-guard`、`period-guard`、`read-cache`),全跑汇总失败项并写入 `GITHUB_STEP_SUMMARY`

## 闸一览(2026-12-12 对齐纯编排器现码)

`lib/guards/index.js` 作为纯编排器按 `buildChain` 顺序串联各闸组件,并由 `ask-lifecycle`、`ptc-monitor`、`guard-state`、`read-cache`、`output-guard`、`text-guard` 协同完成全生命周期防护:

| 闸/组件 | 拦什么或管什么 | 放行口 |
| --- | --- | --- |
| `team-gate` | 切 `duo`/`team` 且无近期 team 同意票时硬拦(已收紧为硬拦) | 已有近期 team 审批票;仅切 `standby=false` 不拦 |
| `resident-process-guard` | 禁从工具层以 `Start-Process`/`cmd start`/`nohup`/`setsid`/`Start-Job` 挂常驻子进程 | `RESIDENT_PROC_OK=1`;只读查询(`Get-Process`/`tasklist`)不拦 |
| `foreground` | 长耗时黑名单(包安装/容器构建/长驻 server 命令位/watch/heavy-build) | 日常短命令(`node`/`npm test`/`pytest`/`git`/`2>&1`/`vite build` 等)或后台开关/`FG_BAN_OFF=1` |
| `repo-guard` | 6 条危险 git(`push -f`/`reset --hard`/`clean -f`/`branch -D`/`checkout .`/删 `.git`) | 普通 commit 直接放行 |
| `irreversible-guard` | `DELETE FROM`/`VACUUM`/`DROP`/`TRUNCATE`/`format`/`diskpart`/`mkfs`/`dd`/删 `.db` | `IRREVERSIBLE_OK` |
| `blocking-guard` | 一次调用里 `sleep` 或定时器 >=60 秒、`while` 轮询、`for` 循环下载,`run_code` 内 `for`/`while`/`forEach` 循环串行调用 `spawnSync`/`execFileSync`/`execSync`,以及单次未设字面量 `timeout <= 30000` 的同步子进程(含方括号调用与防 `60 * 1000` 绕过) | 循环外显式设置字面量 `timeout <= 30000` 或 `BLOCKING_OK` |
| `repeat-guard` | 同一会话内同一工具同一参数连续第 5 次及小步碎读提醒 | `REPEAT_OK` 或取结果类豁免 |
| `approval-gate` | 跨批高风险变更/写盘需审批确认 | 审批票或 `APPROVAL_GATE_OFF=1` |
| `delete-guard` | 直删命令(`rm`/`Remove-Item` 等) | 回收站写法或 scratch 与 Temp |
| `wait-agent-guard` | `wait_agent`/阻塞 `job_output`/`sleep>=60s`/裸 `wait`/`tail -f` | 短等 `sleep 1~15s` 放行或非 BMPT 档 |
| `search-guard` | 白名单化:拦搜索程序(`grep`/`rg`/`find`/`fd`/`ls`/`dir`/`tree`/`jq`/`es`/`Get-ChildItem` 等)、包装器与 `run_code` 内通过 `spawn`/`exec` 或变量路径调用 `Everything ES.exe`/`es.exe` 全盘检索;管道尾 `Select-String`/`sls` 仅拦 `-Path`/`-LiteralPath`/`-Recurse` 或额外文件路径位置参数 | `dsh_find`(必须限定 `path`/`paths`)、`read`/`read_image`、特殊用途命令(`git`/`hg`/`svn`)、管道纯过滤(含 `Select-String -Pattern`),总开关 `SEARCH_GUARD_OFF=1` |
| `gate-guard` | 彻底禁绝 AB/DSH/反重力三仓(含 `cwd`、`dsh-scratch` 临时副本与循环批跑)本地测试与门禁(无逃生口,须推送走 GitHub Actions CI);新增 `no-backup-copy` 硬拦 `before/`、`.bak` 副本、递归拷贝/本地 `git clone` 与 `git show HEAD` 导出留底(无逃生口);新增 `no-dumb-diff` 硬拦 `git diff --no-index`/`Compare-Object`/`diff -r`/`fc`(无逃生口);同时拦 `gh workflow run` 及 `gh api .../actions/workflows/.../dispatches` CI 手动触发 | 单文件 `node --check`、`python -m py_compile`、`gen-persona.mjs --write`;清理旧备份(`Remove-Item`/`rm`)、标准 `git diff`/`stash`/`restore` 与远程 `git clone https://` 放行;CI 触发须真实用户审批票(不得用 `GATE_OK=1` 绕过) |
| `period-guard` | 拦写入/编辑 `.md`/`.txt` 正文时净新增全角句号 | 归档/第三方/test/spec 目录豁免 |
| `text-guard` | 写后文本卫生与 `.js` 语法检查(失败回滚,覆盖 `ops_batch`/`apply_patch`) | 达标即放 |
| `output-guard` | 写时超长输出(>10KB/命令>8KB/>7168字/>180行)落盘至 `dsh-scratch/tool-outputs` 并截断至 <=6800 字 | 文件读写/协议工具/`dsh_find`/`FULL_OUTPUT_OK`/`no_truncate:true`/`OUTPUT_GUARD_OFF=1` |
| `read-cache` | `tools/post-execute` 顶层直调重复读短路(热区窗口 18,写盘失效,连续二次放行逃生,PTC 内层跳过) | 内容变更/写盘失效/连续二次强读 |
| `ask-lifecycle` / `ptc-monitor` / `guard-state` | 提问超时部分答案落盘与审批票签发、PTC 批量度提示(`[ptc-hint]`)与二连熔断(`[STOP-RETRY]`)、有界运行期状态表 | 编排支撑组件 |

模式在 `_shared/gate-modes.json` 的 `dsh-guards` 段按闸名配置,通过 `_shared/gate-modes.mjs` 按 mtime 缓存读取

## stream 阶梯折旧(2026-12-09 对齐现码)

- 判据:由远端 CI `checks.yml`(`dsh` 作业)执行 `dsh-toolbox/test/ctx-compact.cases.mjs`,末行 `CASES PASS total=11`
- 默认:`hotToolTurns 24`、`stepToolTurns 120`、`minWatermarkStep 120`、`watermarkChars 1800000`、`foldMinChars 1200`、`maxSessions 64`
- 规则:system 去重改为**正序保留首次出现**保 KV Prefix Cache;跨用户回合清旧思考链;工具结果按步长或字符水位整块折到热区之前(热区 24 条与短于 1200 字不动),水位线推进时同步折叠热区外超长 `run_code` 代码入参(`>1200` 字)并保留 `description`
- 占位符:`[ctx-compact已折旧|工具:read|原长:N字|需要时请重读]`,不含时间戳;锚点用 `tool_call_id`,宿主前裁不下标漂移
- 关:config `compact:false` 或 `CTX_COMPACT_DISABLED=1`

## 共享原语与辅助件

- 观测写入器统一直引 `_shared/core/obs-writer.mjs`(原 `lib/obs/obs-writer.js` 壳已于 2026-12-12 删除)
- 会话 ID 解析统一直引 `_shared/core/session-id.mjs`,原子写盘统一直引 `_shared/core/atomic-fs.mjs`,路径真源直引 `_shared/core/dsh-paths.mjs`
- `stream-hook.js` 位于 `lib/stream/stream-hook.js`,供 `stream` 挂接 `llm/stream` 瀑布流

## 踩过

- `guards` 只挂一个 `tools/execute` 钩子,链数组顺序即拦截顺序;加闸要进 `buildChain`,别另挂钩子;`textGuard.mount(ctx)` 须位于 `ctx.on("tools/execute")` 之前
- `delete-guard` 的命令工具集不含 `run_code`,代码里 fs 删除由 `irreversible-guard` 兜;别以为删除闸能管住 `run_code`
- 内层工具调用同样过 `tools/execute`(当年 `ops_bash` 实测被 `foreground` 拦,现宿主 `pwsh` 同理),不经过的是代码里直接 fs 操作
- `everything` 的 es 调用有 IPC not found 自愈:先自拉 Everything 再重试一次,两次都失败才报
- `inbox` 重投按「会话+模式+正文」的 sha256 键去重;键改了等于关掉去重
- `stream` 去重后必须原样 `next()`,不改造流
- 写盘告警白名单含 `E:/Dev/工作`、`E:/Dev/文档`(2026-11-26 自决):只影响 `path-warn` 日志,不拦写盘
