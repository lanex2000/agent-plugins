# maid-agent-team-dsh

## 一句话

女仆团执行侧的 DSH 插件:桌面端单会话的分工模式与两级授权硬闸、任务板与裁决工具、跨会话互通、两段常驻注入、装配闸与工序闸

## 装法

按 `package.json` 的 `dsh.bundle.patch`,在 profile 的 `cordis.yml` 里挂一条 bundle entry
路径口径与数据根见 `lib/core/paths.js`

## 稳定id

本包在 profile 里的 bundle entry id 固定为 `maid-agent-team`:它上线早于包名统一改名,改它会让既有 profile 里的条目失配,故与包名 `maid-agent-team-dsh` 刻意区分,不再跟随改名

## 开关

| 开关 | 作用 | 默认 |
| --- | --- | --- |
| `config.writeGate` | F3 写盘闸已按方案 B 退役(`classifyWrite` 仅服务待命只读锁与助理轻分层) | 关闭(`off`),见 `cordis.patch.yml` |
| `config.ledgerDir` | 改件台账改道 | 数据根 |
| `config.budget` | token 水位观测 | 只测不调 |
| `config.antiEarlyExit` | 防早退钩子(`agent/turn-stopping`) | `false`,见 `cordis.patch.yml` |
| `config.maxSteer` | 防早退单 turn 最大退回次数 | `2`(`lib/core/anti-early-exit.js` 的 `MAX_STEER`) |
| `config.kernel.nativeSkillTool` | 由原生 `dsh-tool-skill` 接管 `skill` 工具 | `true`,见 `cordis.patch.yml` |
| `config.kernel.router.enabled` | 是否注入 `skill-router:map` 路由表 | `false`,见 `cordis.patch.yml` |
| `MAID_TEAM_LOG_DIR` | 数据根 | 插件父目录`/_logs/maid-agent-team-dsh`(Windows 常见为 `E:/Dev/DSH-Plugins/_logs/maid-agent-team-dsh`) |
| `MAID_TEAM_TOOLS_DIR` | 工具目录口径 | 见 `lib/core/paths.js` |
| `MAID_TEAM_GATE_DIR` | 门禁作用域目录 | 数据根 |
| `MAID_GATE_NOSUBAGENT=0` | 关桌面档禁子代理闸 | 开 |
| `MAID_GATE_NOSEARCH=0` | 关桌面档摘搜索工具闸 | 开 |
| `MAID_GATE_SCOPES=0` | 关写作用域重叠判据 | 开 |
| `MAID_GATE_MAX6=0` | 关人数闸 | 开 |
| `MAID_GATE_REUSE=0` | 关复用优先一次性拉人票闸 | 开 |
| `MAID_NEW_SLOT=1` | 应急放行 `spawn_teammate`(不领票) | 关 |
| `MAID_GATE_REVIEW=0` | 临时跳过裁决门禁 | 开 |

## 判据

本地零检查(禁一切语法/Lint/类型/干跑/单测),改完直接推仓走 CI;仅人设生成 `node scripts/gen-persona.mjs --write` 保留

全量门禁由仓根 `.github/workflows/checks.yml`(`workflow_dispatch` 仅获大人批准后手动触发,禁自动触发或轮询 CI,`scope=dsh` 或 `all`)统一执行,覆盖 `guard-regression`、`node --check`、`dsh-toolbox` 检查与 11 套用例及本包以下校验与自检套件(不含依赖本机 `~/.dsh` 的 `check-tool-hook-order.mjs`):

- 结构与契约:`check-surface.mjs`(`npm run check`)、`check-section-owners.mjs`、`check-chain-pointer.mjs`、`verify-sister-persona.mjs`(本地另留 `gen-persona.mjs --check` 与依赖 `~/.dsh` 的 `check-tool-hook-order.mjs`)
- 业务自检:`ask-selftest.mjs`、`merged-tools-selftest.mjs`、`mode-gate-selftest.mjs`、`review-selftest.mjs`

`check-surface.mjs` 打印实时面读数(lib 文件数、工具数、注入段数),并静态校验 exports 简式与目标存在、头块五键、README 节口径、patch 三注与 entry id 前缀、scripts/files 目标存在

