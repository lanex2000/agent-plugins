#!/usr/bin/env node
/**
 * 做什么：check-hooks-sync.mjs —— 六仓 .githooks 与「单一真源」逐字节一致性判据（2026-10-28 T12）
 * 入口：node _shared/core/check-hooks-sync.mjs [--verbose]
 * 判据：①REQUIRED 列的 5 个仓各须设着 core.hooksPath——少一个即 FAIL
 *       （有人 unset hooksPath = 闸静默消失，必须红）；
 *       ②每个仓 hooksPath 目录存在（设了但目录不在 = 静默放行，必须红）；
 *       ③真源（dev-standards/templates/.githooks）里的每个 hook 文件（无扩展名者）
 *          与各仓同名文件摘掉 maid-flow 标记块后 sha16 全等；缺文件或不等 = FAIL。
 *          全绿 exit 0，任一红 exit 1。
 *       反证（变异）：往真源 pre-commit 末尾加一行注释 → 本判据必 FAIL；改回 → 必 PASS。
 *          指向变异副本：HOOKS_SYNC_TEMPLATE=<目录>。
 * 口径：真源默认 E:/Dev/Projects/dev-standards/templates/.githooks（dev-standards 自己的
 *       core.hooksPath 就指向它）；扫描根见 ROOTS，深度 4，排除 node_modules 等。
 *       只比 hook 文件（无扩展名），不比 sync-hooks.sh / *.md 这类辅助件。
 * 变更：2026-10-28 建(大更新计划 §5/§6 裁决 G2:不动钩子内容,只补核它的固定件)
 * 2026-11-28(Gemini 4 Neon): 清理注释与扫描根中的桌面绝对路径以符合P-078(判据:check-no-desktop-abs.mjs)
 * 踩过：①2026-10-28 12:26 真源 pre-commit 由 3737B 改到 3956B，六仓已同步 ⇒ 旧哈希
 *         a835287a7638467d 作废，所以本判据只比「当前真源」，不写死哈希；
 *       ②worktree 的 .git 是文件不是目录，本件直接跳过（演练时属预期）。
 * ⚠ 踩过：真源改过后旧哈希作废——判据只比「当前真源」、不写死哈希；worktree 的 .git 是文件不是目录，跳过属预期（2026-10-28 12:26 实测）。
 * ⚠ 2026-11-01：原先的 MIN_REPOS=6 已失真（旧归档文档合订仓 归档后只剩 5 仓），改成 REQUIRED 点名；
 *   另 DSH-Plugins 钩子里有 maid-flow 注入块，逐字节必红 ⇒ 比字节前先摘块，块外的内容改一个字节仍必红。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, basename } from 'node:path';

const TEMPLATE = process.env.HOOKS_SYNC_TEMPLATE || 'E:/Dev/Projects/dev-standards/templates/.githooks';
/** 必须仍设着 hooksPath 的仓：少一个＝有人 unset 了闸，必须红。
 *  ⚠ 2026-11-01 实测基线是 5 个：旧归档文档合订仓 已归档，原先第 6 个随之消失。 */
const REQUIRED = (process.env.HOOKS_SYNC_REPOS || [
  '<USERPROFILE>/.astrbot/data/plugins',
  'E:/Dev/DSH-Plugins',
  'E:/Dev/Projects/dev-standards',
  'E:/Dev/Projects/pc-registry',
].join(',')).split(',').map((s) => s.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase());
const normRepo = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const VERBOSE = process.argv.includes('--verbose');
const ROOTS = ['E:/Dev', '<USERPROFILE>/.dsh', '<USERPROFILE>/.astrbot', '<USERPROFILE>/Documents', 'D:/AstrBot'];
const PRUNE = new Set(['node_modules', '.venv', '__pycache__', 'site-packages', 'dist', 'build', '.cache']);
/** maid-flow 装的块是设计内的合法附加（写作用域/提交信息闸），比字节前先摘掉；
 *  空行只是排版：摘块必然留下边界空行，所以连空行一起抹掉再比，代码行一个字节都不放过 */
