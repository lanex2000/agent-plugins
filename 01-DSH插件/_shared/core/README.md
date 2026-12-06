# core —— 共用一套，各侧适配

> 2026-10-19立并落地。技能与纪律段已收口；预设待收敛。

## 已落地

| 层 | 真源 | 消费者 | 状态 |
|---|---|---|---|
| **技能** | `core-skills-dsh/skills`(11件) | 6个profile | ✅ 迁移完成 |
| **纪律段** | `_shared/core/rules/*.md`(6段) | `core-skills-dsh`(2026-10-28 lane-rules-dsh并入；段名/order/文本未改) | ✅ 注入文本sha16逐段MATCH |
| **人设** | `sister-mode-dsh/docs/sisters-persona.md` | sister-mode(三档)、AB侧场-A/B | 沿用单源模型，未动 |
| **预设** | 待定 | lane-tui用`liangshen`；desktop用内置`ptc` | ⏳ 未收敛 |

## 工具位(2026-10-28加)

| 工具 | 位置 | 谁用 | 重装 |
| --- | --- | --- | --- |
| eslint ＋ globals | `_shared/node_modules`(仓内devDependency，已在 .gitignore) | `(已移除)`的`dsh:namecheck`、六仓pre-commit第4步 | `cd _shared && npm i` |
| 配置 | **仓根** `eslint.config.mjs` | 同上 | 改规则只改这一件 |
| flake8(机器级) | pip用户环境 | `ab:namecheck`、AB侧pre-commit第4步 | `py -3 -m pip install flake8` |
| 配置 | `C:/Users/LANE/.astrbot/data/plugins/.flake8` | 同上 | 例外写这里(memory_* 的bind注入名) |

> **为什么配置在仓根**：ESLint 9+ 以配置文件所在目录为basePath，放`_shared/core`会让`../sister-mode-dsh`落在basePath外被拒不扫(实测rc=2)。

## 跨包依赖口径(2026-10-28定)

**本机插件一律「整仓加载」(profile里`link:`直连源码目录)，不发npm包。**

⇒ 插件代码import仓外路径(`_shared/core/*.mjs`、`core-skills-dsh/lib/*`)**是正常且允许的**，
不必把这些件塞进各插件自己的`package.json files`(npm的`files`本来也装不进包外文件)。

现盘5处仓外import(2026-10-28实测)：

| 从 | 到 | 用途 |
| --- | --- | --- |
| `dsh-obs/lib/components/compaction-tune.js:37` | `_shared/core/*` | 观测适配 |
| `dsh-obs/lib/components/obs-log.js:30` | `_shared/core/*` | 日志写入 |
| `dsh-stream/lib/components/dedupe.js:38` | `_shared/core/*` | 去重 |
| `dsh-stream/lib/components/text-clean.js:40` | `_shared/core/*` | 文本归一 |
| `maid-agent-team-dsh/lib/modules/budget.js:23` | `_shared/core/obs-writer.mjs` | 记账jsonl写入 |

**反例提醒**：哪天真要发npm包，这5处会**装上去就import失败**(同maid的`files`漏9件那类假绿)。
届时的做法只有两条：①把共用件下沉成独立包并声明依赖；②把这5处内联回各插件。
**不许**只往`files`里加路径——包外文件加不进去。

## 规矩

- 改共用技能：只改`core-skills-dsh/skills`。
- 改纪律段：只改`rules/*.md`；`core-skills-dsh`启动时读文件(段名表在`inject-sections.mjs`)。
- 自检：`node E:\Dev\DSH-Plugins\_shared\core\check-rules.mjs`(六段live vs file的sha16对照)。
- 回退＝git：`E:\Dev\DSH-Plugins`已是仓库(基线`c997aef`)；改前commit/开分支，回退`git restore`。旧回退锚夹已清理，历史只在git。

## 2026-10-29加件(task-31整理，只加不删)

| 新件 | 干什么 | 谁用 |
|---|---|---|
| `inject-sections.mjs` | 6段纪律的**段名/文件/order偏移**单一真源(原来core-skills与check-rules各写一份) | `core-skills-dsh/lib/index.js`、`check-rules.mjs` |
| `dsh-paths.mjs` | `DSH_HOME`推导单一真源(原来sister-mode的index.js与naming.js各写一份) | `sister-mode-dsh/lib/{index,naming}.js` |

同批收口：`sister-mode-dsh`的`logLine`时间戳改用本目录`obs-writer.mjs`的`bjTimestamp`(格式逐字相同)；
`check-rules.mjs`加退出码(原恒rc=0，接门禁也永远绿)与`UNLISTED`检查(rules/ 下多出未接线的 .md会报)。