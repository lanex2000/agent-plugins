# maid-agent-team-dsh

## 一句话

女仆团执行侧的DSH插件:桌面端单会话的分工模式与判据闸、任务板与裁决工具、两段常驻注入、装配闸与工序闸。

## 装法

按`package.json`的`dsh.bundle.patch`，在profile的`cordis.yml`里挂一条bundle entry。
路径口径与数据根见`lib/core/paths.js`。

## 稳定id

本包在profile里的bundle entry id固定为`maid-agent-team`:它上线早于包名统一改名，改它会让既有profile里的条目失配，
故与包名`maid-agent-team-dsh`刻意区分，不再跟随改名。

## 开关

| 开关 | 作用 | 默认 |
|---|---|---|
| `config.writeGate` | 工序闸对写盘动作:只报或拦住 | 只报，见`cordis.patch.yml` |
| `config.ledgerDir` | 改件台账改道 | 数据根 |
| `config.budget` | token水位观测 | 只测不调 |
| `MAID_TEAM_LOG_DIR` | 数据根 | `E:/Dev/DSH-Plugins/_logs/maid-agent-team-dsh` |
| `MAID_TEAM_TOOLS_DIR` | 工具目录口径 | 见`lib/core/paths.js` |
| `MAID_TEAM_GATE_DIR` | 门禁作用域目录 | 数据根 |
| `MAID_GATE_SCOPES=0` | 关写作用域重叠判据 | 开 |
| `MAID_GATE_MAX6=0` | 关人数闸 | 开 |
| `MAID_GATE_REUSE=0` | 关复用优先一次性拉人票闸 | 开 |
| `MAID_NEW_SLOT=1` | 应急放行`spawn_teammate`(不领票) | 关 |
| `MAID_GATE_REVIEW=0` | 临时跳过裁决门禁 | 开 |

## 判据

四条命令，全绿即收口:

```bash
npm run check
node scripts/maid-check.mjs
node scripts/check-section-owners.mjs
node scripts/check-tool-hook-order.mjs
```

外仓体检:`node E:/Dev/DSH-Plugins/CI 检查 E:/Dev/DSH-Plugins`。

`npm run check`打印面读数(lib文件数、工具名、注入段名)，并静态校验exports简式与目标存在、头块五键、
README五节与数量口径、patch三注与entry id前缀、scripts/files目标存在。

## 踩过

- 静态import曾把兄弟`_shared`拉进模块图，缺件时entry在apply前就不激活，连ERROR都打不出 ⇒ 现入口先跑readiness，缺件整包不挂并落一条ERROR。
- 2026-11-27发现hook顺序注释写成「排在dsh-toolbox之前」，而profile的bundles清单里dsh-toolbox在前 ⇒ 现由`check-tool-hook-order`按bundles、各包patch、profile patch现算，注释相反即红。
- 调用日志曾整段落args，写盘正文与密钥会进`calls-<日期>.log` ⇒ 现只记argKeys、长度与脱敏类别。
- logger与audit曾在apply时定死日片，进程跨零点仍写前一天 ⇒ 现每次写入重算本机日。
- 文本判据曾只解析stdout、不看退出码，工具崩了也可能绿 ⇒ 现非零退出或无可解析JSON即红。

## 结构

| 目录 | 说明 |
|---|---|
| `lib/` | 入口、会话装配、工具面、技能注册、注入文本、路径与日志、装配闸 |
| `lib/modules/` | 组件、procedure子件、辅助、宿主与分工、协作、审计与预算 |
| `skills/` | 随插件注册的技能件 |
| `scripts/` | 体检与断言脚本 |
| `docs/` | 人设真源`sisters-persona.md`(生成链输入；改它后跑`scripts/gen-persona.mjs --write`) |
| `docs/ghp/` | **已归档**:2026-11-20整目录移入`E:/Dev/_attic/20261120-ghp/`，仓内现无此路径 |
| `docs/归档/` | 只读归档:已下线的场景句库等历史件；不参与运行时，不随版本更新 |

件数以目录现量为准，本表只给口径。

归档口径:过期的过程稿与已被拆分取代的单件真源进`docs/归档/`，内容不删；`docs/ghp/`全族已于2026-11-20归档到`E:/Dev/_attic/20261120-ghp/`，现行真源不在文档树里。

## 工具面

分工`maid_mode`、`maid_split`；交付`maid_review`、`maid_change_scope`、`maid_git`；
助理`maid_board`；改动流`maid_flow`；技能`skill`、`skill_load`；
问询`maid_ask`(不阻塞选项题面板:open/answer/status/close，答案逐条落盘，超时不丢已答项);参数`questions`与`answers`传JSON字符串,不用嵌套对象。

