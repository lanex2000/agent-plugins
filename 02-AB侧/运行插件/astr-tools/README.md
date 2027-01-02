# astr-tools

> 版本2.1.2(以metadata.yaml为准);单一`AstrToolsPlugin`壳,提供7件生产工具与输出硬闸

## 做什么

AB侧对外工具与输出闸:7件暴露工具(`web_search`/`web_fetch`/`recall_messages`/`qq_get_history`/`qq_react`/`find_files`/`session_probe`),底层保留`onebot_action`/`session_tail`/`event_probe`供内部与自检;配`gate_future_task`钩子及输出侧硬闸S8/S10/S11/S12(另有S4权限/跨会话边界与S11'撤回复核)。撤回一律走NapCat`delete_msg`,窗口120秒(`tools_const.WINDOW_SEC`取118留2秒余量)。

- 装法:把本件目录整体放进宿主`data/plugins/`,点桌面AB图标重启,日志出现`[AstrTools]`载入行且0 ERROR即生效。副本内不装、不跑,只作改动区。
- 开关:整件关＝把目录移出plugins后重启。单闸关:`_conf_schema.json`五键(`group_text`/`image_dir`/`recall_scope`/`future_task`/`recall_window_min`)显式写false或改数值;缺省回落`tools_const.GATE_DEFAULTS`。
- 发送闸:发送分支在调NapCat之前先过S4权限/跨会话边界(S4-D1/S4-read)与S11'撤回复核,再统一过`abshared.outgoing_text`(经`astr-core/core_reply_guard.py`注册的`reply_guard`槽位),分段消息逐段过闸;九条规则中①意象/③动作括号/⑨道具开头仅观测不改写,保留禁词/粗话/群内主仆词等硬闸。
- 检索上限与日志:`find_files`默认10条(`tools_files.NUM_DEFAULT`)、上限100(`tools_files.NUM_MAX`),`web_search`默认5/下限1/上限50(`tools_const.NUM_DEFAULT`/`NUM_MIN`/`NUM_MAX`);日志统一`k=v`不落整段响应。

## 入口

- 插件入口:`main.py`的单一`AstrToolsPlugin`类(原六类合成已收口),方法体委托到`tools_*.py`与`napcat_api.py`
- 公开工具(7件):`web_search`/`web_fetch`/`recall_messages`/`qq_get_history`/`qq_react`/`find_files`/`session_probe`;底层内部件:`onebot_action`/`session_tail`/`event_probe`;钩子:S12 on_llm_request `gate_future_task`与`terminate`

| 件 | 管什么 |
| --- | --- |
| `main.py` | 单一`AstrToolsPlugin`定义、7件工具与钩子注册;方法体委托`tools_*.py` |
| `tools_napcat.py` | `recall_messages`/`qq_get_history`/`qq_react`/`onebot_action`(含`delete_msg`复用`_refresh_one`复检)/`gate_future_task`入口与发送闸 |
| `tools_recall.py` | 撤回判读链(收候选→规则/模型判读→复核执行,整型解析统一复用`safe_int`),只撤本会话且在窗内 |
| `napcat_api.py` | 底层通道:取token、`_call`统一经`abshared._napcat_post`有界调用NapCat、取消息对象、拉历史与`resolve_bot_id`三层兜底 |
| `tools_gates.py` | 输出侧硬闸判据纯函数(含`OB_ALLOW`白名单与统一`safe_int`) |
| `tools_search.py` | DeepSeek `/v1/tools/search`与fetch直连 |
| `tools_files.py` | Everything索引检索本地文件(`es.exe`,白名单根目录判定复用`_under`) |
| `tools_probe.py` | `session_probe`及内部`session_tail`/`event_probe`(只读) |
| `tools_const.py` | 常量表(阈值/超时/长度/词表/环境只读路径;纯数据零包内import) |
| `abshared.py`/`pluginlog.py`/`abnet.py` | 五件共用件(真源`astr-core`),五份逐字节相同,由`scripts/shared-sync.py`同步 |

## 判据

- 静态:`python3 -m compileall -q 运行插件/astr-tools`全过;`python3 运行插件/scripts/shared-sync.py --check`输出`SHARED_SYNC: 3/3 同源`
- 仓级CI:仓库根目录`.github/workflows/checks.yml`(手动触发,跑全仓`compileall`+`shared-sync --check`+`prune-logs --selftest`);原仓内`_gates/`、`scripts/check-*.py`与`spec/`已于2026-12-09退役
- 撤回台账:成功与失败均落`data/recall_ledger.db`,记录`cmd_mid`/`msg_id`/`ok`/`ts`及原文(`text`,≤200字)/时间(`at_iso`)/会话(`umo`)三锚,老库启动自动补列

## 踩过

- 撤回采用两段式(收集候选→判读→执行),模型超时走`_fallback_after_model`兜底;闸门放在调NapCat之前,不靠提示词自律
- 关单件闸的配置键在`GATE_DEFAULTS`默认全开,在config中显式写false关闭
- 同目录自有件行尾按现状维护,共享件随真源为LF

## 依赖

- 五件共用`abshared.py`/`pluginlog.py`/`abnet.py`(真源`astr-core`,只许用`scripts/shared-sync.py`同步)
- NapCat HTTP(默认本机3000端口,可用`AB_NAPCAT_BASE`/`AB_NAPCAT_CFG`覆盖,token不落明文)
- 外部件:Everything(`es.exe`,可用`EVERYTHING_ES`覆盖)供`tools_files`检索;框架依赖`astrbot.api`
