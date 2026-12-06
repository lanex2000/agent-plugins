---
name: review
description: Use when asked to review a codebase or a change, or when the /review command runs — assess design, correctness,
 maintainability, and test coverage with actionable feedback.
---
# 代码评审

## 何时用
审一个仓或一次改动，要可执行的反馈时。

## 输入
- 目标：整仓/分支diff/用户点名的区域
- 判据入口与运行方式(本仓`node _gates/run-gates.mjs`)

## 步骤
1. 固定目标与基线commit。
2. 四条镜头读：设计(归属/接缝/过度设计)｜正确性(边界/错误/并发/生命周期)｜可维护性(命名/重复/死码/复杂度)｜测试(关键行为)。
3. 每条finding给`文件:行号`、问题、为何要紧、怎么改。
4. 先阻塞项后细枝末节，区分"必须改"与"可以考虑"。

## 判据
- 每条finding带行号与证据
- 只读：`git status --porcelain`为空
- 改动面与固定集读数能对上

## 常见坑
- 脱离上下文读diff。
- 把风格偏好当阻塞项。

## 产出
分级finding清单＋固定集读数＋未验项。