## 踩过

- 静态 import 曾把兄弟 `_shared` 拉进模块图,缺件时 entry 在 apply 前就不激活,连 ERROR 都打不出 ⇒ 现入口先跑 `readiness.js`,缺件整包不挂并落一条 ERROR
- 2026-11-27 发现 hook 顺序注释写成「排在 dsh-toolbox 之前」,而 profile 的 bundles 清单里 `dsh-toolbox` 在前 ⇒ 现由 `check-tool-hook-order.mjs` 按 bundles、各包 patch、profile patch 现算,注释相反即红
- 调用日志曾整段落 args,写盘正文与密钥会进 `calls-<日期>.log` ⇒ 现只记 argKeys、长度与脱敏类别
- logger 与 audit 曾在 apply 时定死日片,进程跨零点仍写前一天 ⇒ 现每次写入重算本机日
- 文本判据曾只解析 stdout、不看退出码,工具崩了也可能绿 ⇒ 现非零退出或无可解析 JSON 即红
- `llm/stream` 曾漏取 `options?.agent?.session?.id` 导致轮次指纹与 `tools/execute` 落不同会话键 ⇒ 现统一走 `_shared/core/session-id.mjs`

## 结构

| 目录 | 说明 |
| --- | --- |
| `lib/core/` | 内核载体(`anti-early-exit`/`kernel`/`toolface`/`call-gate`/`tool-strip`/`define-tool`/`paths`/`log`/`readiness`/`session-wire`/`text-blocks`/`tool-spec`);原 `session-id.js` 已上浮至 `_shared/core/session-id.mjs` |
| `lib/modules/` | 分工与两级授权(`division`)、跨会话互通(`session-bridge`)、任务板(`deskassist`)、问询(`ask`)、裁决(`review`)、审计/锚点/预算/git/宿主/写盘扫描 |
| `lib/persona/` | 人设注入(`index`/`naming`)与生成件(`persona.js`/`bmpt-rules.js`) |
| `lib/flow/` | 改动流五动作(`index`/`store`/`lock`/`migration`/`commitmsg`),原子写盘复用 `_shared/core/atomic-fs.mjs` |
| `lib/procedure/` | 工序规则与命令位判定(`procedure`/`procedure-rules`/`procedure-probe`) |
| `skills/` | 随插件注册的技能件 |
| `scripts/` | 体检、人设生成校验与业务自检脚本 |
| `docs/` | 人设真源 `docs/persona/sisters-persona.md`(改后跑 `scripts/gen-persona.mjs --write`)与设定档(`设定-女仆团成员.md`/`设定-女仆工装.md`) |

件数以目录现量为准,本表只给口径

## 工具面

总数与名单以 CI(`npm run check`) 输出为准:

- 分工与团队:`maid_mode`、`maid_team`(`board` 看板汇总 / `split` 分工四判据闸)
- 交付与裁决:`maid_review`(`verdict` 裁决 / `scope` 改动卡)、`maid_git`
- 改动流:`maid_flow`(`open`/`review`/`resubmit`/`status`/`card`;`open` 的 `inquiry` 为可选参数,直通车免开,重量改动可传)
- 技能:`skill`(无 `name` 列清单,有 `name` 默认加载正文并支持 `maxLines` 截断,`load=false` 仅返路径与摘要;`config.kernel.nativeSkillTool=true` 时不注册自建 `skill`,改由原生 `dsh-tool-skill` 接管)
- 问询:`maid_ask`(纯文本落盘问答台账,无 Web GUI 弹窗:`open`/`answer`/`skip`/`status`/`close`,答案逐条落盘,超时不丢已答项;参数 `questions`/`answers`/`items` 支持原生数组/对象或 JSON 字符串)
- 会话互通:`maid_session`(`list`/`send`/`read`,走本机 `dsh-inbox` MCP `127.0.0.1:8799`,单次响应上限 256KB;`send` 支持 `waitMs` 0~8000ms 短等回执)

## 注入面

本包注册**两段常驻但按 mode 二选一**(段名与 order 以 CI(`npm run check`) 输出为准);人设由 `lib/persona/index.js` 注册(`sister-persona` order `0.25`,BMPT 档再加静态 `bmpt-rules` order `-0.5`,排在动态段之前保 KV 前缀缓存):

