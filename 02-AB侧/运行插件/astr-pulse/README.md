# astr-pulse

> 版本2.1.2(以metadata.yaml为准);16维驱动、五档心情、单源LLM直生主动消息、单线程异步DB执行器

## 做什么

AB侧情绪与主动件:16维驱动演化、15秒一拍、五档心情(暖/温/平/冷/闷)、单源LLM直生主动消息(原`pools/`与模板骨形已删)、`proactive_batch`接茬回忆与到点提醒。

- 装法:把本件目录整体放进宿主`data/plugins/`,点桌面AB图标重启,日志出现`[AstrPulse]`载入行且0 ERROR即生效。副本内不装、不跑,只作改动区。
- 开关:整件关＝把目录移出plugins后重启。配置面为空件(`_conf_schema.json`为`{}`)。聊天命令(仅私聊):`/pulse`看心情与状态,子命令含`on`/`off`/`now`/`week`/`recall`(撤回)/`unknown`(待对账)/`ack`(清账)/`got`/`miss`。
- 拍长与配额:`pulse_rules.TICK_SECONDS`为15秒一拍,按拍量经`TICKS_PER_BASE`折算回5分钟基准;每4小时一段(一天六段)、每段最多2条(`SLOT_HOURS=4`/`SLOT_MAX=2`),分时段封顶`WINDOW_QUOTA`与兜底日上限`DAILY_SEND_CAP=6`均以代码常数为准。
- 决策与静默:两次决策尝试至少间隔`DECIDE_GAP_S`(10分钟);凌晨`QUIET_HOURS`(0-6点)零主动不设保底;23:00-07:00场景手头轴固定输出「歇着」;被拒后退避`ASK_DECLINE_MIN`,连拒静默后由回话或到期清零。
- 亲密双态共享:经`abshared.intimate_phase`读core三态(`main.is_intimate`薄封装),活跃双态(`intimate`/`afterglow`)均延缓主动打扰、透传`relax_presence`并按UMO隔离召回冷却。
- 探活、撤回与提醒:`pulse_breaker.probe_transport`(承接`napcat_login_ok`下沉实现)单次探活0.5秒、缓存30秒(`PROBE_CACHE_S`),连败三次熔断六小时;配额满同原因skip记账10分钟限一条;`/pulse recall`在120秒窗(`RECALL_WINDOW_S`)内经`pulse_send.napcat_delete`按`last_msg_id`撤回;到点提醒免静默/间隔/在场/日上限四闸并写bypass记录。

## 入口

- `main.py`与`pulse_hooks.py`:插件入口`AstrPulse`(装配`StoreMixin`/`RemindMixin`/`EngineMixin`/`SendMixin`/`ComposeMixin`五件Mixin)、`is_intimate`、事件回调与`terminate`优雅关闭单线程DB池
- `pulse_drives.py`/`pulse_tick.py`/`pulse_engine.py`/`pulse_beat.py`/`pulse_arbiter.py`:16维驱动真源(`DEFAULTS`)、表驱动演化、每拍编排与仲裁
- `pulse_rules.py`/`pulse_gates.py`/`pulse_tables.py`/`pulse_compose.py`/`pulse_send.py`/`pulse_text.py`/`pulse_text_guards.py`:规则配额、发送闸、单源LLM直生、外发门禁与四态发送/撤回(`SendMixin`)、文本护栏
- `pulse_store.py`/`pulse_remind.py`/`pulse_breaker.py`/`pulse_alert.py`/`pulse_memory.py`/`pulse_watch.py`/`pulse_weekly.py`/`pulse_exports.py`:SQLite存储(启动一次建齐6表与迁移、单线程异步执行器`_run_db`)、自然语言提醒解析与四态状态机(`RemindMixin`)、熔断探活、限流留痕、接茬回忆、掉线看护(`refresh_and_hint`)、周整理与对外导出

| 件 | 作用 |
| --- | --- |
| `pulse_remind.py` | 从`pulse_store.py`拆出:自然语言提醒时间解析(`parse_reminder_time`)与`pulse_reminders`四态状态机(`RemindMixin`) |
| `pulse_send.py` | 从`pulse_compose.py`拆出:承接`napcat_delete`、外发门禁(`check_send_gates`)、配额预留与四态`_send`/`_recall_last`(`SendMixin`) |
| `abshared.py` | 四件共用件(`push_turn`/`cut_injected_suffix`/`purge_marks`/`bigrams`/`swallow`/`outgoing_text`/`_napcat_post`/`napcat_send`/`archive_direct`/`intimate_phase`/`MemoryPack`),四份逐字节相同 |
| `pluginlog.py` | 统一日志:`k=v`格式落`~/.astrbot/data/logs/plugins/`,留14天 |

## 判据

- 静态:`python3 -m compileall -q 运行插件/astr-pulse`全过;`python3 运行插件/scripts/shared-sync.py --check`输出`SHARED_SYNC: 2/2 同源`
- 仓级CI:仓库根目录`.github/workflows/checks.yml`(手动触发,跑全仓`compileall`+`shared-sync --check`+`prune-logs --selftest`);原仓内`_gates/`与`spec/`已于2026-12-09退役
- 维度单一真源在`pulse_drives.DEFAULTS`(16键);五档心情取自`pulse_text._mood_of`,十分钟粘滞不换档

## 踩过

- 原文案池`pools/`与模板骨形已整删,不再存在只读JSON池子或`pulse_config.json`保底开关
- 严禁在`_run_db`闭包内嵌套调用`_run_db`(单线程执行器会死锁);`terminate`须优雅关闭DB池并释放主线程连接
- 「按拍计」的量必须经`TICKS_PER_BASE`折算回300秒基准,否则15秒快拍会把全部维度钉死在基线

## 依赖

- 四件共用`abshared.py`/`pluginlog.py`(真源`astr-core`,只许用`scripts/shared-sync.py`同步)
- 运行期库:`plugins/astr-pulse/data/pulse.db`(六表:`pulse_state`/`pulse_log`/`pulse_history`/`pulse_reminders`/`pulse_quota_days`/`pulse_unknown`)与`data/weekly_state.json`
- 其余只用标准库与`astrbot.api`
