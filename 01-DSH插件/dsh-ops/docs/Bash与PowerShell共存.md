# Bash与PowerShell共存

English: [Bash and PowerShell coexistence](shell-coexistence.md).

`ops_bash`是独立的Bash命令工具。Windows上由本地MSYS Bash执行，不是Linux、WSL或PowerShell；不会改写宿主OS。内置预设默认仅在Bash替代工具可调用时隐藏宿主PowerShell。

## 默认值与显式选择

- 内置preset默认开启Bash和`hidePwsh`；自定义preset的`hidePwsh`仍默认关闭，不随`replaceOfficial`文件工具设置推导。
- `global.hidePwsh`仍默认开启，但只是允许隐藏的总闸。只有preset的隐藏开关开启、总闸允许、Windows当前Agent确实可调用Bash且未开启pwsh7联动时，才隐藏`pwsh`和`pwsh_persistent`。
- 旧配置中显式保存的`hidePwsh: false`或`true`均被尊重，不静默迁移；总闸显式关闭可阻止隐藏。Bash路径缺失或权限/宿主服务使Bash无法发布时，保留官方PowerShell fallback；同时提示词会明确说明该槽位不可用并引用解析的`source`与`detail`(含部署侧修复办法)，而不是留下一个空段落让模型以为这里本该没有Bash。
- `other.pwsh7Link`开启时保留官方`pwsh`，让`dsh-win-pwsh7`继续管理其PowerShell版本。未保存此开关时仍按既有规则检测companion；显式开/关优先，不要求安装companion才能共存。OPS不修改第三方插件、安装顺序或profile。

## 提示词与执行契约

OPS在Bash槽位顺序注册自己的`dsh-ops:tool-bash:<consumer>`段，仅对实际可调用该工具的Agent输出。它不注册或覆盖`tool:pwsh`；原PowerShell schema与提示词仍属于宿主。重载、停用与释放会清理OPS工具和段落，不重写共享registry、不污染其它Agent。

Bash使用Bash引号、`$VAR`、`$(command)`、重定向和管道；每次是新的非login shell，状态不跨调用保留。`command`与`script_path`二选一，后者指向既有Bash脚本。相对`workdir`以当前session工作目录为基准；Windows可写`D:/repo`或`/d/repo`，无驱动器的`/tmp`、`/`不是Windows `workdir`。命令内部使用MSYS路径并正确引用空格。

权限仍由宿主session sandbox与审批决定，不能换shell绕过拒绝。`description`必填。先检查`kind`：`foreground`有`status`、可能为空的`exitCode`、stdout/stderr与失败时的`failure.code/effectState/retry`；`background` / `promoted`有`jobId`，不是执行完成。仅有宿主jobs时声明后台参数，使用`job_output`收集、`job_kill`停止；没有jobs时前台超时会停止命令。输出有界，截断与spill路径不表示内容完整。没有退出码不能当成功；effects unknown先查后置状态，不盲目重复。不伪造PowerShell的退出marker。

回归测试使用真实Cordis tools / systemPrompt注册、assemble和Bash subprocess，并包含固定版本第三方bridge(来源与MIT许可证见`test/fixtures/shell-slot-pwsh7/README.md`)；这不是所有未来companion版本的兼容保证。没有修改或部署真实Desktop/Web/profile。
