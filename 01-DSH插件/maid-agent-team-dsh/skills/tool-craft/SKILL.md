---
name: tool-craft
description: Use when about to run tools one call at a time — batch searches, reads, edits and checks into a single run_code program, with exact return-field names so chained calls do not break.
---
# 工具调用手艺（PTC 批处理）

> 2026-12-08(Gemini 4 Neon): 示例中的 `tools.edit` 对齐为 `tools.ops_edit_file`

## 何时用
每次要动工具前先扫一眼：这一步里的搜、读、改、验，能不能塞进同一个 `run_code`

## 返回字段速查

| 工具 | 取值 |
|---|---|
| `dsh_find` | `{ ok, count, lines, files? }`；文本在 `lines`，命中文件在 `files` |
| `ops_read_files` | `data.items[i].items[j].text`（文件→行） |
| `ops_inspect_local_file` | `data.items[j].text` |
| `ops_bash` | `stdout.text` / `exitCode` / `kind` |
| `ops_stat` | `data.bytes` / `data.revision` |

## 范式 A 搜 → 筛 → 读，一轮闭环

```ts
const hit = await tools.dsh_find({ path: "<repo>", content: "关键词", literal: true, max: 8 })
const files = (hit.files ?? []).map((f) => String(f.path ?? f)).slice(0, 3)
const rd = await Promise.all(files.map((p) => tools.ops_read_files({ files: [{ path: p, limit: 40 }] })))
console.log(JSON.stringify({ hits: hit.count, read: rd.length }))
```

## 范式 B 互不依赖的只读并发

```ts
const [a, b] = await Promise.all([
  tools.ops_inspect_local_file({ path: p1 }),
  tools.ops_inspect_local_file({ path: p2 }),
])
console.log(JSON.stringify({ a: a.data?.lineCount, b: b.data?.lineCount }))
```

## 范式 C 改完当场验

```ts
await tools.ops_edit_file({ file_path: f, old_string: "x", new_string: "y" })
const chk = await tools.ops_bash({ command: "node --check " + f, description: "syntax check" })
console.log(JSON.stringify({ exitCode: chk.exitCode }))
```

## 范式 D 大输出在沙箱内自筛

```ts
const r = await tools.ops_bash({ command: "…大输出命令…", description: "dump" })
const rows = String(r.stdout?.text ?? "").split("\n").filter((l) => l.includes("ERROR")).slice(0, 20)
console.log(rows.join("\n"))
```

## 什么时候允许单步
交互阻塞（`maid_ask` / `ask_user_question` / `exit_plan_mode`）与纯计算（0 个子调用）不算碎步；其余「搜一壳、读一壳、验一壳」都该合进同一个脚本

## 三条硬纪律

1. **读文件一次读齐**：改文件前用 `ops_read_files` 一次传多个行段，或 `ops_inspect_local_file` 一次给 300~400 行
   对同一文件第二次读＝第一次没读够的信号，别靠 `inspect` 一段段试
2. **搜内容先确认路径**：`dsh_find` 用 `content:` 前，先确认那个目录里有这个文件
   空结果优先判「Everything 没索引到」，不是「没有」；多个词一次查（`content:"a|b"`）
3. **编辑一次改完整段**：同一文件要改几处先想清边界，能一次 replace 大块就一次
   分段切刀会留半截引用（真实踩过：`gate-modes.mjs` 切两刀，`FILE` 悬着报错返工）

## 反例三条（当天真犯过）

- 同一个 `core_merge.py` 扫两遍（先找 `_kill`、再找 `tick`）——本该一次读够
- 两次 `dsh_find content` 打在错目录（`astr-core` 里找 `call-gate.js`），空手而归还白跑两轮
- 一次 `old == new` 的空编辑，工具直接报错

## 判据

- 一个 `run_code` 里子调用数 ≥2 且闭环（搜到就读、改完就验）
- 连续 3 轮各只剩 1 个常规子调用时，guards 会在结果尾追加一行软提醒
- 同一轮内对同一路径读两次，`dsh-guards.log` 会记一行 `read:repeat`
