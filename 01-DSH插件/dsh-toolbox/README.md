# dsh-toolbox

## 一句话

五件合一: 观测、拦截链、流去重、本机检索、外部入站口, 一个包、五条子路径、一份cordis patch。

2026-11-05: 输出侧归一(text-clean)已摘除。
2026-12-03: stream补阶梯折旧(跨回合清旧思考链+整块折旧旧工具结果), 与去重并列为两件。

## 装法

本机件, 走link装配:

- 在profile的package.json里加 "dsh-toolbox": "link:E:/Dev/DSH-Plugins/dsh-toolbox"
- 在dsh.profile.bundles里写dsh-toolbox一条, 位置放在maid-agent-team-dsh之前
- 在profile目录跑pnpm install, 确认node_modules/dsh-toolbox存在

## 开关

每个条目在cordis.patch.yml里各自独立:

- dsh-toolbox-obs: config.obsLog.enabled
- dsh-toolbox-guards: config.foreground.enabled与config.repoGuard.enabled;各闸模式在_shared/gate-modes.json的dsh-guards段按名字给block/warn/warn-once/off
- dsh-toolbox-stream: config.enabled(关整件); 去重config.dedupe.enabled; 折旧config.dedupe.compact(对象,false关)或环境变量CTX_COMPACT_DISABLED=1; 整件关CTX_DEDUPE_DISABLED=1
- dsh-toolbox-everything: config.enabled; esPath可指定es.exe
- dsh-toolbox-inbox: config.enabled; port与sessionId

## 判据

- 判据:GitHub Actions `checks.yml`(手动触发;本地不再保留 `_gates/` 与 `test/`)
- 活源:node check.mjs对lib下全部js/mjs跑node --check,末行打印PASS files/failed计数
- 语法:node --check 逐个过(CI 里跑 105 件)
- 文本:CI 文本判据(全角句号/全角括号/连续空格)在 CI 里跑

## 闸一览(2026-12-01 Gemini 4 Neon对齐二阶段现码)

| 闸 | 拦什么 | 放行口 |
| --- | --- | --- |
| foreground | 长耗时黑名单(包安装/容器构建/长驻server命令位/watch/heavy-build) | 日常短命令(`node`/`npm test`/`pytest`/`git`/`2>&1`/`vite build`等)或后台开关/`FG_BAN_OFF=1` |
| irreversible-guard | DELETE FROM/VACUUM/DROP/TRUNCATE/format/diskpart/mkfs/dd/删.db | `IRREVERSIBLE_OK` |
| repeat-guard | 同一会话内同一工具同一参数连续第5次 | `REPEAT_OK`或取结果类豁免 |
| blocking-guard | 一次调用里sleep或定时器≥60秒、while轮询、for循环下载 | `BLOCKING_OK` |
| delete-guard | 直删命令 | 回收站写法或scratch与Temp |
| repo-guard | 6条危险git(`push -f`/`reset --hard`/`clean -f`/`branch -D`/`checkout .`/删`.git`) | 普通commit无需判据文案直接放行 |
| search-guard | 白名单化:只放dsh_find/read/read_image、特殊用途命令(git/hg/svn整类)、其余程序天然放行;搜索程序(grep系/rg/find/fd/ls/dir/du/tree/where/jq/yq/sg/semgrep/ctags/es等)与包装器(bash -c/cmd /c/env/xargs/npx/pnpm-exec)一律拦;读盘/遍历API与执行词在命令层与代码层同拦 | 特殊用途命令整类放行;壳类剥壳后递归判;唯一总开关SEARCH_GUARD_OFF=1 |
| text-guard | 写后文本卫生与.js语法检查(失败回滚) | 达标即放 |
| wait-agent-guard | `wait_agent`/阻塞`job_output`/`sleep>=60s`/裸`wait`/`tail -f` | 短等`sleep 1~15s`放行或非BMPT档 |
| output-guard | 写时超长输出(>10KB/命令>8KB/>7168字/>180行)落盘至`dsh-scratch/tool-outputs`并截断至<=6800字 | 文件读写/协议工具/`dsh_find`/`FULL_OUTPUT_OK`/`no_truncate:true`/`OUTPUT_GUARD_OFF=1` |

模式在`_shared/gate-modes.json`的`dsh-guards`段按闸名配置：不可逆、重复(5次)、长等待、前台长耗时黑名单、仓库守卫(6条危险git)、搜索闸(白名单硬拦)、等待闸(60s)与超长输出落盘截断(`output-guard`)现役生效。

探针:`guards.cases.mjs`、`irreversible-repeat.cases.mjs`、`output-guard.cases.mjs`、`approval-gate.cases.mjs`、`everything.cases.mjs`与`ctx-compact.cases.mjs`(末行均`CASES PASS`)；六件都挂进`CI 检查`的闸探针行。

## stream阶梯折旧(2026-12-03)

- 判据:`CI checks`,末行`CASES PASS total=6`
- 默认:`hotToolTurns 24`、`stepToolTurns 180`、`minWatermarkStep 120`、`watermarkChars 1800000`、`foldMinChars 1200`、`maxSessions 64`
- 规则:跨用户回合清旧思考链;工具结果只在攒够步长或过水位时整块折到热区之前,热区24条与短于1200字的结果不动
- 占位符:`[ctx-compact已折旧|工具:read|原长:N字|需要时请重读]`,不含时间戳;锚点用`tool_call_id`,宿主前裁不下标漂移
- 目的:少改前缀、少打穿KV缓存;实测27个闲置长会话99.65%命中、99个工作区会话99.219%命中,阈值取折叠次数与常驻字符的帕累托膝点
- 关:config `compact:false`或`CTX_COMPACT_DISABLED=1`

## 辅助件放在哪

2026-11-19起两件辅助件并入库内，2026-11-29统一扩展名为`.js`：`obs-writer.js`落在`lib/obs/`，`stream-hook.js`落在`lib/stream/`。`package.json`的files已去`_shared`(2026-11-26 D-3)。

## 踩过

- guards只挂一个tools/execute钩子, 链数组顺序即拦截顺序; 加闸要进buildChain, 别另挂钩子。
- delete-guard的命令工具集不含`run_code`(`delete-guard.js:23`),代码里fs删除由`irreversible-guard`兜;别以为删除闸能管住`run_code`。
- 内层工具调用同样过tools/execute(ops_bash实测被foreground拦),不经过的是代码里直接fs操作。
- everything的es调用有IPC not found自愈: 先自拉Everything再重试一次, 两次都失败才报。
- inbox重投按「会话+模式+正文」的sha256键去重; 键改了等于关掉去重。
- stream去重后必须原样next(), 不改造流。
- 写盘告警白名单含`E:/Dev/工作`、`E:/Dev/文档`(2026-11-26自决):只影响path-warn日志,不拦写盘。
