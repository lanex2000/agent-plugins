# PTC 四范式与返回字段速查

> 依据：2026-12-06 实测画像，285 轮 run_code / 1110 次工具调用，平均每轮 2.89 个子调用
> 痛点：40.4% 是 ≤1 个子调用的单壳，86.5% 集中在 ops_bash、读文件、dsh_find
> 现役版本在 `maid-agent-team-dsh/skills/tool-craft/SKILL.md`（放下目录即注册），本文保留同源说明

## 返回字段速查

| 工具 | 取值 |
|---|---|
| dsh_find | `{ ok, count, lines, files }`，文本在 lines，命中文件在 files |
| ops_read_files | `data.items[i].items[j].text` |
| ops_inspect_local_file | `data.items[j].text` |
| ops_bash | `stdout.text` / `exitCode` / `kind` |
| ops_stat | `data.bytes` / `data.revision` |

## 范式 A 搜筛读一轮闭环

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

## 范式 D 大输出沙箱内自筛

```ts
const r = await tools.ops_bash({ command: "…大输出命令…", description: "dump" })
const rows = String(r.stdout?.text ?? "").split("\n").filter((l) => l.includes("ERROR")).slice(0, 20)
console.log(rows.join("\n"))
```

## 即时纠偏（已落地在 guards）

- 顶层 run_code 每轮落一行 `batch:n run_code subCalls=N` 到 dsh-guards.log
- 连续 3 轮都是「刚好 1 个常规子调用」才追加软提醒；交互类与 0 子调用不计
