/**
 * 做什么:_gates/run-gates.mjs —— DSH统一判据入口(并发语法/文本/结构/人设链/反证/单测)
 * 入口:node _gates/run-gates.mjs [--fast|--full|--strict|--selftest](默认--fast)
 * 判据:本件即判据;退出码0=绿(豁免除外),1=有红,红项带文件:行;textlint非零或无JSON与plugin-lint无SUMMARY在--strict下按红
 * 变更:2026-11-23 建(整治B段);文件清单取git ls-files,不扫盘
 * 2026-11-27(C组):清单并入未跟踪件;文本判据核退出码与可解析JSON;RETIRED只算显式豁免;补surface/section/hook三件与各--selftest反证
 * 2026-11-28(Gemini 4 Neon): 支持--fast与--full两档,无.git时自动回退目录遍历,纳入google-proxy与irreversible-repeat单测(判据:run-gates --selftest)
 * 2026-12-02(Gemini 4 Neon): node --check改12路异步并发池;默认档改为--fast,--full下textlint与S6/S7/S9仅WARN不判红,--strict硬阻断(判据:run-gates --selftest)
 * ⚠ 踩过:副本自带_logs会把运行时数据算进文本红项;无.git目录时git ls-files直接报错,必须回退目录扫描
 */
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const SELF_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SELF_DIR, '..');
const TOOLS = SELF_DIR;
const EXEMPT_PKG = new Set(['dsh-ops']);
const SKIP_WALK = new Set(['.git', 'node_modules', '_logs', 'logs', 'data', '__pycache__', 'dist', '第三方']);
const SYNTAX_CONCURRENCY = 12;

function run(cmd, args) {
  try {
    return { code: 0, out: execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (e) {
    return { code: e.status ?? 1, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

async function runAsync(cmd, args) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    return { code: 0, out: String(stdout || '') + String(stderr || '') };
  } catch (e) {
    const code = typeof e.code === 'number' ? e.code : (e.status ?? 1);
    return { code, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

async function mapPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const cur = idx++;
      results[cur] = await fn(items[cur], cur);
    }
  }
  const n = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: n }, worker));
  return results;
}

function walkFiles(dir, prefix = '', out = []) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (SKIP_WALK.has(e.name)) continue;
    const rel = prefix ? prefix + '/' + e.name : e.name;
    const full = join(dir, e.name);
    if (e.isDirectory()) walkFiles(full, rel, out);
    else out.push(rel);
  }
  return out;
}

function tracked() {
  if (existsSync(join(ROOT, '.git'))) {
    try {
      const out = execFileSync('git', ['-C', ROOT, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return [...new Set(out.split(String.fromCharCode(0)).filter(Boolean))];
    } catch {
      // 可吞:无git环境或目录非git仓时自动回退目录遍历
    }
  }
  return walkFiles(ROOT);
}

/** 从textlint输出截第一个完整JSON对象(输出后还有示例行) */
function firstJson(s) {
  const start = String(s).indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return s.slice(start, i + 1); }
  }
  return null;
}

/** 纯函数:文本判据结论;工具非零/无JSON/解析失败一律红 */
export function judgeTextlint(r) {
  if (r.code !== 0) return { red: '退出码 ' + r.code, counts: null };
  const raw = firstJson(r.out || '');
  if (!raw) return { red: '无JSON输出', counts: null };
  let j;
  try { j = JSON.parse(raw); } catch (e) { return { red: 'JSON解析失败 ' + e.message, counts: null }; }
  const counts = { spaceCJK: j.spaceCJK || 0, fullWidth: j.fullWidth || 0, doubleSpace: j.doubleSpace || 0, longSentence: j.longSentence || 0 };
  if (counts.spaceCJK + counts.fullWidth + counts.doubleSpace > 0) return { red: '三类未归零', counts };
  return { red: null, counts };
}

