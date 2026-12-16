#!/usr/bin/env node
/**
 * 做什么：链路「指针vs真源」同源判据——README指针可解析、真源文件真导出符号、消费件真import、CHAIN_RULES只留指针
 * 入口：node scripts/check-chain-pointer.mjs｜node scripts/check-chain-pointer.mjs --selftest
 * 判据：README同一行写出真源路径与符号；真源行首export const CHAIN_POINTER_LINE且运行时为非空字符串；persona.js真实import该符号；CHAIN_RULES仍是指针形态；任一不符exit 1；--selftest须让假指针全红
 * 变更：2026-11-04 maid-4：CHAIN_HEAD随2026-11-03重构下线，判据改为「README指针→真源文件→符号在位」三段；2026-11-23融合后真源改指本包lib/core/text-blocks.js
 * 2026-11-27(C组):符号判定改行首export＋运行时取值，README须同一行给路径与符号，补--selftest五类反例(注释冒充/空值/断链/无import/复述条文)
 * 2026-12-12: CHAIN_RULES 行数统计兼容双引号与 CHAIN_POINTER_LINE 符号，补 --selftest 双引号/超行反例并清全角句号
 * ⚠ 踩过：旧版盯maid侧CHAIN_HEAD，那符号删掉后本脚本永远红(2026-11-04实测15分钟)⇒ 判据要盯真源本体在不在，别只盯字符串
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const SIS = join(ROOT, 'lib', 'persona', 'persona.js');
const README = join(ROOT, 'README.md');
const TRUTH_REL = 'lib/core/text-blocks.js';
const TRUTH = join(ROOT, TRUTH_REL);
const SYMBOL = 'CHAIN_POINTER_LINE';

/** 从文本里抓一个const定义体(括号/引号配平) */
function grab(text, name) {
  const re = new RegExp('(?:export\\s+)?const\\s+' + name + '\\s*=');
  const m = re.exec(text);
  if (!m) return null;
  let i = m.index + m[0].length;
  let depth = 0;
  let quote = null;
  for (; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === quote && text[i - 1] !== '\\') quote = null; continue; }
    if (c === "'" || c === '"' || c === '`') { quote = c; continue; }
    if ('[({'.includes(c)) depth++;
    else if ('])}'.includes(c)) depth--;
    else if (depth === 0 && (c === ';' || c === '\n')) {
      const sofar = text.slice(m.index, i).trimEnd();
      if (c === ';' || sofar.endsWith(')') || sofar.endsWith(']')) break;
    }
  }
  return text.slice(m.index, i);
}

/** 纯函数:输入四份文本与真源运行时值，返回红项清单(空＝绿) */
export function auditPointer(fx) {
  const bad = [];
  const readme = String(fx.readme ?? '');
  const truthText = String(fx.truthText ?? '');
  const sisText = String(fx.sisText ?? '');

  const ptrLine = readme.split(/\r?\n/).find((l) => l.includes(fx.truthRel) && l.includes(SYMBOL));
  if (!ptrLine) bad.push('README缺链路指针行(同一行须含' + fx.truthRel + '与' + SYMBOL + ')');

  if (!fx.truthExists) bad.push('README指向的真源文件不存在：' + fx.truthRel);
  else {
    const re = new RegExp('^[ \\t]*export\\s+const\\s+' + SYMBOL + '\\s*=', 'm');
    if (!re.test(truthText)) bad.push('真源文件没有行首export const' + SYMBOL + '(注释或字符串里提到不算)');
    if (typeof fx.truthValue !== 'string' || fx.truthValue.trim() === '') bad.push(SYMBOL + '运行时不是非空字符串');
  }

  const importRe = new RegExp('import\\s*\\{[^}]*\\b' + SYMBOL + '\\b[^}]*\\}\\s*from\\s*[\'"][^\'"]*text-blocks\\.js[\'"]');
  if (!importRe.test(sisText)) bad.push('persona.js没有真实import' + SYMBOL);

  const chainRules = grab(sisText, 'CHAIN_RULES');
  if (chainRules === null) bad.push('sister侧找不到CHAIN_RULES定义');
  else {
    const lines = chainRules
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith("'") || l.startsWith('"') || l.startsWith(SYMBOL));
    if (lines.length > 6) bad.push('CHAIN_RULES有' + lines.length + '行，已不是指针形态(上限6)');
    if (!/见(?:分工模式|女仆长)段|maid\s*侧\s*.?CHAIN_HEAD/.test(chainRules)) bad.push('CHAIN_RULES缺指针(须含「见分工模式段」「见女仆长段」或「maid侧CHAIN_HEAD」)');
    if (/非单步小事|默认分派|三处独立代码/.test(chainRules)) bad.push('CHAIN_RULES里出现了完整分工条文(应只在真源侧)');
    if (/上报：|下发：|maid_report/.test(chainRules)) bad.push('CHAIN_RULES复述了上报/下发/报账条文(只许指针)');
  }
  return bad;
}

