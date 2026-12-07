# CI排错说明

`ci.yml`里的每一个job都是合并门禁，`release.yml`拒绝从未经验证的commit或被移动过的tag发布。所以一条红检查**一定**对应某种东西：缺陷、缺工具链、环境问题，或者在跑完之前被取消。本页是自查路径——先做60秒定位，再按日志关键字跳到对应小节。

英文版本：[ci-troubleshooting.md](ci-troubleshooting.md)。

## 0. 60秒定位

```console
gh pr checks <pr>                                        # 哪一项红、对应 job URL
gh pr view <pr> --json mergeStateStatus,reviewDecision    # 这里的 BLOCKED 是「待审核」，不是 CI 红
gh run view <run-id> --json event,conclusion,jobs --jq '.jobs[] | .name + " => " + .conclusion'
gh run view <run-id> --log-failed                         # 失败 step 的日志
```

读堆栈之前先确认四件事：

1. **什么事件触发的？** `pull_request`、`push`、`workflow_dispatch`、`merge_group`、`dynamic`。分支上的`workflow_dispatch`是dry run；fork PR的第一次run可能停在`action_required`(见 §2.1)。
2. **是不是被取消了？** `conclusion: cancelled`表示有更新的push顶掉了这次run(PR上的`concurrency.cancel-in-progress`)。被取消run的红聚合不是缺陷信号——重跑即可。但如果取消前某个阻塞job已经真失败，那部分要看。
3. **是job红还是run红？** `gh run view <run-id> --json jobs`指出哪个job失败。在`ci.yml`里run级红只会是`CI required`判到了某个job失败。
4. **是门禁还是发布链路？** `ci.yml`与`release.yml`互相独立；tag run只会在`v*` tag(或手动dispatch)出现。

如果`gh run view --log-failed`报`stream error`或漏掉失败行(大step会出现)，直接下完整日志包：

```console
gh api repos/T-Auto/dsh-ops/actions/runs/<run-id>/logs > run.zip && unzip -o run.zip -d run-logs
# 或单个 job：
gh api repos/T-Auto/dsh-ops/actions/jobs/<job-id>/logs
```

## 1. 索引：日志行 → 小节

| 看到什么 | 去哪看 |
| --- | --- |
| 0个job、红叉、`action_required` | §2.1 fork审批 |
| job显示`cancelled` | §2.2被顶掉的run |
| `npm ci` / `rustup` / cache期间`ENOTFOUND`、`ECONNRESET`、registry报错 | §2.3网络 |
| `No space left on device` | §2.4磁盘 |
| `check-workflows: N of M check(s) failed` | §3.1 workflow-lint |
| `check-file-size: … FAIL` | §3.2 source-size |
| `rustfmt` diff / `warning: … clippy` / `error: could not compile` | §3.3 rust-lint |
| `verify-gate`里`step failed (…): <step>` | §3.4门禁步骤 |
| `--- <suite> exited 1` | §3.4.7某个套件失败 |
| `--- <suite> skipped while DSH_OPS_REQUIRE_RUNTIME=1` | §3.4.3不允许的skip |
| `suites skipped that must not skip on <target>` | §3.4.4 skip策略 |
| `the runner discovered N suite(s); M test file(s) are on disk` | §3.4.2套件清单 |
| `manifest checks: expected at least 59` | §3.4.5 manifest |
| `no suite summary line` | §3.4.6 runner死掉/超时 |
| `grep -Eq 'statically linked'`失败 | §3.4.8 musl |
| `native-runtime check`报错 | §3.4.9运行时闭包 |
| `niu: line 1: … Permission denied` | §3.5.1 Niubash执行 |
| `Pinned Bash is unavailable` / `DSH_OPS_TEST_BASH` | §3.5.2 Bash载荷 |
| `EPERM … .tgz.modes-…`重命名 | §3.5.4 EPERM |
| `no FSEvents event … within 30s` | §3.6 macOS |
| Node 22.19上`spawnSync … ETIMEDOUT` | §3.7 node floor |
| `tools-trial: N tool(s) failed` / `tools-trial-report.md` | §3.8 tools trial |
| `CI required`打印出非`success`的job | §3.9聚合 |
| `tag vX does not match the package version` | §4.2 |
| `tag … points at …, but this run builds …` | §4.3 tag被移动 |
| `no successful 'CI required' check` | §4.4 commit未验证 |
| `check-release` / receipt / `SHA256SUMS`不匹配 | §4.5发布闭包 |
| `Publish the GitHub Release`显示skipped | §4.6不是tag / dry run |
| `gh release upload`缺资产报错 | §4.7只追加发布 |

