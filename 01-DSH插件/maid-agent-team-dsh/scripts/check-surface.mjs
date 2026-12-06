/**
 * 做什么：本包自检面——exports简式与目标存在、lib头块五键、README五节与数量口径、patch三注与id前缀、manifest scripts/files目标，并打印面读数
 * 入口：(node) check-surface.mjs [--strict]；package.json的scripts.check指向本件
 * 判据：无硬违规退出0；S6/S7/S9默认WARN仅--strict转红；任一硬违规或面读数异常退出1；只读不写盘、不联网
 * 变更：2026-11-04 task-6 建：接替已被删的scripts/inject-snapshot.mjs(旧check指向它，npm run check直接失败)
 * 2026-11-27(C组):README补踩过为第五节;exports/scripts/files的目标不存在即红;SUMMARY的checks改现算不再写死+8
 * 2026-11-28(Gemini 4 Neon): 兼容双引号工具名解析(判据:node scripts/check-surface.mjs)
 * 2026-12-02(Gemini 4 Neon): 与plugin-lint同步将S6/S7/S9降为默认WARN、仅--strict转红(判据:node scripts/check-surface.mjs)
 * ⚠ 踩过：旧版只核键名不核目标，清单指向不存在的件也绿；README只查四节，规范要求的踩过节缺失无从发现
 */
