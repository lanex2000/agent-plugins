---
name: release-notes
description: Use when asked to generate release notes, or when the /release-notes command runs — derive user-facing release notes from the
 change history since the last release.
---
# 发版说明

## 何时用
要出某版本面向用户的更新说明时。

## 输入
- 上次发版点(tag或commit)
- 区间提交历史与issue/PR编号

## 步骤
1. 找上次发版点，收集区间变更。
2. 分类：新功能/改进/修复/破坏性变更(先列)/内部(脚注)。
3. 每条一行，能引issue/PR就带上。

## 判据
- 只写历史里有的变更，不编
- 破坏性变更置顶并给迁移提示
- 每条可回指commit或issue

## 常见坑
- 把内部重构写进用户说明。
- 破坏性变更埋在末尾。

## 产出
发版说明稿(分节＋脚注)，附区间与版本号。
