#!/usr/bin/env node
/**
 * 做什么:verify-sister-persona.mjs —— 人设真源(docs/persona/sisters-persona.md 的 <!-- gate:NAME --> 块)与运行时副本(persona.js/bmpt-rules.js)九块逐字一致性门禁
 * 入口:node scripts/verify-sister-persona.mjs(CLI 门禁,无导出)
 * 判据:九块(core/common/mode/voice/namecolor/chain/scene/lang/bmpt)逐字相等、共通原则条数一致、名号色层存在、L0 预算 <=1800 字符；任一不符 exit 1
 * 变更:2026-10-28 补五段头；2026-12-01(Gemini 4 Neon) 补查 bmpt-rules.js 与 gate:bmpt 并改用 pathToFileURL；2026-12-20 增 L0 1800 字符上限断言
 * ⚠ 踩过:不按行号锚(随编辑漂移),不按汉字区间(挡不住不同步),一律按 gate 标记后的首个 text 代码块逐字比对
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// === 路径与目标表 ===
const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.SISTER_MODE_ROOT || join(HERE, '..')
const DOC = join(ROOT, 'docs', 'persona', 'sisters-persona.md')
const PERSONA = join(ROOT, 'lib', 'persona', 'persona.js')
// 2026-12-01(Gemini 4 Neon):补入bmpt-rules.js副本路径，避免BMPT段游离在门禁之外
const BMPT = join(ROOT, 'lib', 'persona', 'bmpt-rules.js')
const FENCE = String.fromCharCode(96, 96, 96)

// 2026-12-01(Gemini 4 Neon): 改用pathToFileURL兼容Windows盘符/中文路径,并归一化CRLF防误报
const runtime = await import(pathToFileURL(PERSONA).href)
const bmptRuntime = await import(pathToFileURL(BMPT).href)
const docLines = readFileSync(DOC, 'utf8').replace(/\r\n/g, '\n').split('\n')

const WANT = [
  ['core', 'MAID_PERSONA', '核心段'],
  ['common', 'PERSONA_RULES', '共通原则'],
  ['mode', 'MODE_SYNERGY', '模式协同'],
  ['voice', 'VOICE_LAYER', '对话语气层'],
  ['namecolor', 'NAME_COLOR_RULES', '名号色层'],
  ['chain', 'CHAIN_RULES', '链路纪律'],
  ['scene', 'SCENE_ENGINEERING', '场·工程格'],
  ['lang', 'LANGUAGE_LINE', '语言句'],
]

/** 从gate:NAME标记之后取第一个```text块的内容；没有就返回null */
// === 文档块提取 ===
function docBlock(name) {
  const at = docLines.findIndex(l => l.includes('<!-- gate:' + name))
  if (at < 0) return null
  let s = -1
  for (let i = at + 1; i < docLines.length; i++) {
    const t = docLines[i].trim()
    if (s < 0 && t === FENCE + 'text') { s = i; continue }
    if (s >= 0 && t === FENCE) return docLines.slice(s + 1, i).join('\n')
  }
  return null
}

const han = s => (s.match(/[\u4e00-\u9fff]/g) || []).length
const countBullets = s => s.split('\n').filter(l => l.startsWith('- ')).length

let bad = 0
// === 逐项一致性核对 ===
const row = (name, rt, dk, extra) => {
  const ok = dk !== null && rt === dk
  if (!ok) bad++
  const cell = v => v === null ? '（缺块）' : v.length + '字/' + han(v) + '汉'
  console.log('  ' + (ok ? 'PASS' : 'FAIL') + '  ' + name.padEnd(10) +
              ' 运行时 ' + cell(rt).padEnd(14) + ' 文档 ' + cell(dk).padEnd(14) + (extra || ''))
  return ok
}

console.log('[verify-sister-persona] 真源=' + DOC)
console.log('                         副本=' + PERSONA)
console.log('                         BMPT=' + BMPT)
console.log('')
const res = {}
for (const [key, constName, label] of WANT) {
  const rt = runtime[constName]
  if (typeof rt !== 'string') { console.log('  FAIL  ' + constName + ' 不是字符串导出'); bad++; continue }
  const dk = docBlock(key)
  res[key] = row(label + '(' + key + ')', rt, dk)
}

// 2026-12-01(Gemini 4 Neon):核对bmpt-rules.js的BMPT_RULES与文档gate:bmpt一致性
if (typeof bmptRuntime.BMPT_RULES !== 'string') {
  console.log('  FAIL  BMPT_RULES 不是字符串导出')
  bad++
} else {
  res.bmpt = row('BMPT段(bmpt)', bmptRuntime.BMPT_RULES, docBlock('bmpt'))
}

// 判据②：共通原则条数(文档与运行时都要数，单边一致不算)
const rtCommon = runtime.PERSONA_RULES
const dkCommon = docBlock('common')
const nb = countBullets(rtCommon)
const nd = dkCommon === null ? -1 : countBullets(dkCommon)
const bulletsOk = nb === nd && nb > 0
if (!bulletsOk) bad++
console.log('')
console.log('  ' + (bulletsOk ? 'PASS' : 'FAIL') + '  共通原则条数   运行时 ' + nb + ' 条 ／ 文档 ' + nd + ' 条')

// 判据③：名号色层必须存在(不存在＝缺块，已在上表FAIL；这里单列一条明确读数)
const hasColor = docBlock('namecolor') !== null
if (!hasColor) bad++
console.log('  ' + (hasColor ? 'PASS' : 'FAIL') + '  名号色层存在   文档块=' + (hasColor ? '有' : '无'))

// 2026-12-20: L0 预算上限断言(常驻人设总字符 <= 1800)
const totalChars = Object.values(res).length ? WANT.reduce((n, [, c]) => n + String(runtime[c] ?? '').length, 0) + String(bmptRuntime.BMPT_RULES ?? '').length : 0
const budgetOk = totalChars > 0 && totalChars <= 1800
if (!budgetOk) bad++
console.log('  ' + (budgetOk ? 'PASS' : 'FAIL') + '  L0预算上限  ' + totalChars + '/1800 字符')

console.log('')
if (bad === 0) {
  console.log('汇总：九块逐字相同（含BMPT段） · 条数一致 · 名号色层在 ⇒ PASS')
  process.exit(0)
}
// 2026-12-01(Gemini 4 Neon):修正旧路径并明确单向同步口径
console.log('汇总：' + bad + ' 项不符 ⇒ FAIL（只改 docs/persona/sisters-persona.md，再跑 node scripts/gen-persona.mjs --write 同步 lib/persona/persona.js 与 lib/persona/bmpt-rules.js）')
process.exit(1)
