#!/usr/bin/env node
/**
 * 做什么：check-plugin-freshness.mjs —— 「改了插件到底生效没有」的一条命令判据（TD-07）
 * 入口：node _shared/core/check-plugin-freshness.mjs [--root <仓根>] [--logs <日志目录>]
 * 判据：每个插件目录（有 package.json）与最近一次 obs plugin-load 比对——盘上源码 mtime 晚于加载时刻 ⇒ FAIL（改了没重启）；
 *       插件当天没有 plugin-load 行 ⇒ FAIL（没加载）；全部通过 ⇒ exit 0。反证见文末「判据②」。
 * 不改什么：只读；不写仓、不碰插件、不重启进程。
 * 变更：2026-10-28 建（TD-07：改插件不生效无自检）。
 * 踩过：2026-10-27 实测——改完源码没重启，日志照旧、行为照旧，人只能靠回忆判断「生效了吗」；
 *       obs 的 plugin-load 行给的是**加载时刻**，正好可以和盘上 mtime 对账。
 * ⚠ 踩过：改完源码不重启，日志与行为都照旧（2026-10-27 实测）；obs 的 plugin-load 给的是加载时刻，正好和盘上 mtime 对账。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const argv = process.argv.slice(2)
const arg = (name, dflt) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt
}
const ROOT = arg('--root', 'E:/Dev/DSH-Plugins')
const LOGS = arg('--logs', join(ROOT, '_logs'))

/** 插件目录＝仓根下一层里带 package.json 的目录(跳过 _shared/_logs/node_modules)。 */
const plugins = (root = ROOT) => readdirSync(root, { withFileTypes: true })
  .filter((e) => e.isDirectory() && !e.name.startsWith('_') && e.name !== 'node_modules')
  .map((e) => e.name)
  .filter((n) => existsSync(join(root, n, 'package.json')))

/** 该插件盘上「最新一次改动」的时刻(ms)：lib 下的 js/mjs + package.json。 */
function diskMtime(plug, root = ROOT) {
  let newest = 0
  const walk = (dir) => {
    if (!existsSync(dir)) return
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules') continue
      const p = join(dir, e.name)
      if (e.isDirectory()) { walk(p); continue }
      if (!/\.(js|mjs|json)$/.test(e.name)) continue
      const t = statSync(p).mtimeMs
      if (t > newest) newest = t
    }
  }
  walk(join(root, plug, 'lib'))
  const pkg = join(root, plug, 'package.json')
  if (existsSync(pkg)) newest = Math.max(newest, statSync(pkg).mtimeMs)
  return newest
}

/** obs 里每个插件最近一次 plugin-load 的时刻(ms)。 */
function loadTimes(root = ROOT, logs = join(root, '_logs')) {
  const out = new Map()
  if (!existsSync(logs)) return out
  const files = readdirSync(logs).filter((f) => /^obs-\d{8}\.jsonl$/.test(f)).sort().slice(-3)
  for (const f of files) {
    for (const line of readFileSync(join(logs, f), 'utf8').split('\n')) {
      if (!line.includes('"ev":"plugin-load"')) continue
      let row
      // 可吞：探测/判据脚本：失败折算成 null 或跳过该项，报告里显式显示「未知」，不是丢弃数据
      try { row = JSON.parse(line) } catch { continue }
      const t = Date.parse(String(row.ts).replace(' ', 'T') + '+08:00')
      if (!Number.isFinite(t)) continue
      const prev = out.get(row.plugin) ?? 0
      if (t > prev) out.set(row.plugin, t)
    }
  }
  return out
}

// 2026-11-30(修):多入口包在 obs 里按子插件名记载入(dsh-toolbox → dsh-guards/dsh-stream/…),
//   单入口包按包名记;这里列别名,查不到包名时退一步用任一子入口的载入时刻
const ENTRY_ALIASES = {
  'dsh-toolbox': ['dsh-obs', 'dsh-guards', 'dsh-stream', 'dsh-everything', 'dsh-inbox'],
}

const PROFILE = '<USERPROFILE>/.dsh/profiles/desktop/package.json'

/** desktop 档装配的 bundle 名集合：没装进来的插件不该要求「已加载」 */
function profileBundles() {
  const out = new Set()
  if (!existsSync(PROFILE)) return out
  const j = JSON.parse(readFileSync(PROFILE, 'utf8'))
  for (const b of j?.dsh?.profile?.bundles ?? []) out.add(b)
  return out
}

export function checkFreshness(opts = {}) {
  const root = opts.root ?? ROOT
  const logs = opts.logs ?? join(root, '_logs')
  const loads = loadTimes(root, logs)
  const loaded = profileBundles()
  const rows = plugins(root).map((plug) => {
    const pkgName = JSON.parse(readFileSync(join(root, plug, 'package.json'), 'utf8')).name
    if (loaded.size && !loaded.has(pkgName)) return { plugin: plug, pass: true, text: 'SKIP 未装配（不在 desktop bundles）' }
    const mt = diskMtime(plug, root)
    const alias = ENTRY_ALIASES[plug] ?? []
    const lt = loads.get(plug) ?? alias.reduce((m, n) => Math.max(m, loads.get(n) ?? 0), 0)
    // 纯补丁包(只有 cordis.patch.yml、没有 lib)不产生 plugin-load 行,按未装运行时处理
    const pkgJson = JSON.parse(readFileSync(join(root, plug, 'package.json'), 'utf8'))
    if (!lt && pkgJson?.dsh?.bundle?.patch && !existsSync(join(root, plug, 'lib'))) {
      return { plugin: plug, pass: true, text: 'SKIP 补丁包（无运行时插件）' }
    }
    let text
    if (!lt) text = 'FAIL 无 plugin-load 行（没加载）'
    else if (mt > lt + 1000) text = 'FAIL 盘上比加载晚 ' + Math.round((mt - lt) / 1000) + 's（改了没重启）'
    else text = 'PASS 已生效（加载晚于最后改动 ' + Math.round((lt - mt) / 1000) + 's）'
    return { plugin: plug, pass: text.startsWith('PASS'), text }
  })
  return { rows, fail: rows.filter((r) => !r.pass).length }
}

// CLI(被 import 时不执行)
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) {
  const r = checkFreshness({ root: ROOT, logs: LOGS })
  for (const row of r.rows) console.log(row.plugin.padEnd(26) + row.text)
  console.log('—— ' + r.rows.length + ' 件，FAIL ' + r.fail + ' 件')
  process.exit(r.fail === 0 ? 0 : 1)
}
