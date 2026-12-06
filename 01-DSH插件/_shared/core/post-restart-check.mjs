#!/usr/bin/env node
/**
 * 做什么：post-restart-check.mjs —— 重启 DSH 后的「一条命令验证」（七条观测点，输出 PASS/FAIL 表）
 * 入口：无参数；env PROBE_EXPECT_SESSIONS=1 为**自证能红**开关（见判据③）
 * 判据：node --check 本文件；行为判据见文内「判据」段（如有）
 * 变更：2026-10-28 样式梳理（task-28）：补五段头与「可吞：」注释；行为未改
 * ⚠ 踩过：见文内带 ⚠ 的段落（逐条都在注释里）
 *
 * 依赖：node 内置（fs/path/os/http）
 * 被谁用：人（重启后手跑）：node E:/Dev/DSH-Plugins/_shared/core/post-restart-check.mjs
 * 不许做：不写仓内任何文件、不改插件、不重启进程；只读日志 + 打一次本地 HTTP
 *
 * ⚠ 2026-10-27 实测：自证红开关的意义——把 inbox 那条改成「期望有 sessions 键」（旧码特征），
 *   它必须 FAIL。若它照样 PASS，说明这条判据是恒真的，等于没测。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import http from 'node:http'
import { checkFreshness } from './check-plugin-freshness.mjs'

// 2026-11-30(修):仓根与日志根按本文件位置推导——硬编码正本路径在工作副本里整份读空
const ROOT = process.env.DSH_REPO_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const LOGS = process.env.DSH_LOGS_DIR || join(ROOT, '_logs')
const d = new Date()
const p2 = (n) => String(n).padStart(2, '0')
const TODAY = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}`
const results = []
const add = (name, pass, reading) => results.push({ name, pass, reading })

const readLines = (p) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean) : null)
const walk = (dir, acc = []) => {
  if (!existsSync(dir)) return acc
  for (const e of readdirSync(dir)) {
    const p = join(dir, e)
    let st
    // 可吞：探测/判据脚本：失败折算成 null 或跳过该项，报告里显式显示「未知」，不是丢弃数据
    try { st = statSync(p) } catch { continue }
    if (st.isDirectory()) walk(p, acc)
    else if (p.endsWith('.log')) acc.push(p)
  }
  return acc
}

// ① dsh-stream：今日日志里无 ERROR/异常行(.log 与 obs-<今日>.jsonl)
{
  const logs = walk(LOGS)
  const bad = []
  const badSamples = []
  for (const p of logs) {
    for (const line of readLines(p) ?? []) {
      if (!line.includes(TODAY)) continue
      // ⚠ 2026-10-27 实测：宽匹配(异常/Exception/ERROR 任意出现)会把 `tool edit ok` 这类成功行也判红
      //   ⇒ 只认**级别位**：`[ERROR]`/`] [ERROR]`/`LEVEL=ERROR`/`ERROR\t`
      // 2026-10-27 改：只算最近 5 分钟的异常。全天口径会把「已修好的旧故障」永远算作 FAIL
      //   (实测 22:41 那 6 条 TOUCHED_PATH 是真异常，但 pid 155364 已被替换；5 分钟窗口让「修好后」自动转绿，
//   真坏会持续产生新行而不会漏)
      if (!isRecentLine(line, 5)) continue
      if (/\[(ERROR|FATAL)\]|\bLEVEL=(ERROR|FATAL)\b|^\S+\s+(ERROR|FATAL)\s/.test(line)) {
        const where = p.split(/[\\/]/).slice(-2).join('/')
        bad.push(where)
        if (!badSamples.length) badSamples.push(where + ' :: ' + line.trim().slice(0, 70))
      }
    }
  }
  const obs = readLines(join(LOGS, `obs-${TODAY}.jsonl`)) ?? []
  const obsBad = obs.filter((l) => /"level":"(error|fatal)"|"error":/.test(l) && isRecentLine(l, 5)).length
  const sample = badSamples[0] ? `；首条 ${badSamples[0]}` : ''
  add('dsh-stream', bad.length === 0 && obsBad === 0, `log 文件 ${logs.length} 个，异常行 ${bad.length}，obs 异常条 ${obsBad}${sample}`)
}

// ② dsh-obs：obs-<今日>.jsonl 有行且 5 分钟内新鲜；tag 常量单独做静态判据
//   ⚠ 2026-10-27 改：原判据要求运行时 tag === 'dsh-obs'，但 tag 是**插件加载时**读的常量——
//   改了源码不重启也还是旧值，于是这条在「代码已改、未重启」时永远红，读不出真状态。
//   拆开：动态看「日志活着」，静态看「TAG 常量是否已对齐」，两者互不遮盖。
{
  const lines = readLines(join(LOGS, `obs-${TODAY}.jsonl`)) ?? []
  let ageMin = null
  let lastTag = '(无)'
  if (lines.length) {
    try {
      const row = JSON.parse(lines[lines.length - 1])
      ageMin = (Date.now() - new Date(row.ts).getTime()) / 60000
      lastTag = String(row.tag ?? '(无 tag)')
    // 可吞：探测/判据脚本：失败折算成 null 或跳过该项，报告里显式显示「未知」，不是丢弃数据
    } catch { ageMin = null }
  }
  // 静态：源码里 TAG 必须等于 SELF_NAME
  // 2026-11-30(修):dsh-obs 已并入 dsh-toolbox,旧路径必抛 ENOENT;读不到源码按未对齐处理
  let src = ''
  for (const rel of ['dsh-toolbox/lib/obs/components/obs-log.js', 'dsh-toolbox/lib/obs/obs-log.js']) {
    const p2 = join(ROOT, rel)
    if (!existsSync(p2)) continue
    try { src = readFileSync(p2, 'utf8'); break } catch { /* 可吞:读不了就按缺源码处理 */ }
  }
  const selfM = src ? /const SELF_NAME = '([^']+)'/.exec(src) : null
  const tagM = src ? /const TAG = (?:'([^']+)'|SELF_NAME)/.exec(src) : null
  const tagSrc = tagM ? (tagM[1] ?? selfM?.[1] ?? '?') : '(缺)'
  const tagAligned = !!selfM && tagSrc === selfM[1]
  add('dsh-obs', lines.length > 0 && ageMin !== null && ageMin <= 5 && tagAligned,
    `行数 ${lines.length}，最新 ${ageMin === null ? '无 ts' : ageMin.toFixed(1) + ' 分钟前'}，运行时 tag=${lastTag}，源码 TAG=${tagSrc}${tagAligned ? '' : '（未对齐 SELF_NAME=' + (selfM?.[1] ?? '?') + '）'}`)
}

// ③ dsh-guards：repo-guard.log 存在且有 BLOCK(脚本调不动 tools.execute ⇒ 只验痕迹)
{
  // 2026-11-30(修):repo-guard 已并入 dsh-guards,日志只此一张
  const p = join(LOGS, 'dsh-guards.log')
  const lines = readLines(p) ?? []
  const blocks = lines.filter((l) => /BLOCK/.test(l)).length
  add('dsh-guards', blocks > 0, blocks > 0 ? `repo-guard.log BLOCK ${blocks} 行` : `无 BLOCK 行（需手动触发一次拒写才可见）`)
}

// ④ dedupe：ctx-dedupe-<今日>.jsonl 有行、5 分钟内、去重字段在
//   ⚠ 2026-10-27 纠正判据：原写「去重条数 ≤1」是错的——去几条由内容决定，
//   多少条都不是故障信号。真正该验的是「组件在跑并在记账」：有行 + 活着 + 字段在。
{
  const p = join(homedir(), '.dsh', 'ctx-dedupe-logs', `ctx-dedupe-${TODAY}.jsonl`)
  const lines = readLines(p) ?? []
  let n = null
  let ageMin = null
  if (lines.length) {
    try {
      const last = JSON.parse(lines[lines.length - 1])
      n = last.dedupedSystem ?? last.removedSystem ?? null
      ageMin = (Date.now() - new Date(last.ts).getTime()) / 60000
    // 可吞：探测/判据脚本：失败折算成 null 或跳过该项，报告里显式显示「未知」，不是丢弃数据
    } catch { n = null }
  }
  // 2026-10-28 放宽 30→120 分钟(大人令)：dedupe 只在「真去重」时写，装配不触发就零写入；
  //   刚重启的会话 2 分钟内必然陈旧，30 分钟阈值会把「没触发」误报成「坏了」。
  const fresh = ageMin !== null && ageMin <= 120
  add('dedupe', lines.length > 0 && n !== null && fresh,
    `行数 ${lines.length}，最新 ${ageMin === null ? '无 ts' : ageMin.toFixed(1) + ' 分钟前'}，去重条数 ${n}`)
}

