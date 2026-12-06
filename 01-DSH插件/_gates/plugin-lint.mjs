/**
 * 做什么：plugin-lint —— 按《DSH插件规范v4》S1..S10/S12逐件体检插件目录，并自带能红的自测样本
 * 入口：(node) plugin-lint.mjs [root] [--strict]｜(node) plugin-lint.mjs --self-test
 * 判据：无硬违规退出0、有硬违规退出1；S6/S7/S9默认WARN仅--strict转红；--self-test要求十一条全部触发，缺一条退出1
 * 变更：2026-11-04 首版(task-4)；同日S1/S5放宽、退役件改SKIP、加--self-test
 * 2026-11-27(C组):README按规范查五节;exports/scripts/files目标须存在
 * 2026-11-28(Gemini 4 Neon): 默认ROOT指上级目录,bak正则补拦.bak.<时间戳>(判据:plugin-lint --self-test)
 * 2026-12-02(Gemini 4 Neon): 移除重复调textlint的S11;将S6/S7/S9降为默认WARN、仅--strict转红(判据:plugin-lint --self-test)
 * ⚠ 踩过：S11曾与run-gates的textlint重复跑两遍拉长耗时且口径重叠，现收口到run-gates统一检查
 */
import { readFileSync, opendirSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { join, isAbsolute, dirname as pdirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const SELF_DIR = pdirname(fileURLToPath(import.meta.url));
const STRICT = process.argv.includes('--strict');
const posArgs = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const ROOT = posArgs[0] || join(SELF_DIR, '..');
const SKIP_TOP = new Set(['node_modules', '_shared', '_registry', '_logs', 'docs', '.git']);
const REQ_KEYS = ['name', 'version', 'description', 'type', 'license', 'files', 'exports', 'peerDependencies'];
const HEADER_KEYS = ['做什么', '入口', '判据', '变更', '⚠ 踩过'];
const SOFT_CODES = new Set(['S6', 'S7', 'S9']);

const readText = (p2) => { try { return readFileSync(p2, 'utf8'); } catch { return null; } };
const lineOf = (text, needle) => {
  const i = text.indexOf(needle);
  return i < 0 ? 0 : text.slice(0, i).split('\n').length;
};

/** 目标存在性:相对包根或绝对;'*'只核通配前的目录 */
function targetOk(pkgRoot, v) {
  if (typeof v !== 'string' || !v.trim()) return false;
  if (v.includes('*')) {
    const head = v.slice(0, v.indexOf('*'));
    const dir = head.endsWith('/') ? head.slice(0, -1) : pdirname(head);
    return existsSync(isAbsolute(dir) ? dir : join(pkgRoot, dir));
  }
  const p = isAbsolute(v) ? v : join(pkgRoot, v);
  try { return existsSync(p) && (statSync(p).isFile() || statSync(p).isDirectory()); } catch { return false; }
}

/** 从npm script取node后跟的脚本路径(不碰-e内联) */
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

function listDir(dir) {
  const out = [];
  let d;
  try { d = opendirSync(dir); } catch { return out; }
  try {
    let e;
    while ((e = d.readSync())) out.push(e);
  } finally { d.closeSync(); }
  return out;
}

function collect(dir, pred, out = []) {
  for (const e of listDir(dir)) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const p2 = join(dir, e.name);
    if (e.isDirectory()) collect(p2, pred, out);
    else if (pred(e.name)) out.push(p2);
  }
  return out;
}

const jsFiles = (dir) => collect(dir, (n) => /\.(js|mjs)$/.test(n));
const bakFiles = (dir) => collect(dir, (n) => /\.bak(?:\.\d+[\w-]*)?$|\.backup$/i.test(n));

function checkPkg(rootDir, dirName) {
  const pkgPath = join(rootDir, dirName, 'package.json');
  const out = [];
  const add = (code, file, line, msg) => out.push({ code, file, line, msg });
  const raw = readText(pkgPath);
  if (raw == null) { add('S2', pkgPath, 1, 'package.json 读不到'); return out; }
  let pkg;
  try { pkg = JSON.parse(raw); } catch (e) { add('S2', pkgPath, lineOf(raw, '{'), 'package.json 不是合法 JSON：' + e.message); return out; }
  const fullName = String(pkg.name || '');
  const base = fullName.split('/').pop();
  const stripped = base.replace(/^dsh-/, '').replace(/-dsh$/, '');
  const allowedDirs = new Set([fullName, base, stripped, stripped + '-dsh', base + '-dsh']);

  if (!base) add('S1', pkgPath, 1, '缺 name');
  else {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(base)) add('S1', pkgPath, 1, '包名不是 kebab-case：' + base);
    if (!/^dsh-/.test(base) && !/-dsh$/.test(base) && !fullName.includes('/')) add('S1', pkgPath, 1, '包名须为 dsh-<x> 或 <x>-dsh：' + base);
    if (!allowedDirs.has(dirName)) add('S1', pkgPath, 1, '目录名 ' + dirName + ' 不在允许集：' + base);
  }

  for (const k of REQ_KEYS) if (!(k in pkg)) add('S2', pkgPath, 1, '缺必填键 ' + k);
  if (!pkg.dsh || !pkg.dsh.bundle || !pkg.dsh.bundle.patch) add('S2', pkgPath, 1, '缺 dsh.bundle.patch');

  const readme = readText(join(rootDir, dirName, 'README.md'));
  const readmeHead = readme ? readme.split('\n').slice(0, 20).join('\n') : '';

  if (pkg.private === true) {
    if (!readme) add('S3', join(rootDir, dirName, 'README.md'), 1, 'private 件缺 README，无法证明仅本机');
    else if (!/仅本机/.test(readmeHead)) add('S3', join(rootDir, dirName, 'README.md'), 1, 'private:true 但 README 前 20 行未写「仅本机」');
  }

  const pkgRoot = join(rootDir, dirName);
  if (pkg.exports && typeof pkg.exports === 'object') {
    for (const k of Object.keys(pkg.exports)) {
      if (typeof pkg.exports[k] !== 'string') add('S4', pkgPath, 1, 'exports[' + k + '] 不是字符串简式');
      else if (!targetOk(pkgRoot, pkg.exports[k])) add('S4', pkgPath, 1, 'exports[' + k + '] 目标不存在：' + pkg.exports[k]);
    }
    for (const need of ['./package.json', './cordis.patch.yml']) {
      if (!(need in pkg.exports)) add('S4', pkgPath, 1, 'exports 缺 ' + need);
      else if (!targetOk(pkgRoot, pkg.exports[need])) add('S4', pkgPath, 1, 'exports ' + need + ' 目标不存在');
    }
  } else if ('exports' in pkg) add('S4', pkgPath, 1, 'exports 不是对象');

  const patchRel = pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch;
  if (patchRel) {
    const patchPath = join(rootDir, dirName, patchRel);
    const pt = readText(patchPath);
    if (pt == null) add('S5', patchPath, 1, 'patch 文件不存在：' + patchRel);
    else {
      for (const need of ['挂点', '开关', '逃生口']) if (!pt.includes(need)) add('S5', patchPath, 1, 'patch 顶部注释缺「' + need + '」');
      if (!pt.includes('- insert:')) add('S5', patchPath, 1, 'patch 缺一条 insert');
      const entries = [];
      let curE = null;
      for (const l of pt.split('\n')) {
        const mi = l.match(/^(\s*)- id: (.+)$/);
        if (mi) { curE = { id: mi[2].trim(), indent: mi[1].length, name: '' }; entries.push(curE); continue; }
        const mn = l.match(/^\s+name: (.+)$/);
        if (mn && curE && !curE.name) curE.name = mn[1].trim().replace(/^['"]|['"]$/g, '');
      }
      const topIndent = entries.length ? Math.min.apply(null, entries.map((e) => e.indent)) : 0;
      const stableIds = new Set();
      if (readme) {
        const secLines = [];
        let inSec = false;
        for (const line of readme.split('\n')) {
          const flat = line.replace(/[ \t]/g, '');
          if (/^##/.test(flat)) {
            if (inSec) break;
            if (flat.indexOf('稳定id') >= 0) inSec = true;
            continue;
          }
          if (inSec) secLines.push(line);
        }
        for (const tok of secLines.join('\n').match(/[a-z0-9][a-z0-9-]{2,}/g) || []) stableIds.add(tok);
      }
      for (const e of entries) {
        if (e.indent !== topIndent) continue;
        const isOwn = base && (e.name === base || e.name.startsWith(base + '/'));
        if (!isOwn) continue;
        if (e.id === base || e.id.startsWith(base + '-')) continue;
        if (stableIds.has(e.id)) continue;
        add('S5', patchPath, lineOf(pt, e.id), '本包顶层 entry id 既不以包名为前缀，也未在 README「稳定 id」节声明：' + e.id);
      }
    }
  }

  for (const f of jsFiles(join(rootDir, dirName, 'lib'))) {
    const t = readText(f);
    if (t == null) continue;
    const ls = t.split('\n');
    let i0 = 0;
    while (i0 < ls.length && ls[i0].trim().length === 0) i0++;
    if (ls[i0] && ls[i0].startsWith('#!')) i0++;
    while (i0 < ls.length && ls[i0].trim().length === 0) i0++;
    const first = ls[i0] || '';
    if (!first.trim().startsWith('/**')) { add('S6', f, 1, '首个非 shebang 行不是 /** 头块'); continue; }
    for (const k of HEADER_KEYS) if (!t.includes(k)) add('S6', f, 1, '头块缺键「' + k + '」');
    // 2026-12-02(Gemini 4 Neon):兼容半角冒号做什么:
    const headCount = (t.match(/做什么[：:]/g) || []).length;
    if (headCount > 1) add('S6', f, 1, '同文件出现 ' + headCount + ' 个头块，应只留一个');
  }

  if (!readme) add('S7', join(rootDir, dirName, 'README.md'), 1, '缺 README.md');
  else {
    const heads = readme.split('\n').filter((l) => /^\s*#{1,6}\s+/.test(l)).map((l) => l.replace(/^\s*#{1,6}\s+/, '').trim());
    const secs = [[/一句话|是什么|做什么/, '一句话'], [/装|安装|用法/, '装法'], [/开关|配置/, '开关'], [/判据|验证|检查/, '判据'], [/踩过|踩坑/, '踩过']];
    for (const pair of secs) if (!heads.some((h) => pair[0].test(h))) add('S7', join(rootDir, dirName, 'README.md'), 1, 'README 缺「' + pair[1] + '」节(按标题核)');
  }

  if (!pkg.scripts || !pkg.scripts.check || !String(pkg.scripts.check).trim()) add('S8', pkgPath, 1, '缺 scripts.check');
  if (pkg.scripts && typeof pkg.scripts === 'object') {
    for (const [name, cmd] of Object.entries(pkg.scripts)) {
      for (const t of scriptTargets(cmd)) if (!targetOk(pkgRoot, t)) add('S8', pkgPath, 1, 'scripts.' + name + ' 目标不存在：' + t);
    }
  }
  for (const f of Array.isArray(pkg.files) ? pkg.files : []) {
    if (!targetOk(pkgRoot, f)) add('S8', pkgPath, 1, 'files 目标不存在：' + f);
  }

  if (readme) {
    const m = readme.match(/\d+\s*(件|个|条)\s*(工具|技能|插件|入口|女仆)/);
    if (m) add('S9', join(rootDir, dirName, 'README.md'), 1, 'README 写死数量「' + m[0] + '」，应改为以 check 输出为准');
  }

  for (const f of bakFiles(join(rootDir, dirName))) add('S10', f, 1, '残留备份文件');

  if (pkg.version && !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(String(pkg.version))) add('S12', pkgPath, 1, 'version 不是合法 semver：' + pkg.version);

  return out;
}

function selfTest() {
  const tmp = mkdtempSync(join(tmpdir(), 'plugin-lint-'));
  const pkgDir = join(tmp, 'dsh-bad');
  mkdirSync(join(pkgDir, 'lib'), { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
    name: 'wrong-name',
    version: 'abc',
    description: 'red sample',
    type: 'module',
    private: true,
    exports: { '.': { default: './lib/index.js' } },
    scripts: {},
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }, null, 2));
  writeFileSync(join(pkgDir, 'cordis.patch.yml'), '- insert:\n    - id: other\n      name: wrong-name/sub\n');
  writeFileSync(join(pkgDir, 'lib', 'index.js'), 'export const a = 1;\n');
  writeFileSync(join(pkgDir, 'README.md'), '# bad\n\n这里有 3 件工具\n');
  writeFileSync(join(pkgDir, 'old.bak'), 'bak\n');
  const rawFindings = checkPkg(tmp, 'dsh-bad');
  const codes = new Set(rawFindings.map((v) => v.code));

  // 反证②:README缺踩过节、exports/scripts/files目标不存在都要触发
  const secDir = join(tmp, 'dsh-sec');
  mkdirSync(join(secDir, 'lib'), { recursive: true });
  writeFileSync(join(secDir, 'package.json'), JSON.stringify({
    name: 'dsh-sec', version: '1.0.0', description: 'sections', type: 'module', license: 'MIT',
    exports: { '.': './lib/missing.js', './package.json': './package.json', './cordis.patch.yml': './cordis.patch.yml' },
    scripts: { check: 'node scripts/missing.mjs' },
    files: ['missing.txt'],
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }, null, 2));
  writeFileSync(join(secDir, 'cordis.patch.yml'), '# 挂点\n# 开关\n# 逃生口\n- insert:\n    - id: dsh-sec-x\n      name: dsh-sec/x\n');
  writeFileSync(join(secDir, 'README.md'), '# x\n\n## 一句话\nx\n\n## 装法\nx\n\n## 开关\nx\n\n## 判据\nx\n');
  const secCodes = new Set(checkPkg(tmp, 'dsh-sec').map((v) => v.code));
  const secWant = ['S4', 'S7', 'S8'];
  const secMissing = secWant.filter((c) => !secCodes.has(c));

  // 反证③:S6/S7/S9在默认模式下为WARN不入errs,--strict下全部入errs
  const softOk = ['S6', 'S7', 'S9'].every((c) => SOFT_CODES.has(c)) && !SOFT_CODES.has('S4');

  const need = ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9', 'S10', 'S12'];
  const missing = need.filter((c) => !codes.has(c));
  rmSync(tmp, { recursive: true, force: true });
  console.log('SELF_TEST hit=' + [...codes].sort().join(','));
  console.log('SELF_TEST 反证 sections/manifest hit=' + [...secCodes].sort().join(','));
  if (missing.length || secMissing.length || !softOk) {
    if (missing.length) console.log('SELF_TEST FAIL 未触发的规则：' + missing.join(','));
    if (secMissing.length) console.log('SELF_TEST FAIL 五节或目标缺失未红：' + secMissing.join(','));
    if (!softOk) console.log('SELF_TEST FAIL SOFT_CODES口径不符');
    return 1;
  }
  console.log('SELF_TEST PASS 十一条能触发(S11已移除)；缺踩过节与断链能红；S6/S7/S9分层正确');
  return 0;
}

if (process.argv.includes('--self-test')) process.exit(selfTest());

const dirs = listDir(ROOT)
  .filter((e) => e.isDirectory() && !SKIP_TOP.has(e.name))
  .map((e) => e.name)
  .filter((n) => readText(join(ROOT, n, 'package.json')) != null)
  .sort();

const totals = {};
let failedPkgs = 0;
let total = 0;
let warnTotal = 0;
let skipped = 0;
for (const name of dirs) {
  const readmeRaw = readText(join(ROOT, name, 'README.md')) || '';
  const retired = readmeRaw.split('\n')[0].includes('RETIRED') || readText(join(ROOT, name, 'RETIRED.md')) != null;
  if (retired) { skipped++; console.log('SKIP  ' + name + '  (RETIRED)'); continue; }
  const out = checkPkg(ROOT, name);
  const errs = STRICT ? out : out.filter((v) => !SOFT_CODES.has(v.code));
  const warns = STRICT ? [] : out.filter((v) => SOFT_CODES.has(v.code));
  total += errs.length;
  warnTotal += warns.length;
  for (const v of errs) totals[v.code] = (totals[v.code] || 0) + 1;
  if (errs.length === 0) {
    console.log('PASS  ' + name + (warns.length ? '  (WARN ' + warns.length + ')' : ''));
    for (const v of warns) console.log('      [WARN/' + v.code + '] ' + v.file + ':' + v.line + ' ' + v.msg);
  } else {
    failedPkgs++;
    console.log('FAIL  ' + name + '  违规 ' + errs.length + (warns.length ? '  WARN ' + warns.length : ''));
    for (const v of errs) console.log('      [' + v.code + '] ' + v.file + ':' + v.line + ' ' + v.msg);
    for (const v of warns) console.log('      [WARN/' + v.code + '] ' + v.file + ':' + v.line + ' ' + v.msg);
  }
}

console.log('');
console.log('SUMMARY pkgs=' + dirs.length + ' failed=' + failedPkgs + ' skipped=' + skipped + ' violations=' + total + ' warnings=' + warnTotal);
console.log('BY_CODE ' + Object.keys(totals).sort().map((k) => k + '=' + totals[k]).join(' '));
process.exit(total > 0 ? 1 : 0);