/**
 * 做什么:任务流记录(本机版Issue＋Review状态)；一条任务一个JSON，裁决追加jsonl，存放 ~/.dsh/flow/<task>.json 与 <task>.reviews.jsonl、current.json；不动git、不动任务板、不判代码对错
 * 入口:FLOW_DIR、load、save、rebuildReviews、open、resubmit、review、addCommit、status、VERDICTS
 * 判据:node --check；状态机只允许 pending→in_review→approved|changes_requested→(回 in_review)；红＝node --check失败或状态机断言不符
 * 变更:2026-11-28 增加 resubmit、禁覆写 approved；2026-12-01 inquiry 改可选；2026-12-12 原子落盘复用 atomic-fs、缺 writer 拒裁决、approved 禁 addCommit
 * ⚠ 踩过:状态机只允许 pending→in_review→approved|changes_requested(退回须带「文件:行号」)；task id 必须是 task-<数字>
 */
import { readFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteJson, atomicWriteText } from '../../../_shared/core/atomic-fs.mjs';
import { getDshHome } from '../../../_shared/core/dsh-paths.mjs';
import { assertFlowWritable } from './migration.js';
import { withLock } from './lock.js';

// === 目录与路径辅助 ===
export const FLOW_DIR = process.env.MAID_FLOW_DIR || join(getDshHome(), 'flow');
function activeFlowDir() { return process.env.MAID_FLOW_DIR || join(getDshHome(), 'flow'); }
const VERDICTS = new Set(['pending', 'in_review', 'approved', 'changes_requested']);

function ensureDir() { const d = activeFlowDir(); if (!existsSync(d)) mkdirSync(d, { recursive: true }); }
function pathOf(task) {
  if (!/^task-\d+$/.test(String(task || ''))) throw new Error('task id 必须是 task-<数字>，收到: ' + task);
  return join(activeFlowDir(), task + '.json');
}
function reviewsOf(task) { return join(activeFlowDir(), task + '.reviews.jsonl'); }
function lockKey(task) { return 'flow:' + String(task); }

/** 主状态唯一真源：损坏的json只读报错，绝不回空对象让调用方覆盖。 */
// === 主状态读写 ===
export function load(task) {
  const p = pathOf(task);
  if (!existsSync(p)) return null;
  const rec = JSON.parse(readFileSync(p, 'utf8'));
  if (!rec || typeof rec !== 'object') throw new Error('任务流状态不是对象：' + task);
  if (String(rec.task || '') !== String(task)) throw new Error('任务流状态与文件名taskId不符：' + task + ' ≠ ' + String(rec.task));
  return rec;
}

/** 唯一临时文件＋rename：半条json落不进正式状态文件。 */
export function save(rec) {
  ensureDir();
  return atomicWriteJson(pathOf(rec.task), rec, 2);
}

/** 侧车只记载taskId一致的行；串文件/乱入行不进状态。 */
// === 评审侧车日志 ===
function readReviews(task) {
  const p = reviewsOf(task);
  if (!existsSync(p)) return [];
  const out = [];
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row) continue;
    if (!row.task) { out.push({ ...row, task: String(task) }); continue; }
    if (String(row.task) === String(task)) out.push(row);
  }
  return out;
}

/** 侧车整份按主状态原子重建:主状态是真源,重试不会叠重复行。 */
function writeReviews(task, rec) {
  ensureDir();
  const body = (Array.isArray(rec.reviews) ? rec.reviews : [])
    .map((row) => JSON.stringify({ ...row, task: String(task) }) + '\n').join('');
  atomicWriteText(reviewsOf(task), body);
}

/** 主状态已写、侧车写入失败时的恢复口：锁内重读主状态再重建侧车；不在load里偷偷写盘。 */
export function rebuildReviews(task) {
  return withLock(lockKey(task), () => {
    const rec = load(task);
    if (!rec) throw new Error('没有这条任务流: ' + task);
    writeReviews(task, rec);
    return rec;
  });
}

function sameReview(a, b) {
  return String(a.task || '') === String(b.task || '')
    && String(a.ts || '') === String(b.ts || '')
    && String(a.verdict || '') === String(b.verdict || '')
    && String(a.reviewer || '') === String(b.reviewer || '')
    && JSON.stringify(a.notes || []) === JSON.stringify(b.notes || []);
}

/** 内容级核对:task/ts/verdict/reviewer/notes逐条比,不只看行数。 */
function sidecarCheck(rec) {
  const rows = readReviews(rec.task);
  const want = Array.isArray(rec.reviews) ? rec.reviews : [];
  const issues = [];
  const n = Math.max(rows.length, want.length);
  for (let i = 0; i < n; i += 1) {
    if (!rows[i]) { issues.push('缺侧车行#' + (i + 1)); continue; }
    if (!want[i]) { issues.push('多侧车行#' + (i + 1)); continue; }
    if (!sameReview(want[i], rows[i])) issues.push('内容不符#' + (i + 1));
  }
  return { sidecar: rows.length, consistent: issues.length === 0, issues };
}

// === 当前任务指针 ===
function setCurrent(task) {
  return withLock('flow:current', () => {
    ensureDir();
    atomicWriteJson(join(activeFlowDir(), 'current.json'), { task }, 2);
  });
}

const SLEEP_BUF = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

function sleepSync(ms) {
  if (SLEEP_BUF) {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
    return;
  }
  const until = Date.now() + ms;
  while (Date.now() < until) { /* fallback spin */ }
}

function renameWithRetry(from, to) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      const code = e?.code;
      if ((code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') && attempt < 2) {
        sleepSync(25 * (attempt + 1));
        continue;
      }
      throw e;
    }
  }
}

function snapshotCurrent() {
  const target = join(activeFlowDir(), 'current.json');
  try { return { exists: true, raw: readFileSync(target, 'utf8') }; } catch (e) {
    if (e && e.code === 'ENOENT') return { exists: false, raw: '' };
    return null;
  }
}
function restoreCurrent(snap, expectedTask = '') {
  if (!snap) return;
  const target = join(activeFlowDir(), 'current.json');
  try {
    withLock('flow:current', () => {
      if (expectedTask) {
        let curTask = '';
        try {
          const parsed = JSON.parse(readFileSync(target, 'utf8'));
          curTask = parsed && typeof parsed === 'object' ? String(parsed.task || '') : '';
        } catch (e) {
          if (e && e.code !== 'ENOENT') return;
        }
        if (curTask !== String(expectedTask)) return;
      }
      if (snap.exists) {
        ensureDir();
        atomicWriteText(target, snap.raw);
      } else {
        rmSync(target, { force: true });
      }
    });
  } catch (err) {
    console.warn?.('[maid-flow] restoreCurrent 回滚失败: ' + String((err && err.message) || err));
  }
}

function currentTask() {
  const p = join(activeFlowDir(), 'current.json');
  if (!existsSync(p)) return '';
  try { return JSON.parse(readFileSync(p, 'utf8')).task || ''; } catch { return ''; }
}

/** 开工:登记验收判据、写作用域、审查人。scopes必须是数组，不许空(空＝没隔离，直接拒)。 */
// === 任务流状态操作 ===
export function open({ task, acceptance, scopes, reviewer, inquiry = '', writer = '', priority = 'P2', base = '', force = false }) {
  assertFlowWritable('open');
  const whoWrites = String(writer || '').trim();
  const whoReviews = String(reviewer || '').trim();
  if (!whoWrites) throw new Error('open必须有writer:写这单的人不能空着绕过自审闸');
  if (!whoReviews) throw new Error('必须有 reviewer（写的人不许自审）');
  if (whoWrites === whoReviews) throw new Error('writer与reviewer不能是同一个:写的人不许自审');
  if (!Array.isArray(scopes) || scopes.length === 0) throw new Error('scopes 不能为空：空作用域等于没隔离');
  if (scopes.some((s) => !String(s ?? '').trim())) throw new Error('scopes 不能包含空项：空作用域等于放开仓根');
  if (!Array.isArray(acceptance) || acceptance.length === 0) throw new Error('acceptance 不能为空：没有判据的活不许开工');
  const inquiryPath = String(inquiry || '').trim();
  if (inquiryPath) {
    if (!existsSync(inquiryPath)) throw new Error('inquiry 指向的问询件不存在：' + inquiryPath);
    if (statSync(inquiryPath).isDirectory()) throw new Error('inquiry 必须指向文件，不能是目录：' + inquiryPath);
  }
  return withLock(lockKey(task), () => {
    const existed = existsSync(pathOf(task));
    if (existed && !force) throw new Error('任务已存在，重复open默认拒绝：' + task + '（确要重开须显式force，并先处理旧裁决侧车）');
    const now = new Date().toISOString();
    const rec = {
      task, priority, acceptance, scopes, reviewer: whoReviews, inquiry: inquiryPath, writer: whoWrites, base_commit: base,
      verdict: 'in_review', round: 1, opened: now, updated: now, commits: [], reviews: [],
    };
    let mainArchive = '';
    let sideArchive = '';
    let currentUpdated = false;
    const currentSnap = snapshotCurrent();
    try {
      if (existed) {
        mainArchive = pathOf(task) + '.' + Date.now() + '.' + randomUUID().slice(0, 8) + '.old.json';
        renameWithRetry(pathOf(task), mainArchive);
      }
      if (existsSync(reviewsOf(task))) {
        sideArchive = reviewsOf(task) + '.' + Date.now() + '.' + randomUUID().slice(0, 8) + '.old.jsonl';
        renameWithRetry(reviewsOf(task), sideArchive);
      }
      save(rec);
      currentUpdated = true;
      setCurrent(task);
    } catch (e) {
      try {
        if (mainArchive) renameWithRetry(mainArchive, pathOf(task));
        else if (existsSync(pathOf(task))) rmSync(pathOf(task), { force: true });
      } catch (rbErr) {
        console.warn?.('[maid-flow] open 主状态回滚失败(' + task + '): ' + String((rbErr && rbErr.message) || rbErr));
      }
      try {
        if (sideArchive) renameWithRetry(sideArchive, reviewsOf(task));
      } catch (rbErr) {
        console.warn?.('[maid-flow] open 侧车回滚失败(' + task + '): ' + String((rbErr && rbErr.message) || rbErr));
      }
      if (currentUpdated) restoreCurrent(currentSnap, task);
      throw e;
    }
    return rec;
  });
}

