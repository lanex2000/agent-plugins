# ops-win-index依赖评审

`native/crates/ops-win-index`是 #584设计的Windows平台数据源。它的crate根是
`#![cfg(windows)]`，全部依赖位于`[target.'cfg(windows)'.dependencies]`，因此Linux/macOS
构建只编译空库、构建期不解析任何Windows包。lockfile仍会记录Windows目标包(Cargo锁定所有
目标)，所以workspace的`--locked`检查同样覆盖它们。

本文是该crate的依赖台账：直接依赖给出精确版本与crates.io发布时间(2026-11-04 UTC+08依据
crates.io API核对)，传递依赖由lockfile固定。完整许可证正文见
[`licenses/windows-index/THIRD-PARTY-NOTICES.txt`](../licenses/windows-index/THIRD-PARTY-NOTICES.txt)。

## 直接依赖(2个)

| crate | 精确版本 | 发布时间(UTC) | 许可证 | 用途 |
| --- | --- | --- | --- | --- |
| `usn-journal-rs` | `=0.5.0` | 2026-10-13 | MIT | 为W1的MFT冷枚举提供`FSCTL_ENUM_USN_DATA`安全封装，W2起提供USN变更日志封装；它自己的Win32 unsafe收敛在其crate内。运行期需要Administrator权限，未提权即按文档回退。MSRV 1.88，与本crate地板相同。 |
| `windows-sys` | `=0.61.2` | 2025-10-06 | MIT OR Apache-2.0 | W4的硬链接枚举：`FindFirstFileNameW`、`FindNextFileNameW`、`FindClose`与`GetLastError`，features为`Win32_Foundation` + `Win32_Storage_FileSystem`。该包此前已通过workspace其它Windows crate进入`native/Cargo.lock`，本片不新增包，只新增直接依赖边。MSRV 1.71。 |

两个依赖都必须target-gate：`usn-journal-rs`自身包含`#[cfg(not(windows))] compile_error!`，
而`windows-sys`必须保持在workspace唯一的0.61线上；二者都不得出现在`ops-index`或其它
平台无关crate。

### 本crate唯一的unsafe边界(W4)

W4之前本crate是`#![forbid(unsafe_code)]`。`FindFirstFileNameW`/`FindNextFileNameW`在已锁定的
crate中没有安全封装，因此W4只开一个边界：

- crate根全局deny `unsafe_code`，同时deny `unsafe_op_in_unsafe_fn`；
- `#[allow(unsafe_code)]`只加在`winfs`模块上；
- `src/winfs/links.rs`的每个unsafe块都有`SAFETY:`说明，搜索句柄由drop guard恰好关闭一次。

这样Windows FFI面可以在一处审查，同时不放松crate的其余部分。

## Windows目标实际解析的传递依赖

这些包不是本crate编写的，来自`usn-journal-rs`及其Windows bindings。版本取自
`native/Cargo.lock`，许可证字段取自解包后的crate源码，不做推测。

| 包 | 版本 | 发布时间(UTC) | 许可证 | 作用 |
| --- | --- | --- | --- | --- |
| `foldhash` | 0.2.0 | 2025-08-23 | Zlib | `lru`内部哈希表的哈希实现 |
| `log` | 0.4.34 | 2026-08-22 | MIT OR Apache-2.0 | `usn-journal-rs`使用的日志门面 |
| `lru` | 0.18.5 | 2026-09-23 | MIT | 实时路径解析器的目录缓存 |
| `syn` | 2.0.119 | 2026-07-15 | MIT OR Apache-2.0 | 下列派生宏的proc-macro解析器 |
| `thiserror` | 2.0.21 | 2026-09-23 | MIT OR Apache-2.0 | `usn-journal-rs`使用的错误派生 |
| `thiserror-impl` | 2.0.21 | 2026-09-23 | MIT OR Apache-2.0 | `thiserror`的派生实现 |
| `windows` | 0.62.2 | 2025-10-06 | MIT OR Apache-2.0 | `usn-journal-rs`使用的Win32 bindings |
| `windows-collections` | 0.3.2 | 2025-10-06 | MIT OR Apache-2.0 | `windows` bindings的集合类型 |
| `windows-core` | 0.62.2 | 2025-10-06 | MIT OR Apache-2.0 | `windows`的核心trait与句柄 |
| `windows-future` | 0.3.2 | 2025-10-06 | MIT OR Apache-2.0 | `windows` bindings的异步支撑 |
| `windows-implement` | 0.60.2 | 2025-10-06 | MIT OR Apache-2.0 | `windows`的派生支持 |
| `windows-interface` | 0.59.3 | 2025-10-06 | MIT OR Apache-2.0 | `windows`的接口宏 |
| `windows-numerics` | 0.3.1 | 2025-10-06 | MIT OR Apache-2.0 | `windows`的数值类型 |
| `windows-result` | 0.4.1 | 2025-10-06 | MIT OR Apache-2.0 | `windows`的结果与错误类型 |
| `windows-strings` | 0.5.1 | 2025-10-06 | MIT OR Apache-2.0 | `windows` bindings的字符串类型 |
| `windows-threading` | 0.2.1 | 2025-10-06 | MIT OR Apache-2.0 | `windows`的线程辅助 |

`log`特意固定在0.4.34(2026-08-22)：准备本切片时最新解析结果是0.4.35(2026-10-30)，
发布不足七天，因此lockfile保留旧版本，与文档解析依赖评审采用同一纪律。上表所有版本在
2026-11-04 UTC+08均已发布满七天，且无yanked版本。

本切片之前已存在于`native/Cargo.lock`的包(`proc-macro2`、`quote`、`unicode-ident`、
`windows-link`、`windows-targets`、`windows-sys` 0.61)由引入它们的crate记录；本切片不新增
它们的大版本副本。

## MSRV、安全与平台边界

- `usn-journal-rs` 0.5.0及所有新入lock的包声明的`rust-version`都不高于1.88(workspace
 地板)。CI使用1.97.1并以`--locked`构建。
- Win32面收敛在`usn-journal-rs`内；`ops-win-index`只调用其安全API，源码不出现裸`windows`
 类型，因此保持`#![forbid(unsafe_code)]`。
- `windows` 0.62与workspace既有的`windows-sys` 0.61并存，只影响Windows编译时间与lock
 体积；Linux/macOS构建两者都不编译。
- W1不支持ReFS：128位file id无法放入`ops_index::FileKey`的64位file半区，遇到扩展id
 时切片返回`Unsupported`。
- 运行期权限：打开卷句柄需要Administrator。未提权时source报`Unsupported`，调用方回退自己的
 遍历；不伪造错误。