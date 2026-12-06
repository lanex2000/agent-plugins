# CHANGELOG(AB四件)

> 只收feat/fix/perf。

## [未发布]

- 2026-10-27 `refactor`: 四件统一结构(core 97/memory 94/tools 147/pulse 484 行main.py)，依赖图无环，夹具逐字一致
- 2026-10-27 `fix`: pulse deep链补deep_ok、频率闸单边收敛、欠账按命中清理、peaks改越阈事件(1440→3 行/日)
- 2026-10-27 `chore`: 清除 12 份手抄副本；pluginlog统一日志四件落地

- 2026-10-27 `refactor`: pulse拆五模块 + 引擎表化(双轨，diff空 51840 拍)；core拆七模块(main 97 行)；tools拆四模块；memory拆四模块
- 2026-10-27 `refactor`: 日志统一(pluginlog四件同份，落data/logs/plugins/ 留 14 天)；logger调用归零
- 2026-10-27 `fix(pulse)`: deep链补deep_ok；频率闸抽 _taste_action两处共用；欠账按命中清理；peaks改越阈事件(1440→3 行/日)；18 维改分档词
- 2026-10-27 `fix(tools)`: S8 去「您」与转发体递归；闸开关走metadata+env；onebot换白名单(默认拒)；STATE_NUM收紧
- 2026-10-27 `refactor(core)`: 条件段拆独立块priority=-10 挪末段；尺度/报时口径与pulse对齐
- 2026-10-27 `refactor(pulse)`: 尺度按档位(DEEP_ALLOWED)；措辞改「这一档到这儿」
- 2026-10-27 `chore`: 清剿死件(core/memory 4 处)；加abshared.py共用纯函数；清 12 份手抄副本
