# PTC 四范式与返回字段速查

> 依据：2026-12-06 当日实测画像，285 轮 run_code / 1110 次工具调用，平均每轮 2.89 个子调用
> 痛点：40.4% 是 ≤1 个子调用的单壳，86.5% 集中在 ops_bash、读文件、dsh_find
> 口径：口号约束力弱，给可照抄的范式才管用；每条都在同一个 run_code 里闭环

## 返回字段速查

| 工具 | 取值 |
|---|---|
| dsh_find | `{ ok, count, lines }`，文本在 `lines` |
| ops_read_files | `data.items[i].items[j].text` |
| ops_inspect_local_file | `data.items[j].text` |
| ops_bash | `stdout.text` / `exitCode` / `kind` |
| ops_stat | `data.bytes` / `data.revision` |

## 范式 A 搜筛读一轮闭环

```ts
const hit = await tools.dsh_find({ path: "E:/Dev/DSH-Plugins", content: "关键词", literal: true, max: 5 })
console.log(String(hit.lines ?? "").split("\n").slice(0, 5).join("\n"))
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

- 顶层 run_code 每轮落一行 `batch:n run_code subCalls=N` 到 dsh-guards.log，供算单壳率
- 连续 3 轮 subCalls ≤ 1 时，结果尾部追加一行软提醒（只提醒不拦截）