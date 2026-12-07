# Windows安全回归覆盖

本文逐项记录PR #128(head d37f9e88c85dfa69f0ca48e1e0244d8fd5c58ca4)的有效增量；不把历史测量当作当前结果。英文：[windows-security-regressions.md](windows-security-regressions.md)。

| 历史项 | 当前断言 |
| --- | --- |
| W1a/b显式、继承、deny DACL | 现有file-operations对写入、编辑、replace、copy比较完整SDDL，包含protected/deny夹具；不重复移植较弱的用户名/子串断言。 |
| W1c同用户owner/group、时间 | 现有file-metadata比较完整SDDL和mtime；不同所有者、双账户验收仍需手工。 |
| W1d READONLY replace | windows-security精确断言ACCESS_DENIED、结构化phase/effectState/retry指引、原字节、READONLY属性、完整owner/group/DACL SDDL均不变且目录无残留；仅清理时重置只读位。 |
| W1e FileShare.None | 子进程仅在获取独占句柄后输出READY；replace必须返回结构化IO_ERROR且无残留。正常释放并等待子进程退出后检查原字节。另一个允许读取但不共享DELETE的句柄用例必须到达原子发布失败：断言ACCESS_DENIED和发布阶段消息，释放句柄前后均检查原字节、SDDL不变且无staging残片。 |
| W1g无争用/争用更新 | 预先持有准确sidecar的字节范围锁，确定性强制REVISION_CONFLICT；释放后真实replace只更改一项并删除sidecar。现有replace-concurrency/lock-sidecar和Rust单测覆盖协作写者。 |
| W1h读取兼容性 | 已确认持有sidecar锁时真实inspect、普通文件和目录读取均成功。证明离目标锁不阻碍读取，不声称连续观测生产写者整个发布窗口；不采用概率性大文件读取竞态。 |
| W1f ADS | 现有file-operations对write/copy断言METADATA_UNSUPPORTED闭锁拒绝及流字节保留；新增套件不覆盖跨用户所有权、远端文件系统和所有ADS/replace组合。 |

构建后运行：

```console
node test/run.mjs windows-security file-metadata file-operations lock-sidecar replace-concurrency
```

runner在所有平台发现新增套件；非Windows明确exit 77，verify-gate在允许skip集合与strict runner环境中仅加入此准确平台例外。Windows不允许新增套件skip，缺worker也不可被当作通过；不重试操作失败或并发失败。

未移植PR #128的harness删除重试：显式释放句柄并等待子进程关闭，避免已知夹具竞态，不扩大公共清理行为。对当前已知Windows worker契约精确限定错误码，不以任意非空系统错误当作成功。
