#!/usr/bin/env node
/**
 * 做什么：判据：九块逐字比对`lib/persona/persona.js`八常量与`lib/persona/bmpt-rules.js`的`BMPT_RULES`与`docs/persona/sisters-persona.md`对应段落(core/common/mode/voice/namecolor/chain/scene/lang/bmpt)
 * ；任一不符exit 1；反证：改 6 字→红、删一条原则→红、删整块→红、还原→绿
 * 入口：无导出(模块内私有，由同件其它模块import)
 * 判据：node --check本文件；行为判据见文内「判据」段(如有)；红＝rc≠0 或输出与预期不符
 * 变更：2026-10-28 样式梳理(task-28)：补五段头与「可吞：」注释；行为未改
 * 变更：2026-12-01(Gemini 4 Neon)：补查bmpt-rules.js与gate:bmpt一致性，修正FAIL提示路径与单向生成口径
 * ⚠ 踩过：见文内带 ⚠ 的段落(逐条都在注释里)
 * verify-sister-persona.mjs —— 人设真源/运行时副本一致性门禁(2026-10-27 重建)
 *
 * 背景：旧件曾在Lane-DSH-TUI\scripts\，两仓皆查无；文档却一直写着「门禁兜底 / npm run verify:persona PASS」，
 * 属于死承诺；2026-10-27 实测：运行时比文档新(核心段多一行、甲组 10 条vs文档 16 条、名号色层整节缺)，
 * 而没有任何东西在拦；本件按「文档＝真源、persona.js/bmpt-rules.js＝副本」重建，比对机制如下
 *
 * 比对口径：文档里每个 <!-- gate:NAME --> 标记之后紧跟的第一个```text块，逐字等于运行时同名常量
 * 九个块：core / common / mode / voice / namecolor / chain / scene / lang / bmpt
 * ⚠ 不按行号锚(行号随编辑漂移)；不按汉字区间(区间只防臃肿、挡不住不同步——这正是这次的坑)
 *
 * 用法：node scripts/verify-sister-persona.mjs；任一不符exit 1
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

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