export function resubmit({ task, note = '' }) {
  assertFlowWritable('resubmit');
  return withLock(lockKey(task), () => {
    const rec = load(task);
    if (!rec) throw new Error('没有这条任务流: ' + task);
    if (rec.verdict === 'approved') throw new Error('任务已approved终态,禁止重提');
    if (rec.verdict !== 'changes_requested') throw new Error('仅changes_requested状态允许修完重提审核,当前:' + rec.verdict);
    rec.verdict = 'in_review';
    rec.updated = new Date().toISOString();
    if (note) rec.resubmitNote = String(note);
    save(rec);
    return rec;
  });
}

/** 裁决:approve | changes_requested。退回时notes必须带 文件:行号(协议硬要求)。 */
export function review({ task, verdict, notes = [], reviewer }) {
  assertFlowWritable('review');
  return withLock(lockKey(task), () => {
    const rec = load(task);
    if (!rec) throw new Error('没有这条任务流: ' + task);
    if (rec.verdict === 'approved') throw new Error('任务已approved终态,禁止覆写');
    if (rec.verdict !== 'in_review') throw new Error('仅in_review状态允许裁决,当前:' + rec.verdict);
    const normVerdict = verdict === 'approved' ? 'approve' : verdict;
    if (!['approve', 'changes_requested'].includes(normVerdict)) throw new Error('verdict 只能是 approve / approved / changes_requested');
    const who = String(reviewer || rec.reviewer || '').trim();
    if (!who) throw new Error('必须指定reviewer');
    const writer = String(rec.writer || '').trim();
    if (!writer) throw new Error('任务流缺少 writer，拒绝裁决');
    if (who === writer) throw new Error('写的人不许自审');
    if (normVerdict === 'changes_requested') {
      if (!Array.isArray(notes) || notes.length === 0) throw new Error('退回意见notes不能为空(至少1条且带文件:行号)');
      const bad = notes.filter((n) => !/:\d+/.test(String(n)));
      if (bad.length) throw new Error('退回意见必须带文件:行号,缺行号的有:' + JSON.stringify(bad));
    }
    const entry = { task: String(task), ts: new Date().toISOString(), reviewer: who, verdict: normVerdict, notes };
    if (!Array.isArray(rec.reviews)) rec.reviews = [];
    rec.reviews.push(entry);
    rec.verdict = normVerdict === 'approve' ? 'approved' : 'changes_requested';
    if (normVerdict === 'changes_requested') rec.round += 1;
    rec.updated = entry.ts;
    save(rec);
    try {
      writeReviews(task, rec);
    } catch (e) {
      throw new Error('裁决已写入主状态,但侧车重建失败(可调rebuildReviews恢复):' + String((e && e.message) || e));
    }
    return rec;
  });
}

export function addCommit(task, sha) {
  assertFlowWritable('addCommit');
  return withLock(lockKey(task), () => {
    const rec = load(task);
    if (!rec) throw new Error('没有这条任务流: ' + task);
    if (rec.verdict === 'approved') throw new Error('任务已approved终态,禁止追加commit');
    rec.commits = [...(rec.commits || []), sha];
    rec.updated = new Date().toISOString();
    save(rec);
    return rec;
  });
}

export function status(task) {
  const t = task || currentTask();
  if (!t) return { ok: false, msg: '没有当前任务流；先 maid-flow open' };
  return withLock(lockKey(t), () => {
    const rec = load(t);
    if (!rec) return { ok: false, msg: '没有当前任务流；先 maid-flow open' };
    const check = sidecarCheck(rec);
    return {
      ok: true, task: rec.task, verdict: rec.verdict, round: rec.round, reviewer: rec.reviewer,
      scopes: rec.scopes, acceptance: rec.acceptance, commits: rec.commits,
      reviews: (rec.reviews || []).map((r) => ({ ts: r.ts, verdict: r.verdict, n: (r.notes || []).length })),
      sidecar: check.sidecar,
      consistent: check.consistent,
      sidecarIssues: check.issues,
    };
  });
}
export { VERDICTS };
