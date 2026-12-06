/**
 * 做什么:任务流记录(本机版Issue＋Review状态)。一条任务一个JSON，裁决追加jsonl。
 * 存放:~/.dsh/flow/<task>.json ＋ <task>.reviews.jsonl ＋ current.json(当前任务指针)
 * 不许做:不动git、不动任务板(team_task_*)、不判代码对错。
 * 判据:store.test.mjs；状态机只允许pending→in_review→approved|changes_requested→(回in_review)；红＝node --check失败或状态机断言不符
 * 入口:FLOW_DIR/load/save/open/review/addCommit/status(setCurrent只在本件内被open调,不外导出)。
 * 变更:2026-11-24 自审闸补writer字段(此前rec.writer从未落,判据恒不生效);单格不传writer即不拦
 * 2026-11-28(Gemini 4 Neon): 增加resubmit重提审核转换,禁覆写approved终态,changes_requested强校验非空notes(判据:node --check)
 * 2026-12-01(Gemini 4 Neon): open中inquiry改为可选(传非空路径时仍校验存在),保留writer!==reviewer防自审底线
 * 变更:2026-10-30 补「入口」「变更」「⚠ 踩过」(行为未改)；2026-11-06 删未用的getCurrent、setCurrent收为内部
 *       2026-11-07 补回内部currentTask():11-06 删getCurrent时漏改status里的调用，导致钩子ReferenceError
 * ⚠ 踩过:状态机只允许pending→in_review→approved|changes_requested(退回须带「文件:行号」)；task id必须是task-<数字>。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertFlowWritable } from './migration.js';
import { withLock } from './lock.js';

export const FLOW_DIR = process.env.MAID_FLOW_DIR || join(homedir(), '.dsh', 'flow');
function activeFlowDir() { return process.env.MAID_FLOW_DIR || FLOW_DIR; }
const VERDICTS = new Set(['pending', 'in_review', 'approved', 'changes_requested']);

function ensureDir() { const d = activeFlowDir(); if (!existsSync(d)) mkdirSync(d, { recursive: true }); }
function pathOf(task) {
  if (!/^task-\d+$/.test(String(task || ''))) throw new Error('task id 必须是 task-<数字>，收到: ' + task);
  return join(activeFlowDir(), task + '.json');
}
function reviewsOf(task) { return join(activeFlowDir(), task + '.reviews.jsonl'); }
function lockKey(task) { return 'flow:' + String(task); }
function tempOf(target) { return target + '.' + process.pid + '.' + randomUUID() + '.tmp'; }

/** 主状态唯一真源：损坏的json只读报错，绝不回空对象让调用方覆盖。 */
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
  const target = pathOf(rec.task);
  const temporary = tempOf(target);
  try {
    writeFileSync(temporary, JSON.stringify(rec, null, 2) + '\n', 'utf8');
    renameSync(temporary, target);
  } catch (e) {
    try { rmSync(temporary, { force: true }); } catch { /* 可吞：临时文件清不掉不影响原错误 */ }
    throw e;
  }
  return rec;
}

/** 侧车只记载taskId一致的行；串文件/乱入行不进状态。 */
function readReviews(task) {
  const p = reviewsOf(task);
  if (!existsSync(p)) return [];
  const out = [];
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row) continue;
    // 改前写的旧行没有task字段:文件本身按taskId命名,按本文件归属接受并补齐标签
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
  const target = reviewsOf(task);
  const temporary = tempOf(target);
  try {
    writeFileSync(temporary, body, 'utf8');
    renameSync(temporary, target);
  } catch (e) {
    try { rmSync(temporary, { force: true }); } catch { /* 可吞：临时文件清不掉不影响原错误 */ }
    throw e;
  }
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

function setCurrent(task) {
  ensureDir();
  const target = join(activeFlowDir(), 'current.json');
  const temporary = tempOf(target);
  try {
    writeFileSync(temporary, JSON.stringify({ task }, null, 2) + '\n', 'utf8');
    renameSync(temporary, target);
  } catch (e) {
    try { rmSync(temporary, { force: true }); } catch { /* 可吞：临时文件清不掉不影响原错误 */ }
    throw e;
  }
}

/** force重开失败时把当前指针还原成调用前快照;快照读不到(如路径被占成目录)就不动,不盖主错。 */
function snapshotCurrent() {
  const target = join(activeFlowDir(), 'current.json');
  try { return { exists: true, raw: readFileSync(target, 'utf8') }; } catch (e) {
    if (e && e.code === 'ENOENT') return { exists: false, raw: '' };
    return null;
  }
}
function restoreCurrent(snap) {
  if (!snap) return;
  const target = join(activeFlowDir(), 'current.json');
  try {
    if (snap.exists) writeFileSync(target, snap.raw, 'utf8');
    else rmSync(target, { force: true });
  } catch { /* 可吞：当前指针还原失败不盖住主错 */ }
}

/** 读当前任务指针:status() 无参时靠它；2026-11-06 删掉getCurrent时漏改了status里的调用 */
function currentTask() {
  const p = join(activeFlowDir(), 'current.json');
  if (!existsSync(p)) return '';
  try { return JSON.parse(readFileSync(p, 'utf8')).task || ''; } catch { return ''; }
}

