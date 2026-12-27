# lessons(append-only坑表)

> **规矩:只追加，不改旧行**(沿革靠新行写"修正:…"，不靠回改)；旧坑表已移出本仓(原 `04-坐标与坑.md` §八/§十保持只读)，
> 那两节保持只读；**2026-10-11起新踩的坑一律追加到这里**

| 日期 | 坑 | 一手读数/判据 | 修法 | 记入者 |
|---|---|---|---|---|
| 2026-10-11 | 插件"装了≠载了":`skill-router-dsh`缺`dsh.bundle.patch` ⇒ 宿主静默跳过，路由表从未进场(maid HINT指向空段＝悬空指针) | `obs-20261011.jsonl`的`plugin-index`里无`skill-router-dsh`；pane0的5,091字prompt里`【技能路由`偏移 = -1 | 补`exports`＋`dsh.bundle.patch`(与dev-sop同款)；判据＝plugin-index出现该件、prompt含路由段 | 本席 |
| 2026-10-11 | 重写SOP时"只改了一处、另一处没同步"(甲组15→16只落到运行时)⇒ 门禁短时变红 | `verify-sister-persona`报"文档15 ≠ 运行时16" | 真源/runtime/基线/真值**四处同批**改；判据＝门禁PASS | 本席 |
| 2026-11-30 | 修A抹B:改心情锁返回四元组时顺手删掉重算那行 | 活源mood_tier停在压峰值前的旧档,mood_until每十分钟原样续期,门禁全绿 | 补回重算行(`17c0c63`);规矩:diff里每条删除行都要说清去向 | 女仆长 |
| 2026-11-30 | 修A抹B:改工序闸逐句扫描时把先收清单豁免整段删没 | 工序闸自己提示的标准写法(先收清单到集合变量)返回block,合规命令被拦 | 恢复`RE_COLLECT`并只在未物化时记枚举(`97a91eb`) | 女仆长 |
| 2026-11-30 | 就地改快照自废脏检查:先改st再调save_fields | 判档与心情锁长期不落盘,下一拍又从库里读回旧值 | 落盘前禁改原快照,新值直传参数(`eaffe02`) | 女仆长 |
| 2026-11-30 | 正则脚本批改注释:替换串写$1$2而正则无捕获组 | 63行注释被吞成字面$1$2,语法与门禁都不报,只有人眼看得出 | 全部重写并逐行核对;规矩:禁脚本批改源码注释,逐处精确编辑 | 女仆 |
| 2026-12-12 | `llm/stream`与工具钩子会话键口径不一导致折旧/护栏状态串台 | 流去重与护栏读取的`sessionId`字段不同源，跨窗命中错会话 | 统一复用`_shared/core/session-id.mjs`的`resolveSessionId` | 本席 |
| 2026-12-12 | Windows原子写遇`EPERM`/`EBUSY`或父目录缺失直接落盘失败 | 裸`renameSync`在杀软/并发读时瞬时报错且不建父目录 | 统一复用`_shared/core/atomic-fs.mjs`，自动建父目录并短重试 | 本席 |
| 2026-12-12 | `textGuard`钩子早于`tools/execute`触发，注册序错位致拦截漏网 | `check-tool-hook-order.mjs`报钩子优先级漂移 | 严守`obs(0)<guards(1)<maid(5)`序，`textGuard`按序前置挂接 | 本席 |
| 2026-12-12 | `astr-pulse`的`_run_db`单线程池内重入必死锁，卸载后晚到任务重建池 | 池内嵌套`await _run_db`卡死；热卸载后定时器残留再拉起新线程 | 严禁池内重入`_run_db`，卸载置停池标记防重建 | 本席 |
| 2026-12-20 | 修正(2026-12-12 钩子序行): 文档旧写`maid(5)`与实测漂移 | `check-tool-hook-order.mjs` 实测 `obs(0)<guards(1)<maid(6)` | 现役文档统一改为 `obs(0)<guards(1)<maid(6)` 并以脚本实时读数为准 | 本席 |
| 2026-12-24 | F3写盘闸叠加误拦本地合法提交与只读查询，且单调锁缺分层导致正常改守卫也无合法审批口 | `74aa202`/`56fbc55`/`114066c`: `maid_git(commit)`、`gh api` 与 `cordis.patch.yml` 均曾被误拦 | 退役 F3 写盘拦截(保留 `classifyWrite` 专供待命锁/助理分层)；`tamper-guard` 拆死锁层(`~/.dsh/`+`.github/workflows/checks.yml`无审批)与核心层(每轮显式 `tamper` 票)；剥引号与远端URL、命令位锚定 `patch` | 本席 |
| 2026-12-24 | 宿主 `cwd` 位于 `~/.dsh/` 时，`run_code` 内相对路径/字面量继承 `.dsh` 前缀触发死锁误拦 | `ef2e254`/`6d25b72`: `fs.writeFileSync("01-DSH插件/...")` 与 `Path("check.mjs")` 被拼成 `.dsh/...` 硬拦 | 仅抽写调用首路径实参并标 `explicit:false`，禁普通日志字面量进 `rawSnippets`；显式 `~/.dsh`、绝对 `.dsh`、`.github/workflows/checks.yml` 仍死锁拦 | 本席 |
| 2026-12-25 | 只改懒加载 `SKILL.md` 拦不住实机循环：5,510 行会话里 `skill` 工具调用次数为 0，且待命锁缺急停回锁、助理漏拦 `.md`/`.txt` | `8b9887c`/`431b2b7`: `session-999bcc4b` 烧 78.5 万字思考、助理擅改 13 处、喊「全部都停了」仍续派 | 核心铁律压成 2 行进常驻 `dev-sop.rules.md` + `division.js` `renderSection()`；助理收紧为全禁写盘；`noteUserTurn` 命中短句急停词自动回锁 `standby=true` | 本席 |
| 2026-12-25 | 把全文词频配额发给写手诱发推理链数数死循环，长CoT自污染后失控做全文机械替换毁坏中文 | `8b9887c`: 写手边改边数单块思考 24,612 字，机械替换弄出坏句；`task-100` 续到 `task-107` | 算改彻底分离(词频仅审校/脚本改前改后各跑1次，禁发配额给写手)；逐处「打散/拆开/换写/去掉」每处只拟1案；每块退回≤1次、终读≤1轮 | 本席 |
| 2026-12-25 | 多态状态机冗余中间态引发跃迁死循环与历史回声（如三态里 `off→afterglow` 误切） | `fc49bed`/`e8a4771`/`1a82d6a`: 补丁越打越碎仍反复误触发 | 优先做架构减法（三态裁为两态）而非继续堆特例补丁；分类器补当前时间与对话间隔防旧历史误点亮 | 本席 |
| 2026-12-26 | `02-AB侧/` 顶层误建重复目录 `astr-core`/`astr-pulse`/`scripts`，导致 12 个提交与正本 `02-AB侧/运行插件/` 分叉并绕过 CI 冒烟 | `3307449`: 顶层与 `运行插件/` 同名 12 个 `.py` 全部不同步，`checks.yml` 只跑 `运行插件/` | 合并最新改动回 `02-AB侧/运行插件/` 并删顶层重复目录；改前先核真源目录路径，严禁同仓双份并存 | 本席 |
| 2026-12-24 | `checks.yml` 未加 `-c core.quotepath=false` 致中文路径被八进制引号包裹而假绿；Windows 日志轮转 `PermissionError` 缺冷却致每条同步 sleep 0.15s | `06b3caa`: `git ls-files` 输出 `"01-DSH\346..."` 逃逸 `^05-DSH会话导出/`；`pluginlog.py` 无冷却 | `git -c core.quotepath=false ls-files`；`pluginlog.py` 轮转失败加 60s 冷却；三份 `Atomics.wait`/`renameWithRetry` 收敛进 `_shared/core/atomic-fs.mjs` | 本席 |
