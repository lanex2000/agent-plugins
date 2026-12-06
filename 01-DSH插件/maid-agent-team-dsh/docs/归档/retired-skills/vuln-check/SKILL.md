---
name: vuln-check
description: Use when asked to check for security vulnerabilities, or when the /vuln-check command runs — scan the project for known vulnerable dependencies and security anti-patterns.
---
# 漏洞检查

## 何时用
要查依赖漏洞与代码层安全反模式时。

## 输入
- 依赖清单与锁文件
- 代码范围(入口、外部输入面)

## 步骤
1. 依赖审计：读清单/锁文件比对已知漏洞，能跑包管理器审计就跑。
2. 代码检查：注入、路径穿越、提交进仓的密钥、对用户输入用eval/动态import、信任边界缺校验。
3. 按严重度报：位置、编号(有则写)、影响、修法。
4. 哪类查过没问题就明说。

## 判据
- 每条带`文件:行号`或依赖版本证据
- 已验证与待验证分开写
- 只读，不改代码

## 常见坑
- 夸大风险，把待验证写成已确认。
- 只扫依赖不看代码面。

## 产出
按严重度排序的清单＋已查清白名单＋未验项。