## 2. 任何job开始之前

### 2.1 fork PR：红叉但0个job

fork PR的第一次run需要维护者批准(`conclusion: action_required`)。有些fork run完全不启动，被记为`failure`但**没有任何job**、没有annotation——这是fork审批/权限门，**不是**贡献者的代码问题。不要让贡献者「修CI」，批准即可：

```console
gh api -X POST repos/T-Auto/dsh-ops/actions/runs/<run-id>/approve
```

同样的机制也解释了「PR head早于当前`ci.yml`」的情况：`pull_request`事件读的是PR自己的workflow文件，旧分支跑的是旧workflow(或什么都不跑)。请对方rebase。

### 2.2被取消的run

`ci.yml`用`concurrency: cross-platform-${{ github.ref }}`，`cancel-in-progress: ${{ github.event_name == 'pull_request' }}`。新push会取消上一条PR run。被取消的job不是缺陷证据——重跑。只有在取消**之前**阻塞job已经真失败时才需要读它。

### 2.3网络、registry与缓存

如果只有这一步失败、重跑就绿，按环境问题处理：

- `npm ci` — `ENOTFOUND`、`ECONNRESET`、`EAI_AGAIN`、registry 5xx；workflow用`--ignore-scripts --registry=https://registry.npmjs.org`。
- `rustup toolchain install`(由`.github/actions/setup`执行)— 工具链下载失败。
- `actions/cache` — restore/save的告警不致命，save失败不会让job红。
- `actions/upload-artifact` — `Failed to CreateArtifact: … ENOTFOUND`是GitHub侧DNS抖动，不是action版本问题；重跑即可(235次里只出现过1次)。
- 发布门禁里的`gh api` / `git ls-remote` — 5xx或DNS失败会让gate红；重新dispatch。

### 2.4磁盘

托管runner约14 GB。Windows腿要装固定的Bash载荷(411 MB)与Niubash载荷；`cargo test`或`npm ci`期间`No space left on device`，通常是「恢复出来的旧的大cargo缓存 + 载荷下载」叠加。缓存只存依赖(见`docs/ci.md`)；删缓存条目或改动key的某个哈希输入(`Cargo.lock`、`rust-toolchain.toml`、`.github/actions/setup/action.yml`)，产品代码无需改动。

## 3. 逐个门禁的错误字典

### 3.1 `workflow-lint` — `scripts/check-workflows.mjs`

每条失败都是结构不变量，不是测试。消息本身说明了要改哪里；改workflow或lint常量，绝不改断言本身。

