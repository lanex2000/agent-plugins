# CHANGELOG(AB五件)

> 只收feat/fix/perf/refactor/chore

## [未发布]（2026-12-16 全量优化落地与 14 场景闭环：Neon / Carbon / Hydrogen）

- 2026-12-16 `fix(core,pulse,memory,tools,tts,scripts)`: AB 侧全量优化方案落地与增量收口——`astr-core` 修 `_HOST_DATETIME_TAIL_RE` 剥离 `<system_reminder>` 并扩 `ab_turn_injects` 至 128 条 + 1s 异步防抖落盘，`core_hygiene` `_KEEP_LIVE=4`/单一图片占位/`_sweep_db` 增量跳过未变会话，`core_archive` 复用 WAL 连接与多图下载限流(2/10s)，`core_guard.polish_response` 围栏外轻量归一 `()` 与句末 `。`，`core_intimate` 补齐三层词表、口语运维硬切正则与日常 3 轮软切 `afterglow`；`astr-pulse` 修复 `fatigue` 4 段互斥恢复、校准 9 处旧 100 分制阈值(`trust` 9.0/22.0、`joy` 22/24/26、`TOUCH_SAT_START=35`)、复活 `gratitude`、`away_until` 置于 `_quota_floor` 之前、潜水 `nr>=2` 停发与温和封顶、修 `_context_ok` OneBot 离线探活闸，并解除 `1-2 句` 硬锁、破 3h 风格锁、落地强化版主动接茬与共情/哄人/结构复读纠偏；`astr-memory` 改用户侧抽取门控、150s 短句借词停用表与双字词计 1 分、`/mem del` 墓碑及 `usage.jsonl` 坏行去重告警；`astr-tools` 静态收敛暴露工具至 7 件(保留底层函数兼容自检)、私聊单条撤回直达与 `NUM_DEFAULT=8`/缓存前置；`astr-tts` 接入 `abnet` 连接池、18s 超时熔断、220 字/代码门控与带短数字中文动作剥离；`scripts/shared-sync.py` 扩展至五端、`ab-snapshot-db.py` 增备永久聊天归档库

## [未发布]（2026-12-12 全量重构、工具层三大优化与复核：Neon小姐）