`maid_flow open`的`inquiry`(问询件路径)为可选参数(2026-12-01 Gemini 4 Neon轻重分流收口：直通车免开`maid_flow`，重量改动或需要问询留痕时可传入`inquiry`)。

工具总数与名单以`npm run check`输出为准。

## 注入面

本包注册**两段常驻但按mode二选一**(2026-11-26 D-1；段名与order以`npm run check`输出为准)；另一段人设由`lib/persona/index.js`注册(`sister-persona` order 0，BMPT档再加`bmpt-rules` order 3):

- `maid-agent-team:solo`(order 1，正文＝`lib/core/text-blocks.js`的`SOLO_HEAD`):**仅mode=solo**注入；单格纪律(默认自己动手、轻重分流直通车、唯一例外大人点名开团、禁写脚本)、叫人三条判据与桌面档要点。
- `maid-division`(order 2，由`lib/modules/division.js`生成):**仅mode=duo/team**注入；现行模式、H0、三条判据、链路、写作用域硬约束。两段互斥，不再同时出现。

分工模式落盘在`<DATA_ROOT>/state/division.json`，默认`solo`(单格：默认自己动手，开团须大人点名)；切换用`maid_mode`(切duo/team须带`confirm=true`)，切换后动态刷新生效。

## 装配闸

`lib/core/tool-strip.js`在`system-prompt/assemble`边界做纯变换:保留原生`ask_user_question`(已撤回剥离)、禁子代理(剥`subagent`/`workflow`/`ralph`)、摘搜索工具(`glob`/`grep`等，留`dsh_find`)、
复用优先与人数闸(无一次性拉人票时默认摘`spawn_teammate`,仅经`maid_mode(confirm=true,slots=N)`领票或置`MAID_NEW_SLOT=1`放行,现役达上限仍硬摘)。未命中即原样返回,不恒拷贝。

## 工具调用钩子

`lib/core/call-gate.js`挂`tools/execute`:工序闸、写盘识别(`write-scan`)、改件留痕(`ledger-*.jsonl`)、行尾复核、调用日志。
调用日志只记工具名、耗时、argKeys、长度与脱敏类别，不记args正文、目标正文或错误原文。
闸子自身出错只留痕不拦活，唯一向外抛的是「工序闸·拦」(死守P1/P2硬拦)。
2026-12-02(Gemini 4 Neon)vNext第2剪：彻底退役P6旧锚台账、P12与改前git分支，`file-tool`(`write`/`edit`等专用文件工具)继续静默放行，死守P1/P2硬拦、`write-scan`写盘识别、A1改件sha16台账与日志脱敏。

## 前置依赖(2026-11-26 D-1；2026-11-27 C组加固)

本包依赖**兄弟目录**`_shared`。必需件不是手写清单，由入口`lib/core/readiness.js`现算：
lib件里所有落到`_shared`的相对import(静态import、export-from、动态import)，加上`RULE_SECTIONS`逐段规则Markdown。
缺任一件或规则件为空时，entry在**建日志、注册工具、注入段之前**抛错(列缺件与期望路径)让宿主把本条标成未激活——技能/纪律/路由/工具都不注册，不静默降级。
不内联这些件：内联等于包里再造一份共享真源，与活源必分叉。

## 数据根

默认`E:/Dev/DSH-Plugins/_logs/maid-agent-team-dsh`，可用`MAID_TEAM_LOG_DIR`覆盖。
按日多件:`logs/audit-<日期>.jsonl`(审计)、`logs/calls-<日期>.log`(调用)、`logs/load-<日期>.log`(载入)、
`ledger-<日期>.jsonl`(改件留痕)。轮转走`scripts/prune-logs.ps1`:只归档不删除。

## 参数

| 项 | 现值 | 位置 |
|---|---|---|
| 句长上限 | 96字 | `CI 检查` |
| 看板停滞阈值 | 24分钟 | `deskassist.js`的`STALE_MINUTES` |
| 全体人数上限 | 6 | `division.js`的`MAX_MEMBERS` |

## 自检

改件后最低自检:`npm run check`、`node scripts/maid-check.mjs`与`node scripts/verify-sister-persona.mjs`。

## 链路指针

链路条文真源在本包:`lib/core/text-blocks.js`导出`CHAIN_POINTER_LINE`；注入段只留指针，不复述条文。