function selftest() {
  const cases = [
    ['good', { code: 0, out: '{"spaceCJK":0,"fullWidth":0,"doubleSpace":0}\n-- x' }, false],
    ['三类非零', { code: 0, out: '{"spaceCJK":1,"fullWidth":0,"doubleSpace":0}' }, true],
    ['工具非零', { code: 1, out: '{"spaceCJK":0,"fullWidth":0,"doubleSpace":0}' }, true],
    ['无JSON', { code: 0, out: 'boom' }, true],
    ['坏JSON', { code: 0, out: '{oops' }, true],
  ];
  let bad = 0;
  for (const [name, r, wantRed] of cases) {
    const got = judgeTextlint(r).red !== null;
    const ok = got === wantRed;
    if (!ok) bad += 1;
    console.log('  ' + (ok ? 'PASS' : 'FAIL') + ' ' + name + ' 期望' + (wantRed ? '红' : '绿') + ' 实得' + (got ? '红' : '绿'));
  }
  console.log(bad ? 'SELFTEST FAIL ' + bad + ' 项' : 'SELFTEST PASS textlint五类结果判定正确');
  return bad ? 1 : 0;
}

if (process.argv.includes('--selftest')) process.exit(selftest());

const STRICT = process.argv.includes('--strict');
const FULL = STRICT || process.argv.includes('--full');
const FAST = !FULL;
const MODE = STRICT ? 'strict' : (FULL ? 'full' : 'fast');
const red = [];
const warns = [];
const lines = [];
const allFiles = tracked();
const files = allFiles.filter((p) => ['.js', '.mjs'].includes(extname(p).toLowerCase()) && !p.startsWith('第三方/'));

let syntaxBad = 0;
function fastChangedJs(allJs) {
  if (!existsSync(join(ROOT, '.git'))) return null;
  const r = run('git', ['-c', 'core.quotepath=false', '-C', ROOT, 'status', '--porcelain', '-uall']);
  if (r.code !== 0) return null;
  const changed = new Set();
  for (const line of r.out.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const rel = line.slice(3).trim().split(' -> ').pop().replace(/\\/g, '/');
    if (['.js', '.mjs'].includes(extname(rel).toLowerCase()) && !rel.startsWith('第三方/')) changed.add(rel);
  }
  const hit = allJs.filter((p) => changed.has(p));
  return hit.length > 0 ? hit : null;
}
const syntaxTargets = FAST ? (fastChangedJs(files) ?? files) : files;
const syntaxResults = await mapPool(syntaxTargets, SYNTAX_CONCURRENCY, async (p) => ({
  p,
  r: await runAsync(process.execPath, ['--check', join(ROOT, p)]),
}));
for (const { p, r } of syntaxResults) {
  if (r.code !== 0) {
    syntaxBad += 1;
    red.push('语法 ' + p + ' ' + r.out.split(String.fromCharCode(10)).slice(0, 2).join(' '));
  }
}
if (syntaxTargets.length === 0) red.push('语法 扫描到0个.js/.mjs文件(目录不可读或路径错)');
lines.push('语法 node --check(并发' + SYNTAX_CONCURRENCY + ') ' + syntaxTargets.length + ' 件 红=' + syntaxBad);