// ⑤ budget：budget-<今日>.jsonl 有行且字段齐
{
  const p = join(LOGS, `budget-${TODAY}.jsonl`)
  const lines = readLines(p) ?? []
  const want = ['ts', 'pid', 'pane', 'prompt', 'cacheRead', 'completion', 'delta']
  let missing = want
  if (lines.length) {
    // 2026-11-30(修):末行写坏不该把整条自检打崩
    try {
      const last = JSON.parse(lines[lines.length - 1])
      missing = want.filter((k) => !(k in last))
    } catch { /* 可吞:坏行按缺字段处理,报告里会显示缺项 */ }
  }
  add('budget', lines.length > 0 && missing.length === 0,
    `行数 ${lines.length}，缺字段 ${missing.length ? missing.join(',') : '无'}`)
}

// ⑥ maid：calls-<今日>.log 有今日行；技能数本条跳过
{
  const p = join(LOGS, 'maid-agent-team-dsh', 'logs', `calls-${TODAY}.log`)
  const lines = readLines(p) ?? []
  add('maid', lines.length > 0, `calls 行数 ${lines.length}（技能数：本条跳过，需从 obs skill-catalog 快照读）`)
}

// ⑦ inbox：/health 返回体只有 ok 与 plugin 两个键
// 可吞：探测/判据脚本：失败折算成 null 或跳过该项，报告里显式显示「未知」，不是丢弃数据
const inboxCheck = () => (process.env.PROBE_INBOX_BODY ? Promise.resolve({ status: 'injected', keys: (() => { try { return Object.keys(JSON.parse(process.env.PROBE_INBOX_BODY)).sort() } catch { return null } })(), body: process.env.PROBE_INBOX_BODY.slice(0, 80) }) : new Promise((resolve) => {
  const req = http.get('http://127.0.0.1:8799/health', { timeout: 3000 }, (res) => {
    let body = ''
    res.on('data', (c) => (body += c))
    res.on('end', () => {
      let keys = null
      // 可吞：探测/判据脚本：失败折算成 null 或跳过该项，报告里显式显示「未知」，不是丢弃数据
      try { keys = Object.keys(JSON.parse(body)).sort() } catch { keys = null }
      resolve({ status: res.statusCode, keys, body: body.slice(0, 80) })
    })
  })
  req.on('timeout', () => { req.destroy(); resolve({ status: 'timeout', keys: null, body: '' }) })
  req.on('error', (e) => resolve({ status: 'error:' + e.code, keys: null, body: '' }))
}))
{
  const r = await inboxCheck()
  const expect = process.env.PROBE_EXPECT_SESSIONS === '1' ? ['ok', 'plugin', 'sessions'] : ['ok', 'plugin']
  const pass = r.keys !== null && JSON.stringify(r.keys) === JSON.stringify(expect)
  add('inbox', pass, `status ${r.status}，键 ${r.keys ? r.keys.join(',') : r.body || '无'}${process.env.PROBE_EXPECT_SESSIONS === '1' ? '（自证红模式：期望含 sessions）' : ''}`)
}

// ⑧ freshness(TD-07 · 2026-10-28)：盘上改动晚于最近一次 obs plugin-load ⇒ 改了没重启
{
  const r = checkFreshness({ root: ROOT, logs: LOGS })
  const first = r.rows.find((x) => !x.pass)
  add('freshness', r.fail === 0, `${r.rows.length} 件，FAIL ${r.fail} 件${first ? '；首条 ' + first.plugin + ' ' + first.text : ''}`)
}

let fail = 0
for (const r of results) {
  if (!r.pass) fail++
  console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name.padEnd(11)} ${r.reading}`)
}
console.log(`\n合计 ${results.length} 条：PASS ${results.length - fail} / FAIL ${fail}（日期 ${TODAY}）`)
process.exit(fail ? 1 : 0)/** 判断一行日志是否落在最近 N 分钟内(按行内 ts 字段；无 ts 视为新鲜，交给别的判据管)。 */
function isRecentLine(line, minutes) {
  const m = /"ts":"([^"]+)"/.exec(line)
  if (!m) return true
  const t = new Date(m[1].replace(' ', 'T')).getTime()
  if (!Number.isFinite(t)) return true
  return Date.now() - t <= minutes * 60000
}


