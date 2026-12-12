#!/usr/bin/env node
/**
 * 做什么：判据——systemPrompt段的owner白名单与覆盖；字面段、共享规则段、折叠兜底hint段都要有归属，白名单外新增段即失败
 * 入口：node scripts/check-section-owners.mjs [根目录]｜node scripts/check-section-owners.mjs --selftest
 * 判据：全部lib件的section/push/hint段名⊆白名单且仅出现在owner文件；RULE_SECTIONS六段须有kernel的循环注册；计数按现算不是写死；否则exit 1
 * 变更：2026-11-02 T76 补头；2026-11-24 人设段owner改指lib/persona/index.js(三包合并后旧路径已不存在)
 * 2026-11-27(C组):扫全lib并纳入共享RULE_SECTIONS与两条hint;末行计数改为现算;补--selftest反例
 * 2026-11-28(Gemini 4 Neon): 补充正本同级与内置6段规则名回退,保证副本离线自检自包含(判据:check-section-owners --selftest)
 * 2026-12-12: owner 校验由 !hits.some 改为 !hits.every 拦截非 owner 重复注册，并补 --selftest 反例
 * ⚠ 踩过：旧版只扫两个文件、只认单引号，kernel的双引号router与hint段全漏，末行还写死「七段」⇒ 覆盖率假绿
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : join(HERE, '..');
const MAID = 'lib/index.js';
const KERNEL = 'lib/core/kernel.js';
const PERSONA = 'lib/persona/index.js';

const OWNERS = {
  'maid-agent-team:solo': MAID,
  'maid-division': MAID,
  'sister-persona': PERSONA,
  'bmpt-rules': PERSONA,
  'skill-router:map': KERNEL,
  'lane-rules:hint': KERNEL,
  'skill-router:hint': KERNEL,
};

/** 纯函数:files为{相对路径:正文}，sharedNames为共享RULE_SECTIONS段名 */
export function auditSections(fx) {
  const files = fx.files || {};
  const owners = fx.owners || {};
  const sharedNames = fx.sharedNames || [];
  const ruleOwner = fx.ruleOwner || KERNEL;
  const found = new Map();
  const add = (name, rel, line) => found.set(name, (found.get(name) || []).concat(rel + ':' + line));
  const lineOf = (text, idx) => text.slice(0, idx).split('\n').length;

  for (const [rel, text] of Object.entries(files)) {
    let m;
    const reSection = /systemPrompt\.section\(\s*\{[\s\S]{0,240}?name:\s*['"]([^'"]+)['"]/g;
    while ((m = reSection.exec(text))) add(m[1], rel, lineOf(text, m.index));
    const rePush = /sections\.push\(\s*\{[\s\S]{0,240}?name:\s*['"]([^'"]+)['"]/g;
    while ((m = rePush.exec(text))) add(m[1], rel, lineOf(text, m.index));
    const reBmpt = /sections\.push\(\s*\{[\s\S]{0,120}?name:\s*BMPT_SECTION_NAME/g;
    while ((m = reBmpt.exec(text))) add('bmpt-rules', rel, lineOf(text, m.index));
    const reHint = /hint:\s*\{\s*name:\s*['"]([^'"]+)['"]/g;
    while ((m = reHint.exec(text))) add(m[1], rel, lineOf(text, m.index));
  }
  const want = { ...owners };
  for (const n of sharedNames) want[n] = ruleOwner;

  const issues = [];
  const kernelText = String(files[ruleOwner] ?? '');
  const dynamicOk = /for\s*\(\s*const\s+s\s+of\s+RULE_SECTIONS\s*\)/.test(kernelText);
  if (sharedNames.length && !dynamicOk) issues.push('kernel缺RULE_SECTIONS循环注册，共享规则段无落点');
  for (const [name, owner] of Object.entries(want)) {
    if (sharedNames.includes(name)) {
      if (!dynamicOk) issues.push('段缺注册：' + name + '(应经' + ruleOwner + '的RULE_SECTIONS循环)');
      continue;
    }
    const hits = found.get(name) || [];
    if (!hits.length) issues.push('段缺失：' + name + '(应在' + owner + ')');
    else if (!hits.every((h) => h.startsWith(owner + ':'))) issues.push('owner不符：' + name + ' 命中 ' + hits.join(','));
  }
  for (const name of found.keys()) if (!want[name]) issues.push('白名单外新增段：' + name);
  for (const n of sharedNames) if (!want[n]) issues.push('共享规则段未登记owner：' + n);
  return { issues, count: Object.keys(want).length, literalCount: Object.keys(want).length - sharedNames.length, ruleCount: sharedNames.length };
}

/** 共享规则表:env > 同级_shared > 活源(只读比对);副本内缺_shared时借活源真源，不静默跳过 */
async function loadShared() {
  const cands = [
    process.env.DSH_SHARED_DIR,
    join(ROOT, '..', '_shared'),
    join(ROOT, '..', '..', '正本(DSH-Plugins)', '_shared'),
    resolve(HERE, '../../_shared'),
  ].filter(Boolean);
  for (const dir of cands) {
    const f = join(dir, 'core', 'inject-sections.mjs');
    if (!existsSync(f)) continue;
    try {
      const mod = await import(pathToFileURL(f).href);
      return { names: Array.isArray(mod.RULE_SECTIONS) ? mod.RULE_SECTIONS.map((s) => String(s.name)) : [], source: f };
    } catch (e) {
      return { names: [], source: f, error: String(e?.message ?? e) };
    }
  }
  return { names: [], source: null };
}

function listFiles(dir, out = []) {
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) listFiles(p, out);
    else if (/\.(js|mjs)$/i.test(e.name)) out.push(p);
  }
  return out;
}

function selftest() {
  const goodFiles = {
    'lib/index.js': "ctx.systemPrompt.section({ name: 'a' });\nctx.systemPrompt.section({ name: \"b\" });\n",
    'lib/core/kernel.js': "ctx.systemPrompt.section({ name: 'router' });\nhint: {\n  name: 'hint1',\n}\nfor (const s of RULE_SECTIONS) ctx.systemPrompt.section({ name: s.name });\n",
  };
  const fx = {
    owners: { a: 'lib/index.js', b: 'lib/index.js', router: 'lib/core/kernel.js', hint1: 'lib/core/kernel.js' },
    ruleOwner: 'lib/core/kernel.js',
    sharedNames: ['r1', 'r2'],
    files: goodFiles,
  };
  const cases = [
    ['good', fx, 0],
    ['白名单外', { ...fx, files: { ...goodFiles, 'lib/index.js': goodFiles['lib/index.js'] + "ctx.systemPrompt.section({ name: 'extra' });\n" } }, 1],
    ['owner缺失', { ...fx, files: { ...goodFiles, 'lib/index.js': "ctx.systemPrompt.section({ name: 'a' });\n" } }, 1],
    ['非owner重复注册', { ...fx, files: { ...goodFiles, 'lib/core/kernel.js': goodFiles['lib/core/kernel.js'] + "ctx.systemPrompt.section({ name: 'a' });\n" } }, 1],
    ['缺hint', { ...fx, files: { ...goodFiles, 'lib/core/kernel.js': "ctx.systemPrompt.section({ name: \"router\" });\nfor (const s of RULE_SECTIONS) ctx.systemPrompt.section({ name: s.name });\n" } }, 1],
    ['规则段无循环', { ...fx, files: { ...goodFiles, 'lib/core/kernel.js': "ctx.systemPrompt.section({ name: 'router' });\nhint: {\n  name: 'hint1',\n}\n" } }, 1],
  ];
  let bad = 0;
  for (const [name, c, want] of cases) {
    const got = auditSections(c).issues.length > 0 ? 1 : 0;
    const ok = got === want;
    if (!ok) bad += 1;
    console.log('  ' + (ok ? 'PASS' : 'FAIL') + ' ' + name + ' 期望' + (want ? '红' : '绿') + ' 实得' + (got ? '红' : '绿'));
  }
  console.log(bad ? 'SELFTEST FAIL ' + bad + ' 项' : 'SELFTEST PASS 五类假覆盖全红');
  return bad ? 1 : 0;
}

if (process.argv.includes('--selftest')) process.exit(selftest());

const files = {};
for (const p of listFiles(join(ROOT, 'lib'))) files[relative(ROOT, p).replace(/\\/g, '/')] = readFileSync(p, 'utf8');
const shared = await loadShared();
const r = auditSections({ files, owners: OWNERS, sharedNames: shared.names, ruleOwner: KERNEL });
if (!shared.names.length) r.issues.push('读不到共享RULE_SECTIONS(尝试同级_shared与活源):无法核规则段覆盖');
for (const p of r.issues) console.log('  - ' + p);
if (r.issues.length) {
  console.log('[section-owners] FAIL ' + r.issues.length + ' 项');
  process.exit(1);
}
console.log('[section-owners] OK ' + r.count + '段 owner 与白名单一致(字面' + r.literalCount + '+共享规则' + r.ruleCount + ')｜共享=' + (shared.source || '?'));
process.exit(0);
