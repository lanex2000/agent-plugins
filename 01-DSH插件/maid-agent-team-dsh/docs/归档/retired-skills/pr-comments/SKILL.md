---
name: pr-comments
description: Use when the user asks to review pull request comments, or when the /pr-comments command runs — fetch and analyze PR review
 comments on the current branch and summarize actionable items.
---
# PR评论归纳

## 何时用
要看某分支的PR评审意见、把它压成可执行清单时。

## 输入
- 分支名与对应PR(没有托管连接就退化为看本地未提交diff)
- 评审评论原文(不臆造)

## 步骤
1. 定位PR；找不到就明说，并改看本地diff。
2. 按性质分组：阻塞项、待答问题、细枝末节。
3. 归纳：评审要改什么、建议顺序、谁提的。

## 判据
- 每条都能指回原评论或`文件:行号`
- 已解决/未解决显式标注
- 不编造评论

## 常见坑
- 把"未解决"写成"已解决"。
- 只贴评论不排序，执行的人不知先改哪条。

## 产出
分组清单＋建议顺序；无PR或工具不可用时写明降级路径。