| 消息片段 | 含义 | 处理 |
| --- | --- | --- |
| `every job is classified in EXPECTED_BLOCKING / EXPECTED_NON_BLOCKING` | `ci.yml`加了job但没分类 | 把id加进`scripts/check-workflows.mjs`的`EXPECTED_BLOCKING`和`ci-required`的`needs` |
| `"CI required" waits on exactly the blocking jobs` | `needs`与常量不一致 | 改`needs` |
| `"CI required" reads every result from toJSON(needs)` / `fails unless every result is "success"` / `never interpolates a result` | 判定步骤被改回手写名单、被弱化，或把`needs.<job>.result`直接插进脚本 | 恢复`NEEDS: ${{ toJSON(needs) }}`环境变量与`jq -e 'all(.[]; .result == "success")'`判定 |
| `validate covers exactly the four shipped targets` / `every validate leg bounds its own runtime` / `hands its matrix target to the gate` | 矩阵少了某个平台腿、腿丢了`timeout`，或gate不再收到`--target`(错误的runner不会被拒绝) | 恢复该腿或`--target ${{ matrix.target }}`参数 |
| `the Linux leg tests the musl worker that is published` | 删掉了`worker_target`，suite只测glibc构建 | 恢复`worker_target: x86_64-unknown-linux-musl` |
| `clippy covers the Linux, Windows and macOS code paths` | clippy步骤少了某个`--target` | 恢复；否则`cfg(windows)` / `cfg(target_os = "macos")`后的代码永远不会被lint |
| `native/rust-toolchain.toml pins a channel` / `installs Rust through the setup action, not rustup directly` / `does not pin a cargo version by hand` / `reads the Rust channel from native/rust-toolchain.toml and never spells the version` | workflow或setup action写死了Rust版本，而不是从toml读取 | 通过`uses: ./.github/actions/setup`安装；版本只改`native/rust-toolchain.toml` |
| `.github/actions/setup/action.yml: …`(缓存) | 缓存在push以外的事件上保存、丢了job/系统/架构作用域、保存步骤与只恢复步骤不一致、工具链哈希移出了key的固定前缀，或开始存工作区产物 / `ops-*`、`dsh-ops-*`之外的本地crate | 恢复消息里点名的属性；它们保证PR不会挤掉`main`的缓存、一个job的缓存不会被另一个job取到 |
| `no blocking job sets continue-on-error` | 有门禁「退出」了 | 去掉`continue-on-error`；只有测量类job才应移到`benchmark-gates.yml` |
| `"CI required" runs even when a dependency fails` | 丢了`if: always()` | 加回来 |
| `release.yml: refuses a tag that was force-moved …` / `requires a green CI required check` / `runs the same verify-gate` / `checks the release closure` / `publishing is append-only` | 发布守卫被删除或改名 | 按名字找回step；删掉这些守卫只有lint会发现 |
| `release.yml: the gate may read the tagged commit's check runs` | 丢了`checks: read` | 恢复job权限 |
| `benchmark-gates.yml: carries the bench smoke` / `schedules the measurement monthly` | 测量job位置或schedule被改 | 放回`benchmark-gates.yml`；它不能回到`ci.yml` |
| `does not ask for write-all` / `does not use pull_request_target` | 安全不变量 | 去掉；越权workflow应重设计，而不是豁免 |

### 3.2 `source-size` — `scripts/check-file-size.mjs`

某个被git跟踪的代码文件超过1000行。拆模块(仓库里已有`src/shells/`、`scripts/lib/build/`、`bench/lib/fixtures/`的先例)。不要提上限、不要加排除。本地`node scripts/check-file-size.mjs`会列出文件。

### 3.3 `rust-lint` — 格式与clippy

工具链由`native/rust-toolchain.toml`(1.97.1，含rustfmt/clippy)钉住。本地必须用同一个：

```console
cargo +1.97.1 fmt --all --manifest-path native/Cargo.toml            # 修复
cargo +1.97.1 fmt --all --check --manifest-path native/Cargo.toml    # 校验（CI 跑的就是这条）
rustup target add x86_64-pc-windows-msvc aarch64-apple-darwin
cargo +1.97.1 clippy --workspace --all-targets --locked --manifest-path native/Cargo.toml \
  --target x86_64-unknown-linux-gnu --target x86_64-pc-windows-msvc --target aarch64-apple-darwin -- -D warnings
```

clippy对三个系统族都要跑：`#![cfg(windows)]`与`cfg(target_os = "macos")`后面的代码在Linux上编译为空。`--target`只做类型检查，不需要链接器或异构宿主。

