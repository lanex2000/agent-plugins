# astr-core

> 版本2.1.3(以metadata.yaml为准);五件共用件真源(abshared/pluginlog/abnet)

## 做什么

AB侧底线与卫生件:上下文清洗、运营口径注入、亲密两态、固定场景块(`BASE_SCENE`,不含「住在这台机器」)、连发合并、唯一单次输出规范、出口闸`reply_guard`、聊天归档与轻工具护栏(原`core_cache.py`已删,原`core_group.py`已并入`core_const.py`)。

- 装法:把本件目录整体放进`~/.astrbot/data/plugins/`,点桌面AB图标重启,日志出现`[AstrCore]`载入行且0 ERROR即生效。副本内不装、不跑,只作改动区。
- 开关:整件关＝把目录移出plugins后重启。单闸关＝`_conf_schema.json`八键(`enabled`/`win_min`/`win_max`/`quiet`/`max_merge`/`only_private`/`skip_at`/`skip_admin`,默认值在`core_const.DEFAULTS`)。

## 入口

- 插件入口`AstrCorePlugin`(`main.py`是薄壳,钩子均注册于此)
- 职责模块`core_*.py`:`core_hygiene`(洗历史)/`core_inject`(注入)/`core_intimate`(亲密两态)/`core_merge`(连发合并)/`core_guard`(输出规范)/`core_reply_guard`(出口闸)/`core_archive`(归档)/`core_toolguard`(工具护栏)/`core_const`(常量、群聊口径与规则块)

| 件 | 作用 |
| --- | --- |
| `main.py` | 插件类`AstrCorePlugin`与钩子注册:`on_decorating_result`/`on_using_llm_tool`/`on_llm_request`、`reply_guard`槽位注册及`terminate`统一异步回收 |
| `core_const.py` | 机制层常量、群聊口径(`RULES_GROUP`)与无状态判定原语(`is_private_safe`);不import本包任何模块(含`pluginlog`) |
| `core_hygiene.py` | 单遍分派洗历史(前缀/时间戳/思考块/旧拒答/旧工具输出/注入副本/独立`system_reminder`)+后台扫库+人设锚+`close()` |
| `core_inject.py` | 规则注入(`push_system`/`inject_rules_tail`/`inject_cond`/`inject_detail`),亲密态在轮次尾部挂亲密块,超时未回时挂衔接句;亲密态下条件口径改用硬运维触发词 |
| `core_intimate.py` | 亲密两态(`off` ⇄ `intimate`,续窗20分钟,单dict `_sessions`):由`core_intent`入站分类驱动,超时转off并记abandoned,旧JSON兼容;群里永不点亮 |
| `core_merge.py` | 连发合并(含孤儿池接回、`CancelledError`保护与`close()`) |
| `core_guard.py` | 唯一单次`normalize`输出规范(URL与半截代码块保护、全角括号与斜杠转半角、动作统一半角`()`/`[]`、尾巴问句仅删客服腔、同回合去重);`polish_response`只剥泄漏思考块 |
| `core_reply_guard.py` | 出口闸`reply_guard`(从`abshared.py`下沉,经`abshared.register_reply_guard`注册至进程槽位):群聊「您→你」、主仆词、报时冷却、段外粗话整分句删除与定型句瘦身 |
| `core_archive.py` | 收发消息另存一份,永不裁剪;图片下载逐跳校验公网http/https并在后台异步落盘,`close()`回收任务 |
| `core_toolguard.py` | 工具调用护栏(有界递归扫描嵌套dict/list,命中危险命令就地改写) |
| `abshared.py`/`pluginlog.py`/`abnet.py` | 五件共用件(真源在本包),五份逐字节相同,由`scripts/shared-sync.py`同步 |

现行口径(2026-12-12同步):
- 人设真源在AstrBot人格库personas表两条(`烟青`、`烟青-群聊`),插件内不放人设摘要与例句库。
- 称呼三档:私聊日常称「你」、亲昵唤「主人」、群里对谁都说「你」(`core_const.RULES_CORE_身份`/`_群`模板);群侧「您→你」由`core_reply_guard.reply_guard`的group分支做。
- 亲密两态共享:`intimate`(20分钟续窗)/`off`经`abshared.register_intimate_phase_checker`共享给pulse/memory/guard;段外由`core_reply_guard.reply_guard`删含粗话的整分句。
- 出口护栏:`core_reply_guard.reply_guard`(经`abshared.outgoing_text`统一调用)中①意象/③动作括号/⑨道具开头仅观测不改写,⑥定型句放行正常安抚口语;`core_guard.normalize`将全角括号与斜杠统一转半角(动作括号统一半角`()`/`[]`),尾巴问句仅删末行明显客服腔;篇幅只记账不截断。

## 判据

- 静态:`python3 -m compileall -q 运行插件/astr-core`全过;`python3 运行插件/scripts/shared-sync.py --check`输出`SHARED_SYNC: 3/3 同源`
- 仓级CI:仓库根目录`.github/workflows/checks.yml`(手动触发,跑全仓`compileall`+`shared-sync --check`+`prune-logs --selftest`);原仓内`_gates/`与`spec/`已于2026-12-09退役
- 载入:重启后AB日志有`[AstrCore]`载入行、0 ERROR

## 踩过

- 不碰pulse的情绪数值;本件只做机制层,不产出情绪读数
- `polish_response`严禁再调`normalize`,保持全链路唯一单次规范化
- 亲密态只有两态(`intimate`/`off`),`afterglow`与旧词表启发式已删(2026-12-26),注释与文档勿再写三态/余韵态
- 长块没有长度护栏时跑正则会卡死⇒`MAX_LEN`/`SCAN_MAX`/`OG_MAX_LEN`三处兜底不许拆

## 依赖

- 五件共用`abshared.py`/`pluginlog.py`/`abnet.py`:真源`astr-core`,改完跑`python3 运行插件/scripts/shared-sync.py --write`,禁手拷(CI每跑即核五份sha256相同)
- 其余只用标准库与`astrbot.api`;重启靠桌面AB图标