import { readFileSync, opendirSync, existsSync, statSync } from 'node:fs';
import { join, dirname, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const STRICT = process.argv.includes('--strict');
const SOFT_CODES = new Set(['S6', 'S7', 'S9']);
const HEADER_KEYS = ['做什么', '入口', '判据', '变更', '⚠ 踩过'];
const README_SECS = [[/一句话|是什么|做什么/, '一句话'], [/装|安装|用法/, '装法'], [/开关|配置/, '开关'], [/判据|验证|检查/, '判据'], [/踩过|踩坑/, '踩过']];
const problems = [];
const warnings = [];
let checks = 0;
const add = (code, msg) => {
  if (!STRICT && SOFT_CODES.has(code)) warnings.push('[WARN/' + code + '] ' + msg);
  else problems.push('[' + code + '] ' + msg);
};
const check = (cond, code, msg) => { checks += 1; if (!cond) add(code, msg); return cond; };

function listFiles(dir, re, out = []) {
  let d;
  try { d = opendirSync(dir); } catch { return out; }
  try {
    let e;
    while ((e = d.readSync())) {
      const p = join(dir, e.name);
      if (e.isDirectory()) listFiles(p, re, out);
      else if (re.test(e.name)) out.push(p);
    }
  } finally { d.closeSync(); }
  return out;
}

/** 目标存在性:支持相对/绝对与'*'通配(只核通配前的目录) */
function targetOk(v) {
  if (typeof v !== 'string' || !v.trim()) return false;
  if (v.includes('*')) {
    const head = v.slice(0, v.indexOf('*'));
    const dir = head.endsWith('/') ? head.slice(0, -1) : dirname(head);
    return existsSync(isAbsolute(dir) ? dir : join(ROOT, dir));
  }
  const p = isAbsolute(v) ? v : join(ROOT, v);
  try { return existsSync(p) && (statSync(p).isFile() || statSync(p).isDirectory()); } catch { return false; }
}

/** 从npm script里取node后面跟的脚本路径(不碰-e内联) */
function scriptTargets(cmd) {
  const out = [];
  const tokens = String(cmd).split(/\s+/);
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i].replace(/^['"]|['"]$/g, '');
    if (t === '-e' || t === '--eval') break;
    if (t.startsWith('-')) continue;
    if (/\.(?:js|mjs|cjs)$/i.test(t)) out.push(t);
  }
  return out;
}

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const libFiles = listFiles(join(ROOT, 'lib'), /\.(js|mjs)$/).sort();
const libText = libFiles.map((f) => readFileSync(f, 'utf8')).join(String.fromCharCode(10));

// S4 exports字符串简式 + 两个必导子路径 + 目标存在
if (!check(pkg.exports && typeof pkg.exports === 'object', 'S4', 'exports 不是对象')) {
  // 已在红项里
} else {
  for (const k of Object.keys(pkg.exports)) {
    const v = pkg.exports[k];
    check(typeof v === 'string', 'S4', 'exports[' + k + '] 不是字符串简式');
    if (typeof v === 'string') check(targetOk(v), 'S4', 'exports[' + k + '] 目标不存在：' + v);
  }
  for (const need of ['./package.json', './cordis.patch.yml']) check(need in pkg.exports, 'S4', 'exports 缺 ' + need);
}

// S12 semver
check(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(String(pkg.version)), 'S12', 'version 不是合法 semver：' + pkg.version);

// S6 lib头块五键 + 首行 /**
for (const f of libFiles) {
  const t = readFileSync(f, 'utf8');
  const lines = t.split(String.fromCharCode(10));
  const rel = relative(ROOT, f).replace(/\\/g, '/');
  const head = lines[0].startsWith('#!') ? lines.slice(1) : lines;
  const first = head.find((l) => l.trim().length > 0) || '';
  check(first.trim().startsWith('/**'), 'S6', rel + ' 首行不是 /** 头块');
  const headText = head.slice(0, 40).join(String.fromCharCode(10));
  for (const k of HEADER_KEYS) check(headText.includes(k), 'S6', rel + ' 头块缺「' + k + '」');
}

// S5 patch三注 + id前缀
const patchPath = join(ROOT, String(pkg.dsh?.bundle?.patch || 'cordis.patch.yml'));
check(existsSync(patchPath), 'S5', 'patch 文件不存在：' + patchPath);
const patchText = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : '';
for (const need of ['挂点', '开关', '逃生口']) check(patchText.includes(need), 'S5', 'patch 顶部注释缺「' + need + '」');
const base = String(pkg.name || '').split('/').pop();
const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
const stableIds = new Set();
{
  let inSec = false;
  for (const line of readme.split(String.fromCharCode(10))) {
    const flat = line.replace(/[ \t]/g, '');
    if (/^##/.test(flat)) { if (inSec) break; if (flat.indexOf('稳定id') >= 0) inSec = true; continue; }
    if (inSec) for (const tok of line.match(/[a-z0-9][a-z0-9-]{2,}/g) || []) stableIds.add(tok);
  }
}
for (const m of patchText.matchAll(/^\s*- id: (.+)$/gm)) {
  const id = m[1].trim();
  if (id === base || id.startsWith(base + '-')) { checks += 1; continue; }
  if (stableIds.has(id)) { checks += 1; continue; }
  check(false, 'S5', 'entry id 既不以包名为前缀，也未在 README「稳定id」节声明：' + id);
}

// S7 五节(按标题核) + S9 不写死数量
const readmeHeads = readme.split(String.fromCharCode(10)).filter((l) => /^\s*#{1,6}\s+/.test(l))
  .map((l) => l.replace(/^\s*#{1,6}\s+/, '').trim());
for (const [re, name] of README_SECS) check(readmeHeads.some((h) => re.test(h)), 'S7', 'README 缺「' + name + '」节(按标题核)');
check(!/\d+\s*(件|个|条)\s*(工具|技能|插件|入口|女仆)/.test(readme), 'S9', 'README 写死数量');

// S8 scripts目标存在 + files目标存在
const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
check(typeof scripts.check === 'string' && scripts.check.trim().length > 0, 'S8', '缺 scripts.check');
for (const [name, cmd] of Object.entries(scripts)) {
  for (const t of scriptTargets(cmd)) check(targetOk(t), 'S8', 'scripts.' + name + ' 目标不存在：' + t);
}
for (const f of Array.isArray(pkg.files) ? pkg.files : []) check(targetOk(f), 'S8', 'files 目标不存在：' + f);

// 面读数：工具名与注入段名(静态数，不启宿主)
const toolNames = [
  ...libText.matchAll(/toolSpec\(\s*['"]([a-z_]+)['"]/g),
  ...libText.matchAll(/defineTool\(\{\s*name:\s*['"]([a-z_]+)['"]/g),
].map((m) => m[1]).sort();
const secNames = [...readFileSync(join(ROOT, 'lib/index.js'), 'utf8').matchAll(/systemPrompt\.section\(\{\s*name:\s*'([^']+)'/g)].map((m) => m[1]);
const dup = toolNames.filter((n, i) => toolNames.indexOf(n) !== i);
check(dup.length === 0, 'SURFACE', '工具名重复：' + [...new Set(dup)].join(', '));
check(secNames.length === 2, 'SURFACE', '注入段应为 2 段，实为 ' + secNames.length);

console.log('面：lib 文件 ' + libFiles.length + ' 件｜工具 ' + toolNames.length + ' 件｜注入段 ' + secNames.length + ' 段');
console.log('工具：' + toolNames.join(', '));
console.log('段：' + secNames.join(', '));
for (const w of warnings) console.log(w);
for (const p of problems) console.log(p);
console.log('SUMMARY checks=' + checks + ' problems=' + problems.length + ' warnings=' + warnings.length);
process.exit(problems.length ? 1 : 0);