- `cargo fmt`失败：永远用钉住的工具链跑formatter，不要手改格式。不同rustfmt版本结果可能不同，这正是版本只写在一处的原因。
- `clippy`失败：`-D warnings`把每条lint变成错误。本地复现后，要么按建议改(`cargo clippy --fix`)，要么在**该处**用注释说明并只静音那一条lint。不要加crate级`#![allow(...)]`。
- 新的Rust版本会引入新lint；版本被钉住，所以lint集合只有在改`native/rust-toolchain.toml`时才会变——那应该在单独PR里做。

### 3.4功能门禁(`validate`的四条腿与`node-floor`)

它们跑同一个入口：

```console
node scripts/verify-gate.mjs --skip-install --target <platform>
# Linux 腿另加 --worker-target x86_64-unknown-linux-musl
```

`--target`必须等于宿主(`<platform>-<arch>`)，所以标签错误的runner会让gate失败，而不是报告另一个平台的结果。`--worker-target`在`build:ptc`之后构建该triple并覆盖staged的宿主worker，因此所有经由`runtime/<platform>/`解析worker的suite测的都是发布的musl二进制；直接取`native/target/release`的suite仍使用glibc构建。

顺序是：`node --version`、`cargo --version`、`npm run build`(tsc)、`cargo test --workspace --locked`、`npm run build:ptc`、`npm run stage:niubash`、(Windows)legacy MSYS fixture + `npm run build:bash-ipc`、`npm run validate:manifest`、`npm run verify`(全部套件)、`native-runtime check`、`npm pack`、解包、对包内再check。失败会打印`step failed (<code>): <step>`和summary；之后6条断言专门抓「静默失败」。

#### 3.4.1 `step failed (101): native worker unit tests`

`cargo test --workspace --locked`失败。这是Rust单测/集成测试，读`---- <test> stdout ----`。本地：

```console
cargo +1.97.1 test --workspace --locked --manifest-path native/Cargo.toml
cargo +1.97.1 test --workspace --locked --manifest-path native/Cargo.toml <filter> -- --nocapture
```

macOS专属测试(`ops-mac-index`、FSEvents、ACL clone路径)与Windows专属测试(`windows-metadata`、UNC)在Linux上复现不了。如果失败的是托管runner上的计时测试，先看 §5再改代码。

#### 3.4.2 `the runner discovered N suite(s); M test file(s) are on disk`

每个`test/*.test.mjs`都必须被收集。常见原因：套件文件改名但旧名仍被引用；套件在打印汇总行前崩溃；平台门槛写成了「发现过滤」而不是skip。本地数一下即可：

```console
ls test/*.test.mjs | wc -l
DSH_HOME=$(mktemp -d) node test/run.mjs        # 打印 "N suite(s) passed, M skipped"
```

#### 3.4.3 `--- <suite> skipped while DSH_OPS_REQUIRE_RUNTIME=1`

POSIX上门禁设置了`DSH_OPS_REQUIRE_RUNTIME=1`，套件说「这台机器答不了」就变成失败。典型原因：

- 原生worker没构建/没stage —— 先`npm run build:ptc`(门禁自己会跑；若这里失败说明前一步worker构建已失败)；
- `niubash-consumer` / `niubash-payload-integration`因缺`DSH_OPS_NIUBASH_ARCHIVE`而skip —— 门禁会自己stage冻结归档，所以skip说明`stage complete frozen Niubash payload`失败了；
- Windows上没设`DSH_OPS_TEST_BASH`且legacy MSYS fixture provision失败；
- `mount`因没有可解析的原生worker而skip(POSIX只在这种情况允许`mount` skip；其它原因跳过会同时触发下面的skip策略)。

允许跳过集合在`scripts/verify-gate.mjs`：

- POSIX(`linux-x64`、`darwin-arm64`、`darwin-x64`)：`mount`、`result-storage-cache-prep`、`windows-security`、`niubash-consumer`、`niubash-security-host`，加上可选外部checkout的`tui-host`、`tui-native`(`DSH_OPS_ALLOW_SKIPS`)。
- Windows(`win32-x64`)：`file-metadata`、`linux-attributes`、`linux-shell`，以及同一组外部套件。

其它任何skip都是缺陷——这是设计。不要为了转绿往集合里加名字：skip不是通过。