- 2026-12-12 `feat(abnet,tools,scripts)`: AB 工具层三大优化与二次审查修补（Neon小姐）——新增四件共享异步外部通道层`abnet.py`（进程级`aiohttp.ClientSession`连接池、并发限流、短窗熔断半开单探测占位`probing`、大小写无关`Retry-After`、2MB有界流读、写不重试红线、Token mtime缓存与跨loop安全关闭）；`astr-tools`新增`tools_cache.py`投影缓存与4个强类型OneBot轻工具（`qq_get_msg`/`qq_get_history`/`qq_list_groups`/`qq_react`），`get_msg`/`qq_get_msg`命中0 RPC且未命中复用`_read_guard`响应消除双RPC，`tools_search`无`aiohttp`环境优雅回落`urllib`；新增`scripts/ab-cli.py`统一运维CLI与CI常驻离线`selftest`
- 2026-12-12 `refactor(abshared,core)`: `abshared.py`方案2深度瘦身——下沉`sha12`/`purge_injected_turns`(至`memory_select`)、`push_system`(至`core_inject`)、`napcat_delete`(至`pulse_send`)、`napcat_login_ok`(至`pulse_breaker`)、`is_intimate`(至`astr-pulse/main`),槽位化`reply_guard`至新建`astr-core/core_reply_guard.py`(公共格收口为19键);`astr-core`合并`core_group.py`入`core_const.py`,合并多遍洗历史为单遍分派,`core_intimate`五字典合单dict `_sessions`,`core_toolguard`改有界递归,`terminate()`统一调用`close()`回收资源
- 2026-12-12 `refactor(memory)`: 收口单一写事务`commit_facts`根治双库撕裂,抽`_JsonSidecar`,补`usage.jsonl`截断与`/mem compact`同步压缩`assertions.jsonl`;`_LAST_KEYS`改用`MemoCache(64)`真LRU
- 2026-12-12 `refactor(pulse)`: 拆出`pulse_remind.py`(提醒解析与`RemindMixin`)与`pulse_send.py`(外发门禁与`SendMixin`)形成5-Mixin装配;新增惰性单线程异步DB执行器`_run_db`,启动一次建齐6表与迁移,`terminate()`优雅关闭DB池;`pulse_watch`新增`refresh_and_hint`消灭单轮双读
- 2026-12-12 `refactor(tools,tts,scripts,ci)`: `napcat_api._call`收口复用`abshared._napcat_post`,`tools_napcat(delete_msg)`复用`_refresh_one`,`tools_files`复用`_under`,`tools_recall`统一`safe_int`;`astr-tts`新增`_parse_retry_after`支持HTTP-date;`scripts`去硬编码路径并支持嵌套归档自测;删除`02-AB侧/.github/`收口至仓库根目录`.github/workflows/checks.yml`
- 2026-12-09 `chore`: 门禁件退役——删`_gates/run-gates.py`、`_gates/textlint.mjs`、`scripts/check-*.py`、`scripts/run-all-gates.py`与各包`spec/`;文档同步改口径
- 2026-12-09 `chore`: 接入CI——`checks.yml`手动触发,跑全仓`.py`语法+`shared-sync --check`+`prune-logs --selftest`
- 2026-12-07 `fix(memory)`: 极性覆写限定同组+英文整词+高重叠阈值防跨组误杀;调整为先原子落盘`memory.md`再写`assertions.jsonl`;低DF 2字实体词2分召回;短追问`_LAST_KEYS`加600s TTL与长句刷新;`facts`遍历移至过滤后截断;收窄`_MECH_RE`分数误杀
- 2026-12-07 `fix(core)`: `_protect`优先保护含中文URL并豁免前后空格;连续三全角句号先转`…`与奇数未闭合代码块保护;清亲密规则/场景注入文本全角句号;图片归档改为后台异步任务不阻塞主链;清理硬编码盘符路径并补全预算统计
- 2026-12-07 `fix(pulse)`: `BEAT_TIMEOUT_S`放宽至70s并在`_send`显式处理`asyncio.CancelledError`防止配额泄漏与重发;提醒解析前缀回看扩至12字并补相对时间;`/pulse unknown`默认过滤已结案记录;`provider.text_chat`加超时;到点提醒提前至开机自报前;补`peaks-*.jsonl` 30天清理、异步归档与SQLite URI转义
- 2026-12-07 `fix(tools,tts,scripts)`: 统一`now_bj()`/`BJ_TZ`时区、`archive_direct`异步化、SQLite URI转义、撤回schema缓存与`str`比对、2MB有界读取;`astr-tts`复用`ClientSession`并尊重429 `Retry-After`;修复`prune-logs.py`默认路径字面量`<USERPROFILE>`
- 2026-10-27 `refactor`: 四件统一结构(core 97/memory 94/tools 147/pulse 484 行main.py),依赖图无环,夹具逐字一致
- 2026-10-27 `fix`: pulse deep链补deep_ok、频率闸单边收敛、欠账按命中清理、peaks改越阈事件(1440→3 行/日)
- 2026-10-27 `chore`: 清除 12 份手抄副本;pluginlog统一日志四件落地
- 2026-10-27 `refactor`: pulse拆五模块 + 引擎表化(双轨,diff空 51840 拍);core拆七模块(main 97 行);tools拆四模块;memory拆四模块
- 2026-10-27 `refactor`: 日志统一(pluginlog四件同份,落data/logs/plugins/ 留 14 天);logger调用归零
- 2026-10-27 `fix(pulse)`: deep链补deep_ok;频率闸抽 _taste_action两处共用;欠账按命中清理;peaks改越阈事件(1440→3 行/日);18 维改分档词
- 2026-10-27 `fix(tools)`: S8 去「您」与转发体递归;闸开关走metadata+env;onebot换白名单(默认拒);STATE_NUM收紧
- 2026-10-27 `refactor(core)`: 条件段拆独立块priority=-10 挪末段;尺度/报时口径与pulse对齐
- 2026-10-27 `refactor(pulse)`: 尺度按档位(DEEP_ALLOWED);措辞改「这一档到这儿」
- 2026-10-27 `chore`: 清剿死件(core/memory 4 处);加abshared.py共用纯函数;清 12 份手抄副本
