---
name: tool-craft
description: Use when about to run tools one call at a time — batch searches, reads, edits and checks into a single run_code program, with exact return-field names so chained calls do not break.
---
# 工具调用手艺（PTC 批处理）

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
await tools.edit({ file_path: f, old_string: "x", new_string: "y" })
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

## 判据
一个 `run_code` 里子调用数 ≥2 且闭环（搜到就读、改完就验）；连续 3 轮各只剩 1 个常规子调用时，guards 会在结果尾追加一行软提醒