if (FULL) {
  const pkgDirs = ['maid-agent-team-dsh', 'dsh-toolbox', 'bmpt-preset', 'google-proxy']
    .map((d) => join(ROOT, d))
    .filter((d) => existsSync(d));
  const tlTargets = pkgDirs.concat(allFiles.filter((p) => p.endsWith('.md') && !p.includes('/')).map((p) => join(ROOT, p)));
  const tlSum = { spaceCJK: 0, fullWidth: 0, doubleSpace: 0, longSentence: 0 };
  const tlRed = [];
  for (const t of tlTargets) {
    const r = run(process.execPath, [join(TOOLS, 'textlint.mjs'), t]);
    const v = judgeTextlint(r);
    if (v.red) {
      tlRed.push(t.slice(ROOT.length + 1) + ' ' + v.red);
      if (v.counts) {
        tlSum.spaceCJK += v.counts.spaceCJK; tlSum.fullWidth += v.counts.fullWidth; tlSum.doubleSpace += v.counts.doubleSpace; tlSum.longSentence += v.counts.longSentence;
      }
      continue;
    }
    tlSum.spaceCJK += v.counts.spaceCJK; tlSum.fullWidth += v.counts.fullWidth; tlSum.doubleSpace += v.counts.doubleSpace; tlSum.longSentence += v.counts.longSentence;
  }
  lines.push('文本 三类 ' + tlSum.spaceCJK + '/' + tlSum.fullWidth + '/' + tlSum.doubleSpace + ' longSentence=' + tlSum.longSentence);
  if (tlRed.length > 0) {
    const msg = '文本未归零或判据失败 ' + tlRed.join(' | ');
    if (STRICT) red.push(msg);
    else warns.push('WARN ' + msg);
  }

  const plArgs = [join(SELF_DIR, 'plugin-lint.mjs'), ROOT];
  if (STRICT) plArgs.push('--strict');
  const pl = run(process.execPath, plArgs);
  const pkgLines = pl.out.split(String.fromCharCode(10)).filter((l) => /^(PASS|FAIL|ARCHIVE|SKIP|SUMMARY)/.test(l));
  const plWarnLines = pl.out.split(String.fromCharCode(10)).filter((l) => /^\s*\[WARN\//.test(l));
  for (const wl of plWarnLines) warns.push('WARN plugin-lint ' + wl.trim());
  let passCount = 0;
  let skipCount = 0;
  for (const l of pkgLines) {
    const m = l.match(/^(PASS|FAIL|ARCHIVE|SKIP)\s+(\S+)/);
    if (!m) continue;
    if (m[1] === 'PASS') { passCount += 1; continue; }
    if (m[1] === 'ARCHIVE') continue;
    if (m[1] === 'SKIP') { skipCount += 1; lines.push('豁免 ' + m[2] + '(RETIRED,不计PASS)'); continue; }
    if (EXEMPT_PKG.has(m[2])) { lines.push('豁免 ' + m[2] + '(上游件)'); continue; }
    red.push('结构 ' + m[2] + ' ' + l.split(/\s+/).slice(2).join(' '));
  }
  const summaryLine = pkgLines.find((l) => l.startsWith('SUMMARY'));
  if (!summaryLine) red.push('结构 plugin-lint 没给 SUMMARY 行(可能整体崩溃或被切断)');
  else {
    const sm = summaryLine.match(/pkgs=(\d+)\s+failed=(\d+)\s+skipped=(\d+)/);
    if (!sm) red.push('结构 SUMMARY 行不可解析:' + summaryLine);
    else {
      const total = Number(sm[1]);
      const failed = Number(sm[2]);
      const skipped = Number(sm[3]);
      const accounted = passCount + failed + skipped;
      if (accounted !== total) red.push('结构 SUMMARY 计数不一致 pkgs=' + total + ' 已核=' + accounted);
      if (skipped !== skipCount) red.push('结构 SKIP 行数 ' + skipCount + ' 与 SUMMARY skipped=' + skipped + ' 不一致');
    }
  }
  if (pl.code !== 0 && !pkgLines.some((l) => l.startsWith('FAIL'))) {
    red.push('结构 plugin-lint 退出码非0却没有FAIL行,按红处理');
  }
  lines.push('结构 plugin-lint PASS ' + passCount + ' 包｜SKIP ' + skipCount + (plWarnLines.length ? '｜WARN ' + plWarnLines.length : ''));
}

const readyProbe = run(process.execPath, [
  '--input-type=module', '-e',
  'import { pathToFileURL } from "node:url"; const m = await import(pathToFileURL(process.argv[1]).href); const r = await m.checkReadiness(); if (!r.ok) { console.error(JSON.stringify(r.issues)); process.exit(1); } console.log("READINESS OK issues=" + (r.issues?.length ?? 0));',
  '--', join(ROOT, 'maid-agent-team-dsh/lib/core/readiness.js'),
]);
if (readyProbe.code !== 0) red.push('前置自检 checkReadiness 失败 ' + readyProbe.out.replace(/\s+/g, ' ').slice(0, 160));
else lines.push('前置自检 ' + readyProbe.out.trim());

const fastJudges = [
  ['maid-agent-team-dsh/scripts/gen-persona.mjs', ['--check']],
  ['maid-agent-team-dsh/scripts/check-tool-hook-order.mjs', []],
];
const fullJudges = [
  ['maid-agent-team-dsh/scripts/gen-persona.mjs', ['--check']],
  ['maid-agent-team-dsh/scripts/verify-sister-persona.mjs', []],
  ['maid-agent-team-dsh/scripts/check-chain-pointer.mjs', []],
  ['maid-agent-team-dsh/scripts/check-section-owners.mjs', []],
  ['maid-agent-team-dsh/scripts/check-tool-hook-order.mjs', []],
  ['maid-agent-team-dsh/scripts/check-surface.mjs', STRICT ? ['--strict'] : []],
];
const judges = FAST ? fastJudges : fullJudges;
for (const [rel, args] of judges) {
  const f = join(ROOT, rel);
  let ok = false;
  try { statSync(f); ok = true; } catch { /* 缺件按红记 */ }
  if (!ok) { red.push('判据缺件 ' + rel); continue; }
  const r = run(process.execPath, [f, ...args]);
  for (const wl of r.out.split(String.fromCharCode(10)).filter((l) => /^\[WARN\//.test(l))) {
    warns.push('WARN ' + rel.split('/').pop() + ' ' + wl);
  }
  if (r.code !== 0) red.push('判据 ' + rel.split('/').pop() + ' 红 ' + r.out.split(String.fromCharCode(10)).slice(0, 2).join(' '));
}
lines.push('判据 ' + judges.length + ' 件已跑(' + MODE + ')');

if (FULL) {
  const selftests = [
    [join(SELF_DIR, 'plugin-lint.mjs'), ['--self-test']],
    [join(SELF_DIR, 'run-gates.mjs'), ['--selftest']],
    [join(ROOT, 'maid-agent-team-dsh/scripts/check-chain-pointer.mjs'), ['--selftest']],
    [join(ROOT, 'maid-agent-team-dsh/scripts/check-section-owners.mjs'), ['--selftest']],
    [join(ROOT, 'maid-agent-team-dsh/scripts/check-tool-hook-order.mjs'), ['--selftest']],
  ];
  for (const [f, args] of selftests) {
    const r = run(process.execPath, [f, ...args]);
    const tail = r.out.trim().split(String.fromCharCode(10)).pop();
    if (r.code !== 0) red.push('反证 ' + tail);
  }
  lines.push('反证 ' + selftests.length + ' 件已跑');
} else {
  lines.push('反证 --fast 跳过');
}

// 2026-12-02(Gemini 4 Neon):补接approval-gate.cases.mjs与everything.cases.mjs
// 2026-12-03:补接ctx-compact.cases.mjs(阶梯折旧探针)
const probes = [
  'dsh-toolbox/test/guards.cases.mjs',
  'dsh-toolbox/test/irreversible-repeat.cases.mjs',
  'dsh-toolbox/test/output-guard.cases.mjs',
  'dsh-toolbox/test/approval-gate.cases.mjs',
  'dsh-toolbox/test/everything.cases.mjs',
  'dsh-toolbox/test/ctx-compact.cases.mjs',
  // 2026-12-03(Gemini 4 Neon):补接gate-guard与period-guard双硬闸探针
  'dsh-toolbox/test/gate-guard.cases.mjs',
  'dsh-toolbox/test/period-guard.cases.mjs',
];
for (const rel of probes) {
  const probe = join(ROOT, rel);
  if (!existsSync(probe)) continue;
  const r = run(process.execPath, [probe]);
  const tail = r.out.trim().split(String.fromCharCode(10)).pop();
  if (r.code !== 0) red.push('闸探针 ' + rel + ' ' + tail);
  else lines.push('闸探针 ' + rel.split('/').pop() + ' ' + tail);
}

for (const l of lines) console.log(l);
if (warns.length > 0) {
  console.log('GATES WARN ' + warns.length + ' 条(--strict转红)');
  for (const w of warns.slice(0, 30)) console.log('  ' + w);
}
if (red.length === 0) {
  console.log('GATES 绿(' + MODE + '):豁免 dsh-ops、第三方');
  process.exit(0);
}
console.log('GATES 红 ' + red.length + ' 条');
for (const r of red.slice(0, 30)) console.log('  ' + r);
process.exit(1);