#### 3.4.4 `suites skipped that must not skip on <target>`

同一条策略，按名字报出来：某套件跳出了平台允许集。修套件(或它需要的环境)，不要在没有说明的同一PR里放宽集合。

#### 3.4.5 `manifest checks: expected at least 59, got none`

`npm run validate:manifest`失败或打印的检查数低于下限。下限是下限、不是当前计数。读`manifest contract`步骤输出；validator崩掉时什么都不会打印。

#### 3.4.6 `no suite summary line; the runner did not finish`

runner死了(OOM、测试外的panic、子进程死掉)。看`full suite verification`输出末尾。如果是deadline，会打印`--- <suite> exceeded the <N>s suite deadline`，直接判失败、不重试；检查挂死或资源争用，不要靠调大超时掩盖。

#### 3.4.7 `--- <suite> exited 1`

套件本身失败。每个套件会打印`FAIL <检查名>`与断言；读了之后本地复现：

```console
DSH_HOME=$(mktemp -d) node test/run.mjs <filter>
```

`DSH_HOME`必须是新的临时目录，否则harness拒绝运行。

#### 3.4.8 `file runtime/linux-x64/dsh-ops-worker | grep -Eq 'statically linked|static-pie linked'`

Linux worker不是musl静态二进制。前一步(`build-ptc --target x86_64-unknown-linux-musl`)必须执行；`gnu`构建或缺target会产出带GLIBC下限的动态二进制，在更老的宿主上会坏。

#### 3.4.9 `native-runtime check` —— staged或packed运行时闭包

`runtime/<target>/`或包内`runtime/`缺worker、架构不对，或丢了`provenance.json`收据。检查构建产物：

```console
node bin/native-runtime.mjs check --platform linux-x64
ls runtime/linux-x64/
tar -tzf dist/*.tgz | grep '^package/runtime/' | head
```

### 3.5 Windows专属

#### 3.5.1 `niu: line 1: … Permission denied`

Niubash载荷无法执行被指定的文件。已知的真实缺陷在相关issue里跟踪；重复出现就是产品缺陷，不是runner问题。先收集套件打印的完整`replace`/`bash` stderr(命令与退出码)，再开issue。

#### 3.5.2 `Pinned Bash is unavailable. Run dsh-ops bash-runtime install, or set DSH_OPS_TEST_BASH …`

固定的legacy Bash载荷不在`node_modules/@dsh-ops/bash-win32-x64`(由`npm ci`安装)，且没有显式`DSH_OPS_TEST_BASH`。发布门禁会显式provision；CI腿依赖`npm ci`。检查`npm ci`是否按`--ignore-scripts`跑过(它仍会安装该载荷包)、以及平台过滤步骤没有把它删掉。

#### 3.5.3 `UNC directory regression`

该步骤挂载`\\localhost\C$\dsh-ops-unc`并跑`--ignored`的Rust测试。它依赖托管Windows镜像暴露管理共享；镜像变更可能让它以mount错误失败。mount错误按镜像漂移上报，断言失败按`ops-search`真实缺陷处理。

#### 3.5.4 `EPERM: operation not permitted, rename '….tgz.modes-…' -> '….tgz'`

tar模式修复会把兄弟文件rename覆盖打包后的tarball；Windows上可能有人(杀软、未退出的`npm pack`子进程)持有句柄。它是环境相关的：先重跑该job，看同一commit是否再次失败。**第二次仍失败**就按打包路径缺陷处理，不要当flake。

### 3.6 macOS专属

- `no FSEvents event for … within 30s` —— `native/crates/ops-mac-index/src/fsevents_tests.rs`里的投递上界。它是**有界等待**，不是延迟断言；忙碌的托管runner上投递可能晚十几秒。如果反复触发，应按stream代码缺陷处理，而不是继续调大上界。
- `macos-15-intel`腿更慢(中位 ~494 s，p99 ~1292 s)，30分钟job超时就是为它留的；不要用「减少工作量」来让慢run变绿。
- 大小写不敏感文件系统：同一目录里创建`Foo`与`foo`的测试在这里行为不同，用可区分的名字。

