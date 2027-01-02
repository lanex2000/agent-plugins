# PTC四范式与返回字段速查

> 现行同源:`maid-agent-team-dsh/skills/tool-craft/SKILL.md`;本文只做速查,冲突时以现役技能与`插件规范.md`为准
> 更新:2027-01-02｜口径:PTC批处理仍优先,但本地不跑语法/Lint/单测与门禁检查

## 返回字段速查

| 工具 | 取值 |
|---|---|
| `dsh_find` | `{ ok, count, lines, files? }`;文本在`lines`,命中文件在`files` |
| `read` | `lines[].number`、`lines[].text`、`totalLines` |
| `pwsh` | `kind`、`exitCode`、`stdout.text`;长输出看`stdout.truncated`/`spillPath` |
| `terminal_read` | `text`、`lineBegin`、`lineEnd`、`totalLines` |
| `maid_session` | `{ ok, detail }`;`action='send'`可带`waitMs` 0~8000ms |

## 范式A搜筛读一轮闭环

```ts
const hit = await tools.dsh_find({ path: "<repo>", content: "关键词", literal: true, max: 8 })
const files = (hit.files ?? []).map((f) => String(f.path ?? f)).slice(0, 3)
const rd = await Promise.all(files.map((p) => tools.read({ file_path: p, limit: 40 })))
console.log(JSON.stringify({ hits: hit.count, read: rd.length }))
```

## 范式B互不依赖的只读并发

```ts
const [a, b] = await Promise.all([
  tools.read({ file_path: p1 }),
  tools.read({ file_path: p2 }),
])
console.log(JSON.stringify({ a: a.lines.length, b: b.lines.length }))
```

## 范式C改完当场核状态

```ts
await tools.edit({ file_path: f, old_string: "x", new_string: "y" })
const st = await tools.pwsh({ command: "git status -s " + f, description: "check status" })
console.log(JSON.stringify({ exitCode: st.exitCode }))
```

> 仅限`git status`/`git diff`等状态核对;严禁在`run_code`内夹带本地语法/Lint/单测/门禁命令.

## 范式D大输出沙箱内自筛

```ts
const r = await tools.pwsh({ command: "…大输出命令…", description: "dump" })
const rows = String(r.stdout?.text ?? "").split("\n").filter((l) => l.includes("ERROR")).slice(0, 20)
console.log(rows.join("\n"))
```

## 即时纠偏与硬闸(2027-01-02核)

- 顶层`run_code`每轮记`batch:n run_code subCalls=N`;同`run_code`内同路径同分片第二次读由入口硬拒,写盘后缓存失效可重读.
- 顶层跨轮重读、等待轮询等只发软提醒;每会话30轮窗口最多8条.连续单子调用与0子调用提醒默认关闭,设`PTC_HINT_SINGLE=1`才恢复.
- `session_event_read`每会话每用户轮硬预算10次,第11次拦下并要求改用聚合统计或搜索定位.
- 同会话同闸90秒内第2次起报错首行带`[STOP-RETRY]`,同一次`run_code`不重复计;取得有效审批后的清零规则以各闸为准.
- 交互阻塞(`maid_ask`、`ask_user_question`、`exit_plan_mode`、`maid_session`)与纯计算0子调用不算碎步;其余搜/读/改/验优先合进同一`run_code`.