- `maid-agent-team:solo`(order 1,正文=`lib/core/text-blocks.js` 的 `SOLO_HEAD`):**仅 mode=solo** 注入;单格纪律(默认自己动手、轻重分流直通车、唯一例外大人点名开团、禁写脚本)、叫人三条判据与桌面档要点
- `maid-division`(order 2,由 `lib/modules/division.js` 生成):**仅 mode=duo/team** 注入;现行模式、H0、三条判据、链路、写作用域硬约束与待命只读锁状态;两段互斥

分工模式落盘在 `<DATA_ROOT>/state/division.json`,默认 `solo`;切换 `duo`/`team` 须带 `confirm=true` 且默认进待命只读锁 `standby=true`,受两级轮次授权硬闸(level 1 进团待命 / level 2 开工写盘,先排否定词)与同回合防越权锁保护

## 装配闸

`lib/core/tool-strip.js` 在 `system-prompt/assemble` 边界做纯变换:保留原生 `ask_user_question`、禁子代理(剥 `subagent`/`workflow`/`ralph`)、摘搜索工具(`glob`/`grep` 等,先确认 `tools.definitions()` 存在 `dsh_find` 后再幂等复调 `restrictSearchTools`,防无搜索工具死锁)、复用优先与人数闸(无一次性拉人票时默认摘 `spawn_teammate`,仅经 `maid_mode(confirm=true,slots=N)` 领票或置 `MAID_NEW_SLOT=1` 放行,现役达上限仍硬摘)

## 工具调用钩子

`lib/core/call-gate.js` 挂 `tools/execute`:工序闸(P1/P2 硬拦)、待命双端只读锁(`standby=true` 同时硬拦子格所有读写/改盘工具与主格派活/写盘/git 提交,含 `suspect` 分类)、助理轻分层(`isAssistantAgent` 禁写源码与终审)、`spawn_teammate` 一次性拉人票扣减与被拦同回合锁、写盘分类(`write-scan`,仅服务待命只读锁与助理轻分层,F3 写盘闸已按方案 B 退役)、A1 改件 sha16 台账(`ledger-*.jsonl`)、脱敏调用日志

## 前置依赖

本包依赖**兄弟目录** `_shared`,必需件由入口 `lib/core/readiness.js` 从 lib 的真实 `_shared` 相对 import 闭包与 `RULE_SECTIONS` 逐段规则 Markdown 现算;缺任一件或规则件为空时,entry 在建日志/注册工具/注入段之前直接抛错,不静默降级

## 数据根

默认插件父目录`/_logs/maid-agent-team-dsh`(Windows 常见为 `E:/Dev/DSH-Plugins/_logs/maid-agent-team-dsh`),可用 `MAID_TEAM_LOG_DIR` 覆盖
按日多件:`logs/audit-<日期>.jsonl`(审计)、`logs/calls-<日期>.log`(调用)、`logs/load-<日期>.log`(载入)、`ledger-<日期>.jsonl`(改件留痕);轮转走 `scripts/prune-logs.ps1`(只归档不删除)

## 参数

| 项 | 现值 | 位置 |
| --- | --- | --- |
| 看板停滞阈值 | 24 分钟 | `deskassist.js` 的 `STALE_MINUTES` |
| 全体人数上限 | 6 | `division.js` 的 `MAX_MEMBERS` |
| 防早退退回上限 | 2 次/turn | `anti-early-exit.js` 的 `MAX_STEER` |

## 自检

改件后本地不做任何检查(改人设真源补跑 `node scripts/gen-persona.mjs --write`),推送后标「待 CI」,仅获大人批准后才在 GitHub Actions 手动触发 `checks.yml`(`scope=dsh` 或 `all`,严禁自动触发或轮询 CI),由 CI 统一运行 `dsh-toolbox` 与本包全量契约和自检套件(名单见上文「判据」)

## 链路指针

链路条文真源在本包:`lib/core/text-blocks.js` 导出 `CHAIN_POINTER_LINE`;注入段只留指针,不复述条文
