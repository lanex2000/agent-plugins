# bmpt-preset (`@local/dsh-bmpt-preset`)

仅本机:私有件(`private: true`),只在本机profile装配,不对外发布

## 一句话

BMPT预设(Bash · Minimal · PTC;Ops-Tool暂缺):工具走代码呈现(PTC)、文件读写走宿主工具(`@deepseek-ai/dsh-tool-fs`)、本机检索走`dsh_find`,回答与思考保持简短

## 装法

- 把包名`@local/dsh-bmpt-preset`加进profile的bundles列表,重启宿主
- 本机以`link:`装配:`node_modules/@local/dsh-bmpt-preset`指向本目录(`E:/Dev/DSH-Plugins/bmpt-preset`)
- 宿主须已组合`ptc-runtime`,否则呈现件的`ptc`模式不成立

## 开关

- 关整件:profile的`cordis.yml`里把本件`enabled`置`false`,或把包名从bundles列表移除
- 选预设:会话把`agentPreset`设为`bmpt`即用本预设,不设则走别的预设
- 关单件:patch里对应条目加`disabled`,或整条删掉

## 稳定id

- `preset-bmpt`:本包顶层entry的历史id,profile与既有会话按此装载,故保留

## 判据

- CI侧`npm run check`:只打印包名,证明`package.json`可解析且无副作用(本地零检查,不在本地跑)
- 结构体检:仓根`.github/workflows/checks.yml`双侧门禁
- 装完开新会话看工具清单,缺件说明patch没挂上

## 说明

- 不挂persona与skill/workflow/goal/schedule/present:女仆人设由`maid-agent-team-dsh`注入,BMPT专属规矩也在它的`bmpt-rules`段
- 文件读写保留`@deepseek-ai/dsh-tool-fs`(`dsh-ops`旧补丁声明已随2027-01-02清理移除,仅剩`@dsh-ops/bash-win32-x64`运行时依赖,`ops_*`暂缺),不挂`tool-fs-search`(改走`dsh_find`)
- 已挂`dsh-tool-cordis`只读巡检(`cordis_inspect_list`/`cordis_inspect_query`):查活服务、槽位与主题token用
- 压缩阈值`thresholdRatio: 0.7`、保留比`retainRatio: 0.16`、`retainTail: true`、余量`headroomTokens: 24576`(匹配128K窗口0.7余量)、摘要上限`maxTokens: 8192`且走`deepseek-flash`;工具结果裁剪按`8192/4096/1024`(头/尾)

## 踩过

- 巡检件已按preset挂入;团队工具仅补`spawn_teammate`与控制件,不挂通用subagent
- 本包只有`cordis.patch.yml`/`README.md`/`package.json`,没有可import的代码;把它当代码包引用必然失败
- 预设顺序靠`order: 5`,改成别的值会插到别的预设前面
