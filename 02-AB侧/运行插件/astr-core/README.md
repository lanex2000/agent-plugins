# astr-core

> 版本2.1.3(以metadata.yaml为准);四件共用件之一

## 做什么

AB侧底线与卫生件:上下文清洗、运营口径注入、亲密三态、固定场景块(`BASE_SCENE`,不含「住在这台机器」)、连发合并、唯一单次输出规范、聊天归档与轻工具护栏(原`core_cache.py`已删)。

- 装法:把本件目录整体放进`<USERPROFILE>\.astrbot\data\plugins\`,点桌面AB图标重启,日志出现`[AstrCore]`载入行且0 ERROR即生效。副本内不装、不跑,只作改动区。
- 开关:整件关＝把目录移出plugins后重启。单闸关＝`_conf_schema.json`九键(`enabled`/`win_min`/`win_max`/`quiet`/`tick`/`max_merge`/`only_private`/`skip_at`/`skip_admin`,默认值在`core_const.DEFAULTS`)。

## 入口

- 插件入口`AstrCore`(`main.py`是薄壳,钩子均注册于此)
- 职责模块`core_*.py`:`core_hygiene`(洗历史)/`core_inject`(注入)/`core_intimate`(亲密三态)/`core_merge`(连发合并)/`core_guard`(输出规范)/`core_archive`(归档)/`core_toolguard`(工具护栏)/`core_group`(群聊口径)/`core_const`(常量与规则块)

| 件 | 作用 |
| --- | --- |
| `main.py` | 插件类与钩子注册:`on_decorating_result`/`on_using_llm_tool`/`on_llm_request`及`terminate`卸载清理 |
| `core_const.py` | 机制层常量与无状态注入原语;不import本包任何模块(含`pluginlog`) |
| `core_hygiene.py` | 洗历史(前缀/时间戳/思考块/旧拒答/旧工具输出/注入副本/独立`system_reminder`)+后台扫库+人设锚 |
| `core_inject.py` | 规则注入(`inject_rules_tail`/`inject_cond`/`inject_detail`),按态在末段挂亲密块或余韵句,双态期放行高危运维词 |
| `core_intimate.py` | 亲密三态(`intimate`/`afterglow`/`off`):强词直达+弱词两级滑窗+双向作息防误触;群里永不点亮 |
| `core_group.py` | 群聊口径`RULES_GROUP`:`core_inject.inject_rules_tail`在用,私聊不套屋子与家务设定 |
| `core_merge.py` | 连发合并 |
| `core_guard.py` | 唯一单次`normalize`输出规范(全角括号与斜杠转半角、动作统一半角`()`/`[]`、尾巴问句仅删客服腔、同回合去重);`polish_response`只剥泄漏思考块 |
| `core_archive.py` | 收发消息另存一份,永不裁剪;图片下载逐跳校验公网http/https |
| `core_toolguard.py` | 工具调用护栏(命中字段改写、可自救回话) |
| `abshared.py`/`pluginlog.py` | 四件共用件,四份逐字节相同,由`scripts/shared-sync.py`同步 |

现行口径(2026-12-02同步):
- 人设真源在AstrBot人格库personas表两条(`烟青`、`烟青-群聊`),插件内不放人设摘要与例句库。
- 称呼三档:私聊平时称您、亲昵时称主人、群里对谁都说你(`core_const.RULES_CORE_身份`);群侧「您→你」由`abshared.reply_guard`的group分支做。
- 亲密双态共享:`intimate`(20分钟续窗)/`afterglow`(25分钟)/`off`经`abshared.register_intimate_phase_checker`共享给pulse/memory/guard;段外由`abshared.reply_guard`删含粗话的整分句。
- 出口护栏:`abshared.reply_guard`中①意象/③动作括号/⑨道具开头仅观测不改写,⑥定型句放行正常安抚口语;`core_guard.normalize`将全角括号与斜杠统一转半角(动作括号统一半角`()`/`[]`),尾巴问句仅删末行明显客服腔;篇幅只记账不截断。

## 判据

- 静态:`python -X utf8 -m compileall -q astr-core`全过;`python -X utf8 -m flake8 --config ../../.flake8 astr-core`无输出
- 三档门禁:`cd AB插件 && python -X utf8 _gates/run-gates.py`(默认`--fast`总闸12项)/`--full`(总闸16项+文本+P6 spec+可选flake8)/`--strict`(总闸22项含`DOC_HEADER: 0`),末行均为`GATES 红段 0`
- 离线单测:`python -X utf8 运行插件/astr-core/spec/test-core-vnext.py`末行`ALL_CORE_VNEXT_TESTS_PASSED`
- 载入:重启后AB日志有`[AstrCore]`载入行、0 ERROR

## 踩过

- 不碰pulse的情绪数值;本件只做机制层,不产出情绪读数
- `polish_response`严禁再调`normalize`,保持全链路唯一单次规范化
- 长块没有长度护栏时跑正则会卡死⇒`MAX_LEN`/`SCAN_MAX`/`OG_MAX_LEN`三处兜底不许拆

## 依赖

- 四件共用`abshared.py`/`pluginlog.py`:真源`astr-core`,改完跑`python -X utf8 scripts/shared-sync.py --write`,禁手拷(总闸每跑即核四份sha256相同)
- 其余只用标准库与`astrbot.api`;重启靠桌面AB图标