function loadReal() {
  const readme = readFileSync(README, 'utf8');
  const sisText = readFileSync(SIS, 'utf8');
  const truthExists = existsSync(TRUTH);
  const truthText = truthExists ? readFileSync(TRUTH, 'utf8') : '';
  return { readme, sisText, truthExists, truthText, truthRel: TRUTH_REL };
}

function selftest() {
  const base = {
    truthRel: TRUTH_REL,
    truthExists: true,
    truthText: '/** 头 */\nexport const ' + SYMBOL + " = '指针正文';\n",
    truthValue: '指针正文',
    readme: '链路真源：`' + TRUTH_REL + '`导出`' + SYMBOL + '`\n',
    sisText: "import { " + SYMBOL + " } from '../core/text-blocks.js'\nexport const CHAIN_RULES = [\n  \"【链路纪律】\",\n  " + SYMBOL + ",\n  \"细则见女仆长段\",\n].join(\"\\n\")\n",
  };
  const cases = [
    ['good(双引号+符号)', base, 0],
    ['注释冒充', { ...base, truthText: '// export const ' + SYMBOL + " = 'x';\nexport const OTHER = 1;\n" }, 1],
    ['空值', { ...base, truthValue: '   ' }, 1],
    ['README断链', { ...base, readme: '真源见' + TRUTH_REL + '\n符号另见' + SYMBOL + '\n' }, 1],
    ['缺import', { ...base, sisText: "export const CHAIN_RULES = [\n  '见女仆长段',\n].join('\\n')\n" }, 1],
    ['复述条文', { ...base, sisText: "import { " + SYMBOL + " } from '../core/text-blocks.js'\nexport const CHAIN_RULES = [\n  '见女仆长段',\n  '默认分派',\n].join('\\n')\n" }, 1],
    ['双引号+符号超6行', {
      ...base,
      sisText: "import { " + SYMBOL + " } from '../core/text-blocks.js'\nexport const CHAIN_RULES = [\n  \"行1\",\n  \"行2\",\n  \"行3\",\n  \"行4\",\n  \"行5\",\n  " + SYMBOL + ",\n  \"细则见女仆长段\",\n].join(\"\\n\")\n",
    }, 1],
  ];
  let bad = 0;
  for (const [name, fx, want] of cases) {
    const got = auditPointer(fx).length > 0 ? 1 : 0;
    const ok = got === want;
    if (!ok) bad += 1;
    console.log('  ' + (ok ? 'PASS' : 'FAIL') + ' ' + name + ' 期望' + (want ? '红' : '绿') + ' 实得' + (got ? '红' : '绿'));
  }
  console.log(bad ? 'SELFTEST FAIL ' + bad + ' 项' : 'SELFTEST PASS 六类假指针全红');
  return bad ? 1 : 0;
}

if (process.argv.includes('--selftest')) process.exit(selftest());

let fails = 0;
const bad = (m) => { fails++; console.error('[check-chain-pointer] FAIL ' + m); };

const real = loadReal();
let truthValue;
try {
  const mod = await import(pathToFileURL(TRUTH).href);
  truthValue = mod[SYMBOL];
} catch { truthValue = undefined; }
for (const m of auditPointer({ ...real, truthValue })) bad(m);

if (fails) { console.error('[check-chain-pointer] FAIL ' + fails + ' 处'); process.exit(1); }
console.log('[check-chain-pointer] PASS：README指针→' + TRUTH_REL + '→' + SYMBOL + '真导出且被persona.js import；CHAIN_RULES仍是指针形态');
process.exit(0);