const stripFlow = (text) => {
  const out = [];
  let inBlock = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('# >>> maid-flow')) { inBlock = true; continue; }
    if (inBlock) { if (line.startsWith('# <<< maid-flow')) inBlock = false; continue; }
    out.push(line);
  }
  return out.map((l) => l.replace(/\s+$/, '')).filter((l) => l !== '').join('\n') + '\n';
};
const sha16 = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const sha16Of = (p) => sha16(stripFlow(readFileSync(p, 'utf8')));
const isHookName = (n) => !n.includes('.') && !n.startsWith('.');
const fail = [];

function findRepoDirs(root, maxDepth) {
  const out = [];
  if (!existsSync(root)) return out;
  const walk = (dir, depth) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (entries.some((e) => e.name === '.git')) out.push(dir);
    if (depth >= maxDepth) return;
    for (const e of entries) {
      if (!e.isDirectory() || e.name === '.git' || PRUNE.has(e.name)) continue;
      walk(join(dir, e.name), depth + 1);
    }
  };
  walk(root, 0);
  return out;
}

function hooksPathOf(repo) {
  const cfg = join(repo, '.git', 'config');
  if (!existsSync(cfg)) return '';
  const m = readFileSync(cfg, 'utf8').match(/^\s*hooksPath\s*=\s*(.+)$/m);
  return m ? m[1].trim() : '';
}

function bail(msg, why) {
  console.log('[hooks-sync] ' + msg);
  console.log('FAIL 0 repos / 0 files / 1 问题（' + why + '）');
  process.exit(1);
}

if (!existsSync(TEMPLATE)) bail('真源目录不存在：' + TEMPLATE, '真源缺失');
const hookFiles = readdirSync(TEMPLATE).filter((n) => isHookName(n) && statSync(join(TEMPLATE, n)).isFile());
if (!hookFiles.length) bail('真源里没有 hook 文件：' + TEMPLATE, '真源无 hook');
const want = new Map(hookFiles.map((n) => [n, sha16Of(join(TEMPLATE, n))]));
console.log('[hooks-sync] 真源 ' + TEMPLATE + ' → ' + hookFiles.map((n) => n + '=' + want.get(n)).join(' '));

const repos = [];
for (const root of ROOTS) repos.push(...findRepoDirs(root, 4));
let checked = 0, files = 0;
const seen = new Set();
for (const repo of repos.sort()) {
  const rel = hooksPathOf(repo);
  if (!rel || seen.has(repo)) continue;
  seen.add(repo);
  const dir = join(repo, rel);
  if (!existsSync(dir)) {
    fail.push(repo + '：hooksPath=' + rel + ' 但目录不存在（闸静默放行）');
    console.log('[hooks-sync] ' + repo + '  hooksPath=' + rel + '  DIR-MISSING  FAIL');
    continue;
  }
  checked++;
  let bad = 0;
  for (const [name, expect] of want) {
    const p = join(dir, name);
    files++;
    if (!existsSync(p)) {
      fail.push(repo + '：缺 ' + name);
      bad++;
      console.log('[hooks-sync] ' + repo + '  ' + name + '  MISSING  FAIL（期望 ' + expect + '）');
      continue;
    }
    const got = sha16Of(p);
    if (got !== expect) {
      fail.push(repo + '：' + name + ' ' + got + ' ≠ 真源 ' + expect);
      bad++;
      console.log('[hooks-sync] ' + repo + '  ' + name + '  ' + got + '  MISMATCH(期望 ' + expect + ')');
    }
  }
  if (VERBOSE) console.log('[hooks-sync] ' + repo + '  hooksPath=' + rel + '  ' + (bad ? 'FAIL' : 'OK') + '（' + hookFiles.length + ' 个 hook）');
}
const seenNorm = new Set([...seen].map(normRepo));
for (const need of REQUIRED) {
  if (!seenNorm.has(need)) fail.push(need + '：没设 core.hooksPath（闸静默消失）');
}

const summary = checked + ' repos / ' + files + ' files / ' + fail.length + ' 问题';
console.log('[hooks-sync] ' + summary);
for (const f of fail) console.log('[hooks-sync] ✗ ' + f);
console.log((fail.length ? 'FAIL ' : 'PASS ') + summary);
process.exit(fail.length ? 1 : 0);