### 3.7 `node-floor`

在声明的Node下限(22.19)上跑同一个门禁，单宿主。只在22.19复现的失败是真实的支持边界问题(用了高于下限的API)。Windows + 22.19的三个npm-pack套件失败跟踪在 #774 —— 在该问题解决前不要把Windows腿加回来。

### 3.8 `tools-trial`

`node scripts/tools-trial.mjs`在临时`DSH_HOME`下启动真实宿主并调用每个已发布工具。`FAIL`就是工具坏了：修掉或回滚破坏它的改动。带原因的`skipped`不是失败(这个build还没发布的工具)，报告会以`tools-trial-report`上传。本地复现：先`npm run build`、`npm run build:ptc`，再跑该脚本。

### 3.9 `CI required`

聚合job会逐行打印每个阻塞job的结果。这里红说明某一行不是`success`，没有别的失败要查。如果每行都是`success`而聚合仍红，是workflow接线坏了(见 §3.1的`needs`/失败循环断言)。某job因run被取消而`skipped`，重跑即可。

### 3.10 bench smoke(`benchmark-gates.yml`)

它是测量，永远不是合并门禁：只按dispatch与每月schedule跑，红也不挡任何东西。失败时证据在`benchmark-gates.json` / `bench-smoke-*-report`。它只断言确定性结果(corpus能建能删、同一worker两次回答一致、每个查询落在`MATCH`或声明的`EXPECTED_*`)，从不断言时长。不要把它的耗时变成门禁——共享runner的时序就是噪音。

## 4. 发布链路(`release.yml`)

### 4.1它根本没跑

`release.yml`只对`v*` tag的`push`或手动dispatch运行。分支push、PR永远不会发布。

### 4.2 `tag <name> does not match the package version v<version>`

tag与`package.json`不一致。在PR里改版本、合并，然后给合并commit打tag——绝不要移动tag。

### 4.3 `tag <name> points at <commit>, but this run builds <commit>`

tag在run排队后被force-move了(或dispatch的ref不是tag的commit)。发布不可变，因此拒绝。发新版本。如果tag确实指向本次构建的commit，重新dispatch同一tag来补齐中断的发布——它只追加缺失资产。

### 4.4 `the tagged commit <sha> has no successful 'CI required' check`

发布门禁要求tag commit的`CI required`为`success`。原因：commit直推main没跑CI；跑失败；check超出保留期；check名变了。让commit走PR过CI，或选对commit——不要绕过这个守卫。

### 4.5 `check-release` / receipt / `SHA256SUMS`失败

门禁会校验：四个目标齐全；每个`provenance.json`收据与staged字节一致；Windows IPC二进制与源码摘要一致；manifest与runtime白名单一致。按它指出的目标/收据排查：

```console
node bin/check-release.mjs
ls runtime/*/provenance.json
```

部分artifact下载、过期收据(重建了worker但没重新stage)、缺目标，都会在这里失败而不是发出去。

### 4.6 `Publish the GitHub Release`显示skipped

`publish`只在`github.ref_type == 'tag'`时运行。在分支(包括`main`)上dispatch就是dry run：构建、门禁、打包，然后停住——这是推荐的演练方式。

### 4.7 `publish`因缺资产/已存在资产失败

发布是「只追加」：已有Release只接收缺失的资产。同名资产已存在且字节不同时不会替换(没有`--clobber`)——请升版本。如果确实是文件缺失导致上传失败，重新dispatch同一tag与commit。

### 4.8 npm没有被发布

这是设计。`npm publish`需要本仓库不授予Actions的`NPM_TOKEN`；见 [release-process.md](release-process.md)。

## 5. 噪音还是缺陷？

