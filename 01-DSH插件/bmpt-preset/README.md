# dsh-bmpt-preset

仅本机:私有件(private:true)，只在本机profile装配，不对外发布。

## 一句话

BMPT预设(Bash · Minimal · PTC · Ops-Tool):工具走代码呈现、文件操作走shell、回答与思考保持简短。

## 装法

- 把包名@local/dsh-bmpt-preset加进profile的bundles列表，重启宿主。
- 本机以软链装配:node_modules/@local/dsh-bmpt-preset指向本目录，目录名须与包名去掉scope后一致。
- 宿主须已组合ptc-runtime，否则呈现件的ptc模式不成立。

## 开关

- 关整件:profile的cordis.yml里把本件enabled置false，或把包名从bundles列表移除。
- 选预设:会话把agentPreset设为bmpt即用本预设，不设则走别的预设。
- 关单件:patch里对应条目加disabled，或整条删掉。

## 稳定id

- preset-bmpt:本包顶层entry的历史id，profile与既有会话按此装载，故保留

## 判据

- npm run check:只打印包名，证明package.json可解析且无副作用。
- 结构体检:GitHub Actions 的结构判据(本地 `_gates/` 已移除)。
- 装完开新会话看工具清单，缺件说明patch没挂上。

## 说明

- 不挂persona与skill/workflow/goal/schedule/present:女仆人设由maid-agent-team-dsh注入，BMPT专属规矩也在它的bmpt-rules段。
- 已挂dsh-tool-cordis只读巡检(cordis_inspect_list/cordis_inspect_query):查活服务、槽位与主题token用。
- 压缩阈值0.7、保留比0.16、摘要上限8192且走deepseek-flash；工具结果裁剪按8192/4096/1024(头/尾)。

## 踩过

- 巡检件已按preset挂入；团队工具仍按需补，别盲加。
- 本包只有patch/README/package.json，没有可import的代码；把它当代码包引用必然失败。
- 预设顺序靠order 5，改成别的值会插到别的预设前面。
