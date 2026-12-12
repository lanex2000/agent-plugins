# astr-tts

> 一句话:零共享依赖的DeepSeek语音合成适配器(类型`deepseek_tts_api`),与内置MiniMax并存,选哪个由宿主全局设置决定。
> 版本1.0.0(以metadata.yaml为准);`_conf_schema.json`为空件`{}`。

## 做什么

用公开注册接口向宿主注册`deepseek_tts_api`语音合成通道,走`POST /v1/tools/tts`整段合成并直存temp;支持`ClientSession`连接复用、有界分块流读取、429 `Retry-After`(秒数与HTTP-date)退避及剥离动作括号防朗读,不碰宿主内核。

- 装法:1)目录放进`data/plugins/astr-tts`;2)面板新增TTS服务提供商,类型选DeepSeek TTS API,`api_key`填`$DEEPSEEK_API_KEY`,`voice_id`留空默认女声stella;3)全局语音合成切换到该提供商;4)重启宿主,日志出现`astr-tts adapter type=deepseek_tts_api ok=1`即生效。
- 开关:切换全局语音合成提供商即开关(选MiniMax即停用本件,无需卸载);本件无件内配置项。

## 入口

- 插件入口`AstrTTS`(`main.py`):加载即调`register_adapter()`自注册,含`terminate`卸载钩子
- 适配器`ProviderDeepSeekTTS`(`main.py`):`get_audio(text)`剥动作括号后整段合成与有界读取;`_parse_retry_after()`解析429退避;`resolve_key()`解析明文或`$ENV_NAME`;`http_hint()`按状态码给短因
- 注册面:`register_provider_adapter(ADAPTER_TYPE,...)`,类型名`deepseek_tts_api`必须与注册表一致

## 判据

- 静态:`python3 -m compileall -q 运行插件/astr-tts`退出码0
- 仓级CI:仓库根目录`.github/workflows/checks.yml`(手动触发,跑全仓`compileall`+`shared-sync --check`+`prune-logs --selftest`);原仓内`_gates/`与`spec/`已于2026-12-09退役
- 载入与回退:选中重启日志出现`astr-tts adapter type=deepseek_tts_api ok=1`;换回MiniMax重启不再出现该行即回退成功

## 踩过

- 类型名必须严格为`deepseek_tts_api`,写错面板选不到且日志不报类型不存在
- `api_key`用`$DEEPSEEK_API_KEY`环境变量引用,不写明文进配置;key缺失时构造期记`astr-tts ev=key_missing`
- 合成失败按状态码记短因(401/403密钥、404路径、429限流、5xx服务端),日志`k=v`

## 依赖

- 宿主自带`aiohttp`、`astrbot`核心provider接口与标准库`asyncio`/`contextlib`/`datetime`/`email.utils`/`math`/`os`/`re`/`uuid`(零共享件依赖,不引入`abshared`/`pluginlog`)
- 未验:本机`provider_tts_settings`现选`MiniMax_TTS_烟青`,本件未真机合成试听
