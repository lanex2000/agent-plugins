# dsh-ops 0.3.1 — Windows x64、Linux x64与Apple Silicon

## 精确支持范围

- Windows x64：`win32-x64`。
- Linux x64：`linux-x64`(GNU/Linux；ELF worker)。
- macOS Apple Silicon：`darwin-arm64`(APFS；Mach-O worker)。
- **不支持Intel Mac、Windows ARM64、Linux ARM64或OpenHarmony。** npm的os/cpu字段不能表达配对矩阵，实际支持以runtime白名单和组件`targets`为准。
- 目标宿主DSH `0.2.0-rc.2`；PTC组件保持显式启用、仅纯PTC会话发布。

## Shell与安装载荷

- Bash、PowerShell 7保留为`@dsh-ops/bash-win32-x64@0.2.1`、`@dsh-ops/pwsh-win32-x64@0.2.1`固定版本可选依赖；子包声明`os: [win32]`、`cpu: [x64]`。
- Linux/macOS安装不落地这两个Windows shell包。没有postinstall下载器；#90保持open，二进制管理将另行制定方案。
- POSIX的`ops_bash`使用宿主Bash；受限模式仍须通过DSH sandbox，缺失或不可用时拒绝执行，不裸执行回退。macOS优先支持显式`bashPath`、PATH和Homebrew/system位置。
- Windows的IPC私有兼容副本、固定摘要校验和宿主权限边界保持不变；macOS不承诺pwsh工具。后台组件默认关闭，正式声明仍限Windows。

## 主要改动

- 整合Linux #81和macOS #67的原始提交历史；Linux #70/#71/#72/#56的工作由 #81整合。#69的macOS `/tmp`、`/var`父目录别名修复已包含在 #67。
- native worker的版本、receipt、SHA256、PE/ELF/Mach-O架构检查与精确平台矩阵一致；正式release gate强制三个目标齐全并验证Windows IPC。单机开发使用`check --staged`，不得冒充完整发布检查。
- Linux目录句柄`O_PATH`导致的`fsync EBADF`保留真实持久化屏障，不吞错误。
- 替换时私有临时inode、Linux ACL清理、mode/owner/xattr恢复后再fsync；macOS APFS clone保留Darwin元数据，无法克隆的文件系统拒绝替换，不静默丢ACL。
- 稳定路径锁覆盖cooperating replace的读/revision检查/发布窗口，避免atomic rename换inode后锁失效；隐藏锁文件持久保留，不能在并发写入时删除。
- 凭据规则应用于遍历出来的文件和batch源树，不再只校验请求入口；显式关闭策略仍由operator config控制。
- 修复hex首行、跨行grep、长行输出预算与UTF-8收集分块边界；同步macOS、Windows 8.3路径和平台专属测试夹具。
- 纳入 #107：工作区路径以实际reparse ancestry判定，不把Windows 8.3短名误当junction；真实链接仍拒绝。

## 验证与分发

本次仅发布 **GitHub Release**，不执行npm publish。Release的源码/tag与验证过的运行时产物相对应；正式消费者包须通过三平台产物闭包检查。

- 使用手动触发、只读contents权限的三平台Actions工作流；它没有npm凭据或npm publish步骤。
- 每个runner校验自身`process.platform/process.arch`，构建和测试native worker、构建可选FastCtx、运行manifest与完整测试，并验证Windows shell平台过滤。
- 平台不适用的suite明确记为skip，不计为pass；不能以Linux结果代替macOS或Windows结果。
- 首轮验证暴露的xattr、locale、8.3路径和测试夹具差异被保留为修复依据；首轮失败不是最终通过证据。最终run链接、产物摘要和验收数字以GitHub Release正文为准。
- 完成此次发布后恢复仓库Actions关闭；旧自动Release workflow在临时启用期间单独停用，不会因tag push运行。

## 使用注意与剩余边界

- Git checkout不携带生成的worker；本机开发需`npm ci`、`npm run build:ptc`后测试。macOS仅Apple Silicon，替换需APFS clone支持。
- 正常退出并重启Desktop后加载新模块；不自动更改已有profile。
- Windows restricted enforcement仍按宿主报告的partial，不冒充完整隔离。Windows自定义DACL/ADS等文件元数据边界见`windows-verification.md`，不宣称此次完成通用元数据保真。
- advisory路径锁只串行化采用本协议的写入者；外部编辑器不会被强行纳入锁协议。
- token benchmark不是跨任务通用性能保证。
- 历史PortableGit完整source-delivery闭包限制见PROVENANCE；不分发本机修改后的MSYS DLL。