/** 开工:登记验收判据、写作用域、审查人。scopes必须是数组，不许空(空＝没隔离，直接拒)。 */
export function open({ task, acceptance, scopes, reviewer, inquiry = '', writer = '', priority = 'P2', base = '', force = false }) {
  assertFlowWritable('open');
  const whoWrites = String(writer || '').trim();
  const whoReviews = String(reviewer || '').trim();
  // writer必填且不得与reviewer同人;单格也不再靠writer空绕过自审闸
  if (!whoWrites) throw new Error('open必须有writer:写这单的人不能空着绕过自审闸');
  if (!whoReviews) throw new Error('必须有 reviewer（写的人不许自审）');
  if (whoWrites === whoReviews) throw new Error('writer与reviewer不能是同一个:写的人不许自审');
  if (!Array.isArray(scopes) || scopes.length === 0) throw new Error('scopes 不能为空：空作用域等于没隔离');
  if (!Array.isArray(acceptance) || acceptance.length === 0) throw new Error('acceptance 不能为空：没有判据的活不许开工');
  // 2026-12-01(Gemini 4 Neon): inquiry改为可选，仅在显式传入非空路径时校验文件存在
  const inquiryPath = String(inquiry || '').trim();
  if (inquiryPath && !existsSync(inquiryPath)) throw new Error('inquiry 指向的问询件不存在：' + inquiryPath);
  // 锁内重读存在性:并发两次open同一task只许一个落盘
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
    const currentSnap = existed ? snapshotCurrent() : null;
    try {
      // 旧主状态与侧车先留档再写新件;任一步失败按下面catch回滚,不留半重开
      if (existed) {
        mainArchive = pathOf(task) + '.' + Date.now() + '.' + randomUUID().slice(0, 8) + '.old.json';
        renameSync(pathOf(task), mainArchive);
      }
      if (existsSync(reviewsOf(task))) {
        sideArchive = reviewsOf(task) + '.' + Date.now() + '.' + randomUUID().slice(0, 8) + '.old.jsonl';
        renameSync(reviewsOf(task), sideArchive);
      }
      save(rec);
      setCurrent(task);
    } catch (e) {
      try {
        if (mainArchive) renameSync(mainArchive, pathOf(task));
        // 首次open没有旧主状态可还原:save成功后setCurrent失败,必须删掉本次新建的主状态
        else if (!existed && existsSync(pathOf(task))) rmSync(pathOf(task), { force: true });
        else if (existed) rmSync(pathOf(task), { force: true });
      } catch { /* 可吞：回滚失败不盖主错 */ }
      try { if (sideArchive) renameSync(sideArchive, reviewsOf(task)); } catch { /* 可吞：回滚失败不盖主错 */ }
      restoreCurrent(currentSnap);
      throw e;
    }
    return rec;
  });
}

/** 裁决:approve | changes_requested。退回时notes必须带 文件:行号(协议硬要求)。 */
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

export function review({ task, verdict, notes = [], reviewer }) {
  assertFlowWritable('review');
  return withLock(lockKey(task), () => {
    const rec = load(task);
    if (!rec) throw new Error('没有这条任务流: ' + task);
    if (rec.verdict === 'approved') throw new Error('任务已approved终态,禁止覆写');
    // 2026-11-29:退回后必须先resubmit回in_review才能再审，否则一轮接一轮的裁决会盖掉待改状态
    if (rec.verdict !== 'in_review') throw new Error('仅in_review状态允许裁决,当前:' + rec.verdict);
    const normVerdict = verdict === 'approved' ? 'approve' : verdict;
    if (!['approve', 'changes_requested'].includes(normVerdict)) throw new Error('verdict 只能是 approve / approved / changes_requested');
    const who = String(reviewer || rec.reviewer || '').trim();
    if (!who) throw new Error('必须指定reviewer');
    if (rec.writer && who === rec.writer) {
      throw new Error('写的人不许自审');
    }
    if (normVerdict === 'changes_requested') {
      if (!Array.isArray(notes) || notes.length === 0) throw new Error('退回意见notes不能为空(至少1条且带文件:行号)');
      const bad = notes.filter((n) => !/:\d+/.test(String(n)));
      if (bad.length) throw new Error('退回意见必须带文件:行号,缺行号的有:' + JSON.stringify(bad));
    }
    const entry = { task: String(task), ts: new Date().toISOString(), reviewer: who, verdict: normVerdict, notes };
    rec.reviews.push(entry);
    rec.verdict = normVerdict === 'approve' ? 'approved' : 'changes_requested';
    if (verdict === 'changes_requested') rec.round += 1;
    rec.updated = entry.ts;
    // 可恢复写序:主状态先原子落盘,侧车随后按主状态整份重建;侧车丢了可重建成一致,
    // 反过来先写侧车后写主状态会留下孤儿approved。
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
      // 侧车只做核对，不反过来改主状态；不一致时列出内容级差异，由rebuildReviews显式恢复
      // 2026-11-27:用rec.task而不是入参task——无参调用时task是undefined,pathOf会直接抛
      sidecar: check.sidecar,
      consistent: check.consistent,
      sidecarIssues: check.issues,
    };
  });
}
export { VERDICTS };
