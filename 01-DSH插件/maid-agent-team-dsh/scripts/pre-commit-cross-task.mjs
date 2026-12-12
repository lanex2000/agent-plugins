#!/usr/bin/env node
/**
 * 做什么：pre-commit闸(B3)——一笔提交只准一个任务、别越scopes、提交信息合规
 * 入口：node scripts/pre-commit-cross-task.mjs --check <commit|--staged> [--scopes <json>]
 * scopes文件：{"t1":["lib/a.js"],"t2":["lib/c.js"]}；缺省读 $MAID_SCOPES或state/task-scopes.json
 * 判据：J4 ①两任务文件塞一笔→拒 ②缺「判据：」行→拒 ③正常→过；红＝rc≠0 或输出与预期不符
 * 变更：2026-10-29 P-019 新建(B3)
 * ⚠ 踩过：(无)
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const DATA_ROOT_DEFAULT = process.env.DSH_DATA_ROOT || join(homedir(), '.dsh');

const argv = process.argv.slice(2);
const opt = (k, d = '') => { const i = argv.indexOf(k); return i >= 0 ? (argv[i + 1] ?? d) : d; };
const commit = opt('--check');
const staged = argv.includes('--staged');
// 2026-11-27:头注释说默认读state/task-scopes.json,代码原来只认显式参数;
//   缺省时tasks为空、任何改动都直接PASS,等于闸没开
const scopesPath = opt('--scopes') || process.env.MAID_SCOPES
  || join(DATA_ROOT_DEFAULT, 'state', 'task-scopes.json');
const CWD = process.cwd();
const fails = [];

const git = (args) => execFileSync('git', ['-C', CWD].concat(args), { encoding: 'utf8' }).trim();

let touched = [];
let subject = '';
try {
  if (staged) {
    touched = git(['diff', '--cached', '--name-only']).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    subject = '(staged)';
  } else {
    if (!commit) { console.error('用法：--check <commit> 或 --staged'); process.exit(2); }
    touched = git(['show', '--pretty=format:', '--name-only', commit]).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    subject = git(['log', '-1', '--pretty=%s', commit]);
    const body = git(['log', '-1', '--pretty=%B', commit]);
    if (!/^(feat|fix|docs|refactor|test|chore|perf|build|ci|style|revert)\([^)]+\):/.test(subject)) fails.push('提交信息缺 type(scope): 前缀');
    if (!/判据[:：]/.test(body)) fails.push('提交信息缺「判据：」行');
  }
} catch (e) { console.error('git 调用失败：' + String(e && e.message)); process.exit(2); }

let scopes = {};
let scopesSource = scopesPath;
if (scopesPath && existsSync(scopesPath)) {
  try { scopes = JSON.parse(readFileSync(scopesPath, 'utf8')); } catch { fails.push('scopes 文件不是合法 JSON'); }
} else if (scopesPath && /^\s*\{/.test(scopesPath)) {
  // 2026-11-30(修4):允许直接传内联JSON,单人提交不必先落文件
  try { scopes = JSON.parse(scopesPath); } catch { fails.push('内联 scopes 不是合法 JSON'); }
}
// 2026-11-30(修):全仓没有任何工具写state/task-scopes.json ⇒ 原来任务表为空时一路ok:true假绿。
//   没显式给scopes时改读任务流现行的那条(scopes是maid_flow open时落的真值)
if (Object.keys(scopes).length === 0 && !opt('--scopes') && !process.env.MAID_SCOPES) {
  const flowDir = process.env.MAID_FLOW_DIR || join(DATA_ROOT_DEFAULT, 'flow');
  try {
    const cur = JSON.parse(readFileSync(join(flowDir, 'current.json'), 'utf8')).task;
    const rec = JSON.parse(readFileSync(join(flowDir, cur + '.json'), 'utf8'));
    if (rec && Array.isArray(rec.scopes) && rec.scopes.length) {
      scopes = { [cur]: rec.scopes };
      scopesSource = 'flow:' + cur;
    }
  } catch { /* 可吞:没有任务流就落到下面的 fail-closed */ }
}
if (Object.keys(scopes).length === 0) {
  // 2026-11-30(修4):fail-closed保留,但把退路写进提示
  fails.push('没有可用的scopes来源(state/task-scopes.json与任务流都没有):越界检查无法判定。'
    + '单人提交可传--scopes参数,文件或内联JSON都行,也可设环境变量MAID_SCOPES');
}
const norm = (s) => String(s).replace(/\\/g, '/').toLowerCase();
const tasks = Object.keys(scopes);
if (tasks.length) {
  const hitTasks = {};
  for (const f of touched) {
    const nf = norm(f);
    for (const t of tasks) {
      const own = (scopes[t] || []).map(norm);
      if (own.some((s) => nf === s || nf.startsWith(s.replace(/\/$/, '') + '/'))) (hitTasks[t] = hitTasks[t] || []).push(f);
    }
  }
  const ids = Object.keys(hitTasks);
  if (ids.length > 1) fails.push('一笔提交混了 ' + ids.length + ' 个任务：' + ids.map((t) => t + '(' + hitTasks[t].length + ')').join('／'));
  const outside = touched.filter((f) => !ids.some((t) => hitTasks[t].includes(f)));
  if (outside.length) fails.push('越界路径（不在任何声明的 scopes 内）：' + outside.join('、'));
}
const out = { ok: fails.length === 0, commit: commit || '(staged)', files: touched.length, tasks: Object.keys(scopes).length, scopesSource, fails };
console.log(JSON.stringify(out));
process.exit(fails.length ? 1 : 0);
