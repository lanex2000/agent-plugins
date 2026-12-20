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
- 启停入口:桌面AstrBot-WebUI图标,或大人明确指令「你来重启AB」时走`<ASTRBOT_DIR>\.run-backend.cmd`(由环境变量`%ASTRBOT_DIR%`指定)

## 步骤
1. 若NapCat在线,先投「重启中」QQ通知;NapCat离线则记日志跳过
2. 停前先用一次性探测确认凭据与路径(机器级环境变量/`.run-backend.cmd`兜底/`sitecustomize.py`);停旧进程后只做**一次**脱离拉起,严禁为二次验证反复停启线上后端;WMI 拉起必须带 `ShowWindow = 0` 隐窗防桌面弹 CMD 黑框:
   ```powershell
   $si = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly
   Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'cmd.exe /c "<ASTRBOT_DIR>\.run-backend.cmd"'; CurrentDirectory = '<ASTRBOT_DIR>'; ProcessStartupInformation = $si }
   ```
3. 在单个后台探活脚本内用 250~500ms 短轮询等后端就绪并按 J1–J4 核对(发出后台作业后立即停手等自动回报,禁前台干睡>=3s与反复调 `job_output` 轮询)
4. 四条全绿后由女仆长发完成报告(只报结果、四条读数、pulse日志有无ERROR与本轮改动,正文不塞PID与端口)

## 判据
- J1 provider加载行出现(`Loading model`与`Selected ... as default`都在)
- J2 `AstrBot started`
- J3 五件插件(`astr-core`/`astr-memory`/`astr-pulse`/`astr-tools`/`astr-tts`)各1条加载行，且`core_reply_guard`槽位注册正常无冲突
- J4 就绪三条同时:①`http://127.0.0.1:6185/`返回200 ②后端仅1个进程 ③五件加载齐全，且停启日志核`astr-pulse`的`_run_db`优雅停池无挂起/卸载后重建报错
- 反例:`Missing credentials`/`Provider was not found`均不算起来

## 常见坑
- 只看端口不核J1–J4就宣布就绪
- 忘切工作目录`%USERPROFILE%\.astrbot`(或`%ASTRBOT_DATA_DIR%`)导致直连python启动失败
- WMI `Win32_Process.Create` 漏传 `ProcessStartupInformation(ShowWindow=0)` 导致桌面常驻可见 CMD 黑框
- 验证兜底机制时拿线上后端反复重启(改为一次性只读环境/路径探测,不触发本地语法或单测检查)

## 产出
J1–J4读数、pulse日志结论、本轮改动摘要;日志清理先跑`python 02-AB侧/运行插件/scripts/prune-logs.py --dry-run`;回退四项:还原人设表/停用新装插件/切回旧配置/清临时缓存
