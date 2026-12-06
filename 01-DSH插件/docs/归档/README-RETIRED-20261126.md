> RETIRED（2026-11-26 B4）：旧根文档退役，仅作追溯；现行入口见根 README 指向的新四件。

# DSH-Plugins目录说明

> 本目录＝本机DSH的自研插件根。2026-10-19整合：插件14→12(dev-sop＋code-master合成lane-rules，lag-probe删除)；技能收成3个载体。
>
> **2026-11-19 整理**：`dsh-obs`／`dsh-guards`／`dsh-stream`／`dsh-everything`／`dsh-inbox` 五件已并入 `dsh-toolbox`（子路径 `./obs` `./guards` `./stream` `./everything` `./inbox`），独立目录移入 `E:\Dev\_attic\20261119-dsh-plugins\`，profile 里的悬空软链同步清掉。桌面档现载：`core-skills-dsh`／`maid-agent-team-dsh`／`sister-mode-dsh`／`bmpt-preset`／`dsh-toolbox`／`dsh-ops`。`_logs\` 128 MB 仍按「只增不删」保留，要归档另说。
>
> **2026-11-19 瘦身**：门禁默认项 15→6（maid:inject／sister:persona／sister:chain／dsh:namecheck／shared:exception-due／shared:registry-names）；pulse-sim／gaps／docscan／split-baseline 等器械归档 `E:\Dev\_attic\20261119-gates\`；规则段明令**禁自写测试**，备份与版本历史只走 git。

## 目录

| 目录 | 是什么 | 规矩 |
|---|---|---|
| `<插件名>-dsh/` | 8个插件本体(2026-10-28合并A组后) | 技能＝`<插件>/skills/<名>/SKILL.md`；插件数据**不落插件内** |
| `_shared/core/` | **共用真源**：`rules/`(6段纪律文本)、`persona/`、`adapters/` | 改纪律段只改这里；`check-rules.mjs`复核注入文本与文件逐段相等 |
| `_shared/fold-fallback.mjs` | 多插件共用折叠兜底helper | 被lane-rules/liang-mode/skill-router动态import |
| `_logs/` | 运行时数据(载入/审计/调用/台账) | 只增不删 |
| `_registry/` | 生成物：`注册表.json` / `注册表.md` | **不手改**；重生成`node E:\Dev\Tools\_scripts\dsh\registry-log.mjs` |

## 插件清单（2026-11-19 实量：8 个带 package.json 的包）

| 插件 | 版本 | 载入档 | 技能 | 工具 |
|---|---|---:|---|---:|
| **core-skills-dsh** | 1.1.0 | desktop | **10** | 0 |
| **maid-agent-team-dsh** | 1.1.0 | desktop | 5 | 16（`check-surface.mjs` 实测；注册表静态口径只记 4，偏窄） |
| **sister-mode-dsh** | 1.1.0 | desktop | 0 | 0（1 段注入） |
| **dsh-toolbox** | 1.1.0 | desktop | 0 | 1（`dsh_find` 等） |
| **bmpt-preset** | 1.1.0 | desktop | 0 | 0（装配器） |
| maid-flow-dsh | 1.1.0 | **无** | 0 | 1 |
| dsh-ops（外部件） | 0.5.5 | desktop | 0 | 2 |
| `_shared`（非插件） | — | — | — | 共用件，不单独装配 |

> **2026-11-19 并档**：`dsh-guards`／`dsh-inbox`／`dsh-obs`／`dsh-stream`／`dsh-everything` 五件已并入 **`dsh-toolbox`**；`liang-mode`／`rea` 已归档。六个自家插件版本统一到 1.1.0。

## 仓内自研 7 件 ／ 外部 1 件（2026-11-19 对账）

| 类别 | 包 | 说明 |
|---|---|---|
| **仓内自研(7)** | core-skills-dsh／maid-agent-team-dsh／sister-mode-dsh／dsh-toolbox／bmpt-preset／maid-flow-dsh／dsh-plugins-shared-tools | 源码在本仓，改这里 |
| **外部(1)** | `dsh-ops` | vendor 在本仓 `dsh-ops\`，随上游发版整体替换，不在此改逻辑 |

> 启用面缺口：`maid-flow-dsh` 未进任何 profile 的 bundles（要装配得重启）；其余自研件均在 desktop 生效。

## 2026-10-19清理与整合

- **合并**：`dev-sop-dsh` ＋ `code-master-dsh` → `lane-rules-dsh`(六段注入照旧，文本改读`_shared/core/rules/`；sha16逐段MATCH)。
- **合并**：maid的4件共用技能 ＋ TUI仓7件 → `core-skills-dsh`(11件，六档全载)。
- **档位适配**：`maid-agent-team-dsh`按宿主分两档——TUI＝完整女仆团(5工具＋链路段＋叫格死闸＋交付门禁，sections=2/tools=5)；DSH＝**女仆长单独档**(solo短纪律＋工序闸，sections=1/tools=0)。
  判据＝`DSH_PROFILE`/`WEZTERM_PANE`。
- **删除**：`lag-probe-dsh`(探针)；`format-rules`(仅测试件)；五件无消费者的校验/样本件。
- **净效果**：插件14→12；profile载入面default3/headless5/web7/lane-tui14/desktop6/rea4。

## 门禁与检查(2026-10-28定，改代码前先读这三条)

1. **提交走钩子**：六仓同一份`pre-commit`(① 禁物 ② 大件 >10MB ③ 新增源码须有「判据」头 ④ **未定义名**：`.js/.mjs/.cjs`走eslint `no-undef`、`.py`走flake8 `F821`)＋
  `commit-msg`(`type(scope): 摘要` ＋ 正文一行`判据：`)。
   豁免只有一条路：`GHP_ALLOW=1`且提交信息含`[gate-allow: 理由]`。
2. **判据只跑固定件**：`node _shared/core/fixed-checks.mjs`(`--list`看16条清单，默认跑6条，条数以`fixed-checks.json`为准)。
   **禁止现写任何测试或判据**；改文档/改注释类改动一条都不跑。
3. **单一真源**：同一事实只在一处维护，其余放指针；出现第2份实现即视为缺陷。

### 共用工具位

| 工具 | 位置 | 重装 |
| --- | --- | --- |
| eslint ＋ globals | `_shared/node_modules`(仓内devDependency，gitignore) | `cd _shared && npm i` |
| eslint配置 | **仓根** `eslint.config.mjs`(ESLint 9+ 以配置目录为basePath，放子目录会拒扫同级插件) | — |
| 固定件清单/执行器 | `_shared/core/fixed-checks.{json,mjs}` | — |
| 新鲜度/重启自检 | `_shared/core/check-plugin-freshness.mjs`/`post-restart-check.mjs` | — |
| flake8(机器级) | pip用户环境；规则在`~/.astrbot/data/plugins/.flake8` | `py -3 -m pip install flake8` |

> 体系文档(体系本身怎么运转、SOP六分册、清点口径、固定测试清单、收官梳理)在`maid-agent-team-dsh/docs/ghp/`。

## 版本控制(2026-10-19起回退用git，不再用zip回退锚)

| 仓库 | 位置 | 基线提交 |
|---|---|---|
| DSH插件 | `E:\Dev\DSH-Plugins` | `c997aef` init |
| TUI仓 | `E:\Dev\Projects\Lane-DSH-TUI` | `2866898` init |
| DSH档配置 | `~/.dsh/profiles` | `5715d9c` init |

- 改前`git commit`或开分支，改完再commit；回退`git restore <件>`/`git checkout <提交> -- <件>`。
- 入库面：插件源码/技能/`_shared/core`/`_registry`；**不入库**：`_logs/`(运行时数据)、`node_modules/`、`*.zip`。
- 旧`_logs/maid-agent-team-dsh/回退锚/`已于2026-10-19清理；历史只存在git里。

## 文档索引(2026-11-02,05-147)

- 生成：`node _shared/core/gen-doc-index.mjs --write --root E:/Dev/DSH-Plugins`，写 `00-现状-文档索引.md`(2026-11-20 maid 的 docs/ghp 47件归档后未重生成，索引里那47行已过期)
- 校验：`node _shared/core/gen-doc-index.mjs --check --root E:/Dev/DSH-Plugins`；盘上多一件而索引没刷新即 rc=1
- 命令一律带 `--root`：不带时根取 cwd，在非仓根跑必报缺索引文件
