# 在Linux x64上构建与运行dsh-ops

Linux x64是 **file**、**ptc**、**shell** 三个组件的受支持目标。Linux上shell
组件的`ops_bash`使用发行版自带的bash(见[配置shell通道](#配置-shell-通道))；随包
PowerShell 7与bash IPC代理仍仅限Windows x64。

Linux上**没有任何东西随安装包下载**：原生worker一律由本地源码构建后落到安装相对
目录，这正是本文档存在的原因。npm包仍然只携带Windows x64载荷
(`@dsh-ops/*-win32-x64`)，Linux没有对应的载荷包可取。

| 组件 | Linux x64 | 说明 |
| --- | --- | --- |
| `dsh-ops/mode-standard` | 支持 | 常驻OPS文件工具，`ops_bash`使用宿主bash；Linux上不替换官方工具 |
| `dsh-ops/mode-cordis` | 支持 | 与Standard相同的工具面，使用自己的路由段 |
| `dsh-ops/mode-minimal` | 支持 | 动态加载入口与`ops_bash` |
| `dsh-ops/mode-ptc` | 支持 | PTC SDK：`ops_batch`、`ops_result`及类型化目录 |

## 前置条件

| 依赖 | 版本 | 依据 |
| --- | --- | --- |
| Node.js | `^22.19 \|\| >=24` | `package.json`的`engines` |
| Rust | `1.88`或更高(`cargo`) | `native/Cargo.toml`的`rust-version` |
| pnpm | 近期版本即可 | `dsh plugin`会转发给它 |
| DSH | `0.2.0-rc.2` | 本版目标宿主 |

## 1. 取源码

```console
$ git clone https://github.com/T-Auto/dsh-ops.git
$ cd dsh-ops
```

## 2. 安装依赖

```console
$ npm install
added 45 packages in 499ms
```

根包的`os`已声明为`["win32", "linux"]`，因此npm在Linux上不会施加平台否决。
若你手上的树其`os`仍是Windows-only(例如已发布的0.3.0 tarball)，同一条命令会在
`EBADPLATFORM`停下，已发布的`npx dsh-ops@latest install`入口在Linux上也不可用。
与tarball如何发布无关、始终可用的路径见
[第5节：安装进profile](#5-安装进-profile)。

确实需要把Windows-only的树强行装上时，`npm install --force`可以做到；注意它同时会
跳过npm的脚本闸门。有三个依赖带install脚本(`node-pty`、`koffi`、
`@deepseek-ai/dsh-subprocess-local`)，需要它们的测试套件会明说，而不是静默通过。

## 3. 构建原生worker

```console
$ npm run build:ptc
toolchain: cargo 1.98.1
    Finished `release` profile [optimized] target(s) in 3.05s
linux-x64: 3665672 bytes, sha256 327420ad9660…f9c8b0efc9445c0c
Validated 1 native runtime(s); no install-time scripts or permission changes.
```

该命令编译`native/`，并把产物落到运行时解析器所读的安装相对布局：

```text
runtime/linux-x64/dsh-ops-worker
runtime/linux-x64/provenance.json
```

`provenance.json`记录target、包版本、可执行文件名与二进制的SHA-256。
`resolveWorker()`在**每一次**解析时重算该摘要，凭据不匹配就直接拒绝，因此半拷贝或
被手工改过的`runtime/`是fail-closed，而不是照跑。

确认接线正常：

```console
$ node bin/dsh-ops.mjs ladder
```

报告第一节`Native worker (file tools)`会写明已落地的worker及其解析来源。

## 4. 在本机验证

门禁有三种结果 —— 通过、失败、跳过 —— 且**跳过永远不计入通过**。
`DSH_OPS_REQUIRE_RUNTIME=1`会把跳过变成失败(例如在`npm run build:ptc`之前运行原生
worker套件)，这是最严格的形式：

```console
$ DSH_OPS_REQUIRE_RUNTIME=1 npm run verify
```

以其它平台为对象的套件(例如Windows ACL)会自行跳过，并在汇总行中写明原因。

Rust worker自身的barrier测试：

```console
$ cargo test --release --locked --manifest-path native/Cargo.toml
test result: ok. 1 passed; 0 failed
```

### Linux边界套件

有六个套件绕过宿主桥接层，直接驱动发布的worker，专测那些会被桥接层归一化掉的边界。
它们在`test/linux-*.test.mjs`，共用`test/lib/boundary.mjs`：

| 套件 | 主题 |
| --- | --- |
| `linux-paths` | 怪异与CJK文件名、名称/NUL长度上限、深度、符号链接拒绝 |
| `linux-args` | `offset`/`limit`边界、glob模式、正则安全性、上下文上限、分页是否诚实 |
| `linux-sandbox` | `read_only`、`write_roots`围栏、符号链接拒绝、特殊对象 |
| `linux-protocol` | 畸形帧、超大请求、重复调用、并发原子性 |
| `linux-attributes` | 内容/mtime/无残留、硬链接inode替换、`0444`、稀疏文件 |
| `linux-scope` | 平台闸门、provenance篡改与伪造、三层作用域、已stage摘要 |

它们被写成「Windows上绝不会把Linux专属检查报成通过」：`linux-attributes`整套
跳过，`linux-paths`与`linux-sandbox`就地守护其POSIX专属用例，其余三个与平台无关。
**已知未修缺陷是刻意不写断言的**，这样修好一个不会反而让闸门变红；每个套件的文件头都
列明了它留空的是哪一条。跨平台缺陷会带自己的套件，而不是塞进名字带linux的套件 ——
`inspect-hex`对应报告L2的hex行语义，`output-budget`对应L4的96 KiB响应上限，
`replace-concurrency`对应L14的更新锁，`file-metadata`对应L1/L9的元数据保留，
`grep-multiline`对应L6的跨行匹配。
仍需Windows宿主回答的问题见
[Windows验证清单](windows-verification.md)。

### 在Linux上回答「发布闭包」问题

`npm run verify:release`在上面的门禁之上再加发布闭合检查。它从`package.json`
推导声明的作用域，断言它与解析器的`PLATFORMS`完全一致，然后校验**本包实际
stage的**目标。在只构建Linux的机器上那就是`linux-x64`，而Windows的IPC闭包
会被明确报告为跳过，而不是被悄悄略过：

```console
$ npm run verify:release
…
dsh-ops test: 30 suite(s) passed in 15s
linux-x64: 3665672 bytes, sha256 327420ad…
Release closure OK: dsh-ops@0.3.1, linux-x64 worker (Bash IPC closure skipped: win32-x64 is not staged; DSH_OPS_REQUIRE_ALL_TARGETS=1 demands it).
```

`npm run check:ptc-runtime`回答的是更窄的问题 —— 已stage的运行时是否完好 ——
所以它在单平台构建上同样通过：

```console
$ npm run check:ptc-runtime
linux-x64: 3665672 bytes, sha256 327420ad…
Validated 1 native runtime(s); no install-time scripts or permission changes.
```

不带参数的`node bin/native-runtime.mjs check`仍然要求**每个**已声明平台都在场，
因为那是发布装配脚本在发布之前要问的问题。组装跨平台发布版、希望缺平台即失败时，
设`DSH_OPS_REQUIRE_ALL_TARGETS=1`。

## 5. 安装进profile

`npx dsh-ops@latest install`是文档里的Windows路径，依赖一个Windows-only的npm
tarball。在Linux上，请通过DSH自己的插件管理器从检出目录安装，它会转发给pnpm：

```console
$ dsh plugin --profile <profile> add /absolute/path/to/dsh-ops
```

要安装别处已经建好的构建，先打包(`files`列表包含`runtime/`，因此已staged的
worker会随tarball一起走)：

```console
$ npm pack
$ dsh plugin --profile <profile> add ./dsh-ops-0.3.1.tgz
```

确认宿主到底合成了什么：

```console
$ dsh --profile <profile> --dump-config
```

## 配置shell通道

Linux上`ops_bash`开箱可用：`shell`组件不随包提供shell，而是解析发行版自带的
bash(`config.bashPath` → `PATH` → `/bin/bash`、`/usr/bin/bash`、`/usr/local/bin/bash`)；
受限模式必须由宿主沙箱落实约束，沙箱无法约束时拒绝执行，绝不无约束运行。

要使用另一个bash，在模式行显式指定：

```yaml
- id: dsh-ops-mode-standard
  config:
    bashPath: /usr/bin/bash
```

> Linux上`allowSystemShellFallback`不起作用：宿主bash本身就是这一档。配置的
> `bashPath`是权威的：它胜过`PATH`与常见安装位置。

## 故障排查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `Unsupported runtime target linux-x64` | 该构建的`PLATFORMS`列表早于Linux支持 | 换用列出`linux-x64`的版本，或用已支持的检出构建 |
| 编译成功后`build:ptc`报`Error: Unsupported target` | stage步骤拒绝了该target | 同上；编译本身没有问题 |
| `npm error code EBADPLATFORM` | 已发布的tarball声明`os: ["win32"]` | 从检出目录(或`npm pack`)经`dsh plugin`安装 |
| file工具无声消失、没有任何报错 | `resolveWorker()`抛错后组件降级，而`required`缺省为`false` | 给`dsh-ops/mode-standard`行设`required: true`，让它变响 |
| `preflight`阶段报`Bad file descriptor (os error 9)` | 审计库或原子替换对cap-std在Linux上以`O_PATH`打开的目录句柄执行`fsync`，内核拒绝 | 已在`native/src/lib.rs`修复；用`npm run build:ptc`重建 |
| 被拒命令报成普通失败而非`POLICY_DENIED` | 宿主提供的英文拒绝签名去匹配被本地化的libc消息 | bash通道已固定`LC_MESSAGES=C`；旧构建在非英文宿主上会命中此问题 |

## 为什么要本地构建

npm包只发Windows x64载荷。因此Linux部署没有可回退的已下载worker，而插件的运行时
解析在设计上就是安装相对的：它不会静默地从无关位置捡一个二进制来用。从检出目录构建是
受支持的路径，而它产出的每一件产物在运行前都会经过摘要校验。