- **被取消** → 噪音，重跑。
- **fork审批 / 0-job失败** → 不是代码，批准。
- **网络 / DNS / registry** → 只有这一步失败且重跑绿时算噪音；同一步反复出现就开issue。
- **托管runner上的计时测试** → 看同一commit在其它平台(Intel vs arm64、Windows vs Linux)是否绿、断言是否有有界等待。如果只是等待时间不够，那是**该宿主**的上界太紧——在修复里说明，不要改成重试循环来掩盖真实的stream缺陷。
- **flake还是缺陷** → 同一commit跑两次。同一job第二次仍红 = 缺陷；同commit重跑变绿 = flake候选：带上两个run id记录，让下一个人能判断比例。
- **runner镜像漂移**(同一commit，某个平台因镜像/工具假设失败)→ 从日志记下镜像版本(`ImageOS`、`ImageVersion`)，再调整步骤。

噪音可以重跑，**但重跑不是缺陷的修复**：门禁翻转前30天的审计里20次重跑，没有一次把真实失败变成绿。

## 6. 本地复现

```console
npm ci --ignore-scripts --registry=https://registry.npmjs.org
npm run build                                            # tsc + 资源
npm run build:ptc                                        # 原生 worker（多数套件需要）
cargo +1.97.1 test --workspace --locked --manifest-path native/Cargo.toml
node scripts/check-workflows.mjs                          # workflow lint
node scripts/check-file-size.mjs                          # 1000 行门禁
node scripts/tools-trial.mjs                              # 工具试用
node test/run.mjs <filter>                                # 单个/少量套件
DSH_HOME=$(mktemp -d) node scripts/verify-gate.mjs --skip-install   # 完整门禁
node scripts/apply-ruleset.mjs                            # admin：规则集 dry run（永不在 CI 跑）
```

Windows上`DSH_OPS_TEST_BASH`指向校验过的固定`bash.exe`(门禁会provision)，`DSH_OPS_TEST_NIUBASH`指向staged的`niu.exe`。CI会设`DSH_OPS_SUITE_TIMEOUT_MS`(各平台均为300 s)；`DSH_HOME`必须是临时目录。`DSH_OPS_TEST_JOBS`可覆盖有界工作池的并发数(默认宿主可用并行度，`1`为串行)。每套完成后整块打印输出与耗时，末尾列出最慢的十套；仅`niubash-consumer`因prepack重建共享`lib/`而在并行池结束后独占运行；其他Niubash套件在各自临时home中准备独立副本，不再修改共享源inode，可安全并行。

## 7. 不要做

- **不要**为了转绿移动或删除已发布的tag；发新版本。
- **不要**给发布步骤加`--clobber`。
- **不要**删除或削弱skip断言来让门禁变绿；补齐运行时或修套件。
- **不要**在没有说明和测试的情况下放宽`ALLOWED_SKIPS`或`EXPECTED_NON_BLOCKING`。
- **不要**用调大job超时掩盖挂死、或用调大套件deadline掩盖慢测试。
- **不要**用重试通过确定性失败；deadline失败也不重试。
- **不要**把修复直接push到`main`；发布门禁检查的`CI required`就在那条路径上。

## 8. 已知问题登记

| 症状 | Issue | 状态 |
| --- | --- | --- |
| `linux-protocol`的 "concurrent replaces of one file are atomic" 在macOS无关run中偶发失败 | #163 / #168 | 未关闭；真实原生并发窗口，需要stress复现 |
| Windows + Node 22.19下三个npm-pack套件失败(`ETIMEDOUT`、`EPERM` rename) | #774 | 未关闭；修复前`node-floor`保持单宿主 |
| `replay_from_a_persisted_id_reports_a_new_file`打不满FSEvents投递上界 | #775 | 已缓解(30 s上界)；根因未关 |
| fork PR run红但0个job | #150 / 本页 §2.1 | 不是缺陷；审批流程 |
| `Release`曾是`disabled_manually`、tag被force-move | #767 | 已修复；发布已不可变 |

## 9. 新增门禁时

在**同一个PR** 里给本页加一节：它断言什么、人看到的原始日志行、本地复现命令、触发时怎么办。没有登记的門禁，第一次红一定会被从零开始debug。
