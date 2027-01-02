---
name: maid-ab-restart
description: AB侧(AstrBot)后端静默重启流程——含四条判据、一次停启纪律与四项回退动作
---
# AB侧重启纪律

> 2026-12-12:J3/J4补`core_reply_guard`槽位注册与`astr-pulse`的`_run_db`停池核验，附`prune-logs.py`干跑入口

## 何时用
改完AB侧插件或回灌人设表后需要加载新码;或后端失活、内存快照需要清空时

## 输入
- 重启理由与本轮改动清单(改前记旧pid)
- NapCat HTTP配置(现读现用,token不落任何文档)
- 启停入口:大人明确指令「你来重启AB」时按互重启入口执行;双端互重启只调 E:\Dev\Tools\peer_restart.py <ab|dsh|agy>，禁 WMI/wscript/VBS/手写 kill 组合

## 步骤
1. 若NapCat在线,先投「重启中」QQ通知;NapCat离线则记日志跳过
2. 停前先用一次性探测确认凭据与路径(机器级环境变量/`sitecustomize.py`);在宿主工具壳可能随调用结束清理进程树的环境(如反重力侧),先跑一次性脱离探针确认新进程在工具调用返回后仍存活;停旧进程后只做**一次**脱离拉起,严禁为二次验证反复停启线上后端;双端互重启只调 E:\Dev\Tools\peer_restart.py <ab|dsh|agy>，禁 WMI/wscript/VBS/手写 kill 组合:
   ```powershell
   python E:\Dev\Tools\peer_restart.py ab
   ```
3. 在单个后台探活脚本内用250~500ms短轮询等后端就绪,且必须**跨工具调用**再核一次(发出后台作业后立即停手等自动回报,禁前台干睡>=3s与反复调`job_output`轮询;严禁仅凭「刚拉起2秒」或退出码0宣布完成):
   - 端口双活: `127.0.0.1:6199` (WS) 与`http://127.0.0.1:6185/` (WebUI返回200)
   - 日志新标记: `astrbot_debug.log`出现本次拉起时间戳之后的`AstrBot started.`
   - 单进程核验: 后端仅1个存活`python.exe`进程(J4)
4. 四条全绿后由女仆长发完成报告(只报结果、四条读数、pulse日志有无ERROR与本轮改动,正文不塞PID与端口);**任一核验未通过必须明确报「未起来」与失败项**

## 判据
- J1 provider加载行出现(`Loading model`与`Selected ... as default`都在)
- J2 `astrbot_debug.log`出现本次时间戳之后的`AstrBot started.`
- J3五件插件(`astr-core`/`astr-memory`/`astr-pulse`/`astr-tools`/`astr-tts`)各1条加载行，且`core_reply_guard`槽位注册正常无冲突
- J4跨工具调用就绪四条同时:①`127.0.0.1:6199`(WS)可连 ②`http://127.0.0.1:6185/`返回200 ③后端仅1个进程 ④五件加载齐全，且停启日志核`astr-pulse`的`_run_db`优雅停池无挂起/卸载后重建报错
- 反例:`Missing credentials`/`Provider was not found`/仅拉起2秒未落盘新日志均不算起来

## 常见坑
- 只看端口或「命令返回0/刚拉起2秒」不核J1–J4就宣布就绪
- 在工具壳退出清理进程树的环境未做脱离拉起与跨调用存活核验,导致后端随工具调用结束静默停摆
- 自行直连python或手拼拉起命令会因工作目录/环境(`%USERPROFILE%\.astrbot`或`%ASTRBOT_DATA_DIR%`)不对而失败;重启一律走`E:\Dev\Tools\peer_restart.py <ab|dsh|agy>`(路径与工作目录由脚本处理)
- 双端互重启只调 E:\Dev\Tools\peer_restart.py <ab|dsh|agy>，禁 WMI/wscript/VBS/手写 kill 组合;严禁自拼 WMI/Win32_Process.Create、explorer、计划任务或 taskkill 组合
- 无崩溃日志掉线时先查反重力/DSH最近会话是否有误杀或重启操作,再查本机环境
- 验证兜底机制时拿线上后端反复重启(改为一次性只读环境/路径探测,不触发本地语法或单测检查)

## 产出
J1–J4读数、pulse日志结论、本轮改动摘要;日志清理先跑`python 02-AB侧/运行插件/scripts/prune-logs.py --dry-run`;回退四项:还原人设表/停用新装插件/切回旧配置/清临时缓存
