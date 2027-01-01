---
name: tool-craft
description: Use when about to run tools one call at a time — batch searches, reads, edits and checks into a single run_code program, with exact return-field names so chained calls do not break.
---
# 工具调用手艺（PTC 批处理）

> 2026-12-12(Neon小姐): 同步工具面精简口径——跨会话互通收口为 `maid_session`（`send` 支持 `waitMs` 0~8000ms 短等回执），技能收口为 `skill`
> 2026-12-22(Gemini 4 Neon): 补齐多轮精修「开工基线 1 次 + 中间定点读/diff + 批末单一脚本读数 + 定稿终验 1 次」硬纪律

## 何时用
每次要动工具前先扫一眼：这一步里的搜、读、改、验，能不能塞进同一个 `run_code`

## 返回字段速查

| 工具 | 取值 |
|---|---|
| `dsh_find` | `{ ok, count, lines, files? }`；文本在 `lines`，命中文件在 `files` |
| `read` | `lines[].text`（行号+正文），`totalLines` |
| `pwsh` | `stdout.text` / `exitCode` / `kind` |
| `terminal_read` | `text` / `lineBegin` / `lineEnd` |
| `maid_session` | `{ ok, detail }`；`action='send'` 可带 `waitMs`（0~8000ms）直接带回即时回执 |
| `skill` | `{ ok, found, text, total?, file?, lines?, truncated? }`；无 `name` 列清单，有 `name` 默认读正文 |

## 范式 A 搜 → 筛 → 读，一轮闭环

```ts
const hit = await tools.dsh_find({ path: "<repo>", content: "关键词", literal: true, max: 8 })
const files = (hit.files ?? []).map((f) => String(f.path ?? f)).slice(0, 3)
const rd = await Promise.all(files.map((p) => tools.read({ file_path: p, limit: 40 })))
console.log(JSON.stringify({ hits: hit.count, read: rd.length }))
```

## 范式 B 互不依赖的只读并发

```ts
const [a, b] = await Promise.all([
  tools.read({ file_path: p1 }),
  tools.read({ file_path: p2 }),
])
console.log(JSON.stringify({ a: a.lines.length, b: b.lines.length }))
```

## 范式 C 改完当场核状态

```ts
await tools.edit({ file_path: f, old_string: "x", new_string: "y" })
const st = await tools.pwsh({ command: "git status -s " + f, description: "check status" })
console.log(JSON.stringify({ exitCode: st.exitCode }))
```

> 注：范式 C 仅限 `git status`/`git diff` 等状态核对，严禁在 `run_code` 内夹带本地语法/Lint/单测命令(`node --check`、`pytest`、`npm run check` 等)

## 范式 D 大输出在沙箱内自筛

```ts
const r = await tools.pwsh({ command: "…大输出命令…", description: "dump" })
const rows = String(r.stdout?.text ?? "").split("\n").filter((l) => l.includes("ERROR")).slice(0, 20)
console.log(rows.join("\n"))
```

## 会话/日志取证

1. **先聚合再定点**：先读`contextActivity`/`commandStats`看调用量、失败与退出码，再用`session_event_search`按关键词或轮次缩小范围.
2. **按需取证**：只对关键`seq`用`session_event_read`，单任务最多20次；用满20次即停手回报缺口，不逐条堆量.
3. **别把调用记录当成功**：`calls-*.log`全`ok`只证明发起过，真实失败看`commandStats.failed`/`exitCode`；大输出先聚合或落盘，截断后读落盘不重跑.
4. **交付形态**：计数+证据锚点(时间/轮次/`seq`)，不逐条dump.

## 什么时候允许单步
交互阻塞（`maid_ask` / `ask_user_question` / `exit_plan_mode` / `maid_session`）与纯计算（0 个子调用）不算碎步；其余「搜一壳、读一壳、验一壳」都该合进同一个脚本

## 三条硬纪律

1. **读文件一次读齐**：改文件前用 `read` 的 `offset`/`limit` 一次读够 300~400 行，多文件就并发多个 `read`
   对同一文件第二次读＝第一次没读够的信号，别靠 `inspect` 一段段试；多轮精修按「开工基线 1 次 + 中间定点读/diff + 批末单一脚本读数 + 定稿终验 1 次」执行,禁因写后缓存失效就整篇重读
2. **搜内容先确认路径**：`dsh_find` 用 `content:` 前，先确认那个目录里有这个文件
   空结果优先判「Everything 没索引到」，不是「没有」；多个词一次查（`content:"a|b"`）
3. **编辑一次改完整段**：同一文件要改几处先想清边界，能一次 replace 大块就一次
   分段切刀会留半截引用（真实踩过：`gate-modes.mjs` 切两刀，`FILE` 悬着报错返工）

## 反例三条（当天真犯过）

- 同一个 `core_merge.py` 扫两遍（先找 `_kill`、再找 `tick`）——本该一次读够
- 两次 `dsh_find content` 打在错目录（`astr-core` 里找 `call-gate.js`），空手而归还白跑两轮
- 一次 `old == new` 的空编辑，工具直接报错

## 判据（对齐 `ptc-monitor.js`）

- 一个 `run_code` 里子调用数 ≥2 且闭环（搜到就读、改完就验）
- 连续 2 次 `run_code` 各仅 1 个常规子调用时，`ptc-monitor.js`（需 `PTC_HINT_SINGLE=1`）尾注 `[ptc-hint]` 软提醒（每 30 轮窗口上限 8 条）
- 同一轮内重复读记 `dsh-guards.log` 的 `read:repeat`，18 轮热窗内重复读触发 `[ptc-hint] 重复读:`（上限 23 轮）；内层写工具（含 `apply_patch`）会自动失效对应路径读缓存，写后重读不误报
