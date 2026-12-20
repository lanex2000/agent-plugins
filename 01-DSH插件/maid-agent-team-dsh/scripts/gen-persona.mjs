#!/usr/bin/env node
/**
 * 做什么:人设生成器——docs/persona/sisters-persona.md的gate块 → lib/persona/persona.js与lib/persona/bmpt-rules.js
 * 入口:node scripts/gen-persona.mjs [--check|--write](包内scripts)
 * 判据:--check逐段与现盘常量比对，任一不符rc=1；--write写完后自动内置自核，任一不符rc=1
 * 变更:2026-11-02 T76 补头
 * 2026-12-02(Gemini 4 Neon):--write写完后自动内置自核(日常改人设一条命令搞定),兼容CRLF与pathToFileURL(判据:node scripts/gen-persona.mjs --check)
 * 2026-12-12: 清理生成头块第64行全角句号
 * ⚠ 踩过:(暂无)
 */
import { readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CHAIN_POINTER_LINE } from '../lib/core/text-blocks.js';

// === 路径与参数配置 ===
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DOC = join(ROOT, 'docs', 'persona', 'sisters-persona.md');
const PERSONA = join(ROOT, 'lib', 'persona', 'persona.js');
const BMPT = join(ROOT, 'lib', 'persona', 'bmpt-rules.js');
const FENCE = String.fromCharCode(96, 96, 96);
const argv = process.argv.slice(2);
const CHECK = argv.includes('--check');
const WRITE = argv.includes('--write');

const lines = readFileSync(DOC, 'utf8').replace(/\r\n/g, '\n').split('\n');
// === 文档块提取 ===
function docBlock(name) {
  const at = lines.findIndex((l) => l.includes('<!-- gate:' + name));
  if (at < 0) return null;
  let s = -1;
  for (let i = at + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (s < 0 && t === FENCE + 'text') { s = i; continue; }
    if (s >= 0 && t === FENCE) return lines.slice(s + 1, i).join('\n');
  }
  return null;
}

const ARRAYS = [
  ['core', 'MAID_PERSONA'], ['common', 'PERSONA_RULES'],
  ['mode', 'MODE_SYNERGY'], ['chain', 'CHAIN_RULES'], ['voice', 'VOICE_LAYER'],
  ['namecolor', 'NAME_COLOR_RULES'], ['scene', 'SCENE_ENGINEERING'],
];
const STRINGS = [['lang', 'LANGUAGE_LINE']];
const values = {};
for (const [gate, name] of ARRAYS) {
  const b = docBlock(gate);
  if (b === null) throw new Error('缺 gate 块：' + gate);
  values[name] = b;
}
for (const [gate, name] of STRINGS) {
  const b = docBlock(gate);
  if (b === null) throw new Error('缺 gate 块：' + gate);
  values[name] = b;
}
const bmpt = docBlock('bmpt');
if (bmpt === null) throw new Error('缺 gate 块：bmpt');

// === 代码生成逻辑 ===
function arrSource(name, text) {
  const rows = text.split('\n').map((l) => (l === CHAIN_POINTER_LINE ? 'CHAIN_POINTER_LINE' : JSON.stringify(l)));
  return 'export const ' + name + ' = [\n' + rows.map((r) => '  ' + r + ',').join('\n') + '\n].join("\\n")\n';
}
function personaSource() {
  const parts = [];
  parts.push('/**');
  parts.push(' * 做什么:persona.js——女仆注入文本(**生成件，勿手改**)');
  parts.push(' * 入口:MAID_PERSONA/PERSONA_RULES/MODE_SYNERGY/CHAIN_RULES/VOICE_LAYER/NAME_COLOR_RULES/SCENE_ENGINEERING/LANGUAGE_LINE');
  parts.push(' * 判据:node --check本文件；node scripts/gen-persona.mjs --check；node scripts/verify-sister-persona.mjs(任一FAIL或rc≠0即红)');
  parts.push(' * 变更:2026-11-02 T8改为生成件；T76补齐入口/判据/变更；2026-11-04 头块补「⚠ 踩过」');
  parts.push(' * ⚠ 踩过:lib/persona/persona.js是生成件，直接手改头块会被--write整份盖回 ⇒ 头块只改本文件');
  parts.push(' */');
  parts.push("import { CHAIN_POINTER_LINE } from '../core/text-blocks.js'");
  parts.push('');
  for (const [gate, name] of ARRAYS) {
    if (name === 'PERSONA_RULES') parts.push('// 甲组文案真源=docs/persona/sisters-persona.md；maid侧HINT段2026-11-03已删，旧指针作废');
    parts.push(arrSource(name, values[name]));
  }
  for (const [, name] of STRINGS) parts.push('export const ' + name + ' =\n  ' + JSON.stringify(values[name]) + '\n');
  return parts.join('\n');
}
const bmptSource = '/**\n * 做什么:BMPT段(生成件，勿手改)\n * 入口:BMPT_RULES\n * 判据:node --check本文件；node scripts/gen-persona.mjs --check(不一致或rc≠0即红)\n * 变更:2026-11-02 T8独立生成；T76补齐入口/判据/变更；2026-11-04 头块补「⚠ 踩过」\n * ⚠ 踩过:本文件由gen-persona从docs的bmpt gate块生成，手改正文会被--check判红 ⇒ 改文档再--write\n */\nexport const BMPT_RULES = ' + JSON.stringify(bmpt) + '\n';

const personaText = personaSource();
const bmptText = bmptSource;

// === 一致性校验执行 ===
async function runCheck() {
  let bad = 0;
  const bust = '?t=' + Date.now();
  const cur = await import(pathToFileURL(PERSONA).href + bust);
  for (const [, name] of [...ARRAYS, ...STRINGS]) {
    if (cur[name] !== values[name]) { bad++; console.log('FAIL ' + name + ' 文档与运行时不一致'); }
    else console.log('PASS ' + name);
  }
  if (!existsSync(BMPT)) { bad++; console.log('FAIL BMPT_RULES 文件缺失'); }
  else {
    const b = await import(pathToFileURL(BMPT).href + bust);
    if (b.BMPT_RULES !== bmpt) { bad++; console.log('FAIL BMPT_RULES 与 gate 不一致'); } else console.log('PASS BMPT_RULES');
  }
  console.log(bad ? '[gen-persona] FAIL ' + bad + ' 项' : '[gen-persona] OK ' + (ARRAYS.length + STRINGS.length + 1) + ' 段一致');
  return bad ? 1 : 0;
}

if (CHECK) {
  process.exit(await runCheck());
}

if (WRITE) {
  for (const [path, body] of [[PERSONA, personaText], [BMPT, bmptText]]) {
    const tmp = path + '.tmp-' + process.pid;
    writeFileSync(tmp, body, 'utf8');
    renameSync(tmp, path);
    console.log('[write] ' + path);
  }
  process.exit(await runCheck());
}
console.log('用法：--check | --write');
