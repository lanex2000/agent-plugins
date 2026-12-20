---
name: audit
description: Use when asked to audit a codebase, or when the /audit command runs — find security, correctness, and quality issues across a
 project and report them organized by severity.
---
# 代码审计

## 何时用
要一份"哪里有毛病"的清单时；只读，不改代码

## 输入
- 仓路径与范围(整仓/子目录，含不看的目录)
- 攻击面线索：网络入站、文件入参、shell调用
- 已知问题总表或上一轮finding(有就带上，避免重复)

## 步骤
1. 画结构：入口、模块边界、外部面
2. 扫三类：安全(注入/穿越/密钥/反序列化/缺鉴权)、正确性(竞态/吞异常/边界/泄漏)、质量(死码/重复/关键路径无判据)
   - DSH 架构红线：跨包原子写/会话键须上浮复用`_shared/core/{atomic-fs,session-id}.mjs`；工具钩子严守`obs(0)<guards(1)<maid(6)`序
   - AB 架构红线：`abshared.py`槽位化须五件同源(`shared-sync.py --check` 由 CI 校验，本地零检查)；`astr-pulse`写库走`_run_db`单线程串行且禁重入
3. 每个疑点回到真代码，记`文件:行号`与证据
4. 按严重度排序(P0 崩/丢数据/越权 → P3 文档)，逐条给修法
5. 收尾补一句"健康区"，说明哪些面查过没问题

## 判据
- 每条finding都带`文件:行号`与静态源码证据或获批CI读数(AB/DSH/Antigravity三仓严守本地零检查)
- 只报不改：`git -C <仓> status --porcelain`为空
- 小项目或没有安全面时明说，不硬凑

## 常见坑
- 抽样当"全读"：清单必须逐件覆盖，缺口写未验
- 把推测写成结论：没有行号与读数的降级为"待核"
- 只报问题不报健康区：读的人无法判断覆盖度

## 产出
分级finding表(位置/问题/为何要紧/修法)＋覆盖读数(已读/总数)＋未验
