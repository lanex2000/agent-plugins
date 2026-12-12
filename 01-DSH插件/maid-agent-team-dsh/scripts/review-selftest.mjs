#!/usr/bin/env node
/**
 * 做什么：review-gate自测：纯函数判定＋落盘回读(轮次/未approved不许complete/改动卡)
 * 入口：node scripts/review-selftest.mjs
 * 判据：全绿rc=0并打印[OK]review判据N/N(项数按实际计数)；构造失败输入rc≠0；红＝rc≠0或输出与预期不符
 * 变更：2026-10-30 补五段头(行为未改)
 * 2026-11-28(Gemini 4 Neon): 对齐v4终态保护(approved禁覆写),并发用例改测changes_requested并新增终态覆写拦截断言
 * ⚠ 踩过：(无)
 */

// 判据：node scripts/review-selftest.mjs → 全绿rc=0；反例构造失败输入 → rc≠0
// review-gate自测(纯函数 + 落盘回读)，exit 0 即通过
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reviewGate, record, latest, completeAllowed, changeCard } from '../lib/modules/review.js';

const fails = [];
let total = 0;   // 2026-11-24:原来写死「11/11」,实际只有10项 —— 改成计数,免得再加用例就漂
const eq = (ok, label) => { total += 1; if (!ok) fails.push(label); };
eq(reviewGate({ verdict: 'approved' }).ok === true, 'approved 应合法');
eq(reviewGate({ verdict: 'changes_requested', notes: [] }).ok === false, '退回无 notes 应拒');
eq(reviewGate({ verdict: 'changes_requested', notes: ['没位置'] }).ok === false, '退回缺文件:行号应拒');
eq(reviewGate({ verdict: 'changes_requested', notes: ['lib/a.js:12 这里'] }).ok === true, '退回带位置应合法');

const d = mkdtempSync(join(tmpdir(), 'maid-review-'));
try {
  record(d, { taskId: 't1', verdict: 'changes_requested', notes: ['lib/a.js:12 x'], reviewer: 'b' });
  eq(latest(d, 't1').round === 1, 'round 应从 1 起');
  eq(completeAllowed(d, 't1').ok === false, '未 approved 不许 complete');
  record(d, { taskId: 't1', verdict: 'approved', reviewer: 'b' });
  eq(latest(d, 't1').round === 2, 'round 应递增');
  eq(completeAllowed(d, 't1').ok === true, 'approved 应放行');
  const card = changeCard({ taskId: 't1', commit: 'abc1234', statLines: ['1 file changed', ' lib/a.js | 2 +-'], scopes: ['lib/a.js'] });
  eq(card.ok === true && card.files === 1, '改动卡应命中 scope');
  const cardDot = changeCard({ taskId: 't1', commit: 'abc1234', touched: ['lib/a.js', 'lib/sub/very/long/path/file.js'], scopes: ['./lib/'] });
  eq(cardDot.ok === true && cardDot.files === 2 && cardDot.hit === 1, '改动卡应去前导./并支持touched列表');
  const manyFiles = Array.from({ length: 35 }, (_, i) => 'other/f' + i + '.js');
  const cardCap = changeCard({ taskId: 't1', commit: 'abc1234', touched: manyFiles, scopes: ['lib/'] });
  eq(cardCap.ok === false && cardCap.outOfScope.length === 35 && cardCap.text.includes('...共35项'), '改动卡越界展示应截断并附...共N项');
} finally { rmSync(d, { recursive: true, force: true }); }

// 并发record:round按锁内重读递增,5条记录的round不能重复
{
  const rd = mkdtempSync(join(tmpdir(), 'maid-review-conc-'));
  try {
    await Promise.all(Array.from({ length: 5 }, () => Promise.resolve()
      .then(() => record(rd, { taskId: 'c1', verdict: 'changes_requested', notes: ['lib/a.js:1 并发'], reviewer: 'r' }))));
    const rows = readFileSync(join(rd, 'state', 'reviews-c1.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    eq(rows.length === 5, '并发record应留5行');
    eq(new Set(rows.map((r) => r.round)).size === 5, '并发record的round应互不重复');
    eq(latest(rd, 'c1').round === 5, '并发record后末行round应为5');
  } finally { rmSync(rd, { recursive: true, force: true }); }
}

// flow store:并发review/addCommit、force留档与失败回滚、writer拒绝
const flowDir = mkdtempSync(join(tmpdir(), 'maid-flow-'));
process.env.MAID_FLOW_DIR = flowDir;
const store = await import('../lib/flow/store.js');
const inquiry = join(flowDir, 'inquiry.md');
writeFileSync(inquiry, '问询件\n', 'utf8');
const baseOpen = { acceptance: ['node --check'], scopes: ['lib/'], reviewer: 'reviewer-1', inquiry, writer: 'writer-1' };
try {
  store.open({ task: 'task-1', ...baseOpen });
  // 并发裁决:主状态与侧车都要5条,且内容级一致,不能主状态只留后写者
  // 2026-11-29:退回后必须resubmit才能再裁，故改成5轮review→resubmit顺序跑；
  //并发轮次不重复这一层已由上面record()那组5并发用例覆盖
  for (let i = 0; i < 5; i += 1) {
    store.review({
      task: 'task-1',
      verdict: 'changes_requested',
      notes: ['lib/a.js:' + (i + 1) + ' 改这里'],
      reviewer: 'reviewer-1',
    });
    if (i < 4) store.resubmit({ task: 'task-1', note: '已修完 ' + (i + 1) });
  }
  const rec1 = store.load('task-1');
  eq(rec1.reviews.length === 5, '并发review主状态应留5条');
  const sideLines = readFileSync(join(flowDir, 'task-1.reviews.jsonl'), 'utf8').trim().split('\n');
  eq(sideLines.length === 5, '并发review侧车应留5条');
  const st1 = store.status('task-1');
  eq(st1.consistent === true, '并发review后主状态与侧车应内容一致');
  eq(store.status().task === 'task-1', 'status无参应按current.json回到rec.task');

  // 行数相同但侧车内容被改:一致性必须按task/verdict/ts/notes核出来,不能只看条数
  const sidePath = join(flowDir, 'task-1.reviews.jsonl');
  const tampered = sideLines.map((l) => JSON.parse(l));
  tampered[0].verdict = tampered[0].verdict === 'approve' ? 'changes_requested' : 'approve';
  writeFileSync(sidePath, tampered.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  eq(store.status('task-1').consistent === false, '侧车同条数但内容不符应报不一致');
  store.rebuildReviews('task-1');
  eq(store.status('task-1').consistent === true, 'rebuildReviews后内容应恢复一致');

  // 并发addCommit:每个sha都要在主状态里
  const shas = ['a1', 'a2', 'a3', 'a4', 'a5'];
  await Promise.all(shas.map((sha) => Promise.resolve().then(() => store.addCommit('task-1', sha))));
  const rec1b = store.load('task-1');
  eq(shas.every((sha) => rec1b.commits.includes(sha)), '并发addCommit不应丢sha');

  // approved终态禁止覆写,resubmit允许changes_requested回到in_review
  store.resubmit({ task: 'task-1', note: '已修完' });
  eq(store.load('task-1').verdict === 'in_review', 'resubmit应将changes_requested转回in_review');
  store.review({ task: 'task-1', verdict: 'approve', reviewer: 'reviewer-1' });
  let overwriteApproved = false;
  try { store.review({ task: 'task-1', verdict: 'changes_requested', notes: ['lib/a.js:1 覆写'], reviewer: 'reviewer-1' }); } catch { overwriteApproved = true; }
  eq(overwriteApproved, '已approved终态应禁止覆写');

  // writer空或与reviewer相同都拒,且不落任务文件
  let writerEmpty = false;
  try { store.open({ task: 'task-2', ...baseOpen, writer: '' }); } catch { writerEmpty = true; }
  eq(writerEmpty && !existsSync(join(flowDir, 'task-2.json')), 'writer空应拒且不落盘');
  let writerSame = false;
  try { store.open({ task: 'task-2', ...baseOpen, writer: 'reviewer-1' }); } catch { writerSame = true; }
  eq(writerSame && !existsSync(join(flowDir, 'task-2.json')), 'writer同reviewer应拒且不落盘');

  // force成功:旧主状态与侧车都留档
  store.open({ task: 'task-3', ...baseOpen });
  store.review({ task: 'task-3', verdict: 'approve', reviewer: 'reviewer-1' });
  const forced = store.open({ task: 'task-3', ...baseOpen, writer: 'writer-2', reviewer: 'reviewer-2', force: true });
  eq(forced.round === 1 && forced.reviews.length === 0, 'force应得到全新主状态');
  const files3 = readdirSync(flowDir);
  eq(files3.some((f) => f.startsWith('task-3.json.') && f.endsWith('.old.json')), 'force应留档旧主状态');
  eq(files3.some((f) => f.startsWith('task-3.reviews.jsonl.') && f.endsWith('.old.jsonl')), 'force应留档旧侧车');

  // force失败:把current.json占成目录让setCurrent失败,旧状态必须原样回来
  store.open({ task: 'task-4', ...baseOpen });
  store.addCommit('task-4', 'keep-me');
  store.review({ task: 'task-4', verdict: 'approve', reviewer: 'reviewer-1' });
  const before4 = store.load('task-4');
  const cur = join(flowDir, 'current.json');
  rmSync(cur, { force: true });
  mkdirSync(cur);
  let forceFailed = false;
  try {
    store.open({ task: 'task-4', ...baseOpen, writer: 'writer-x', reviewer: 'reviewer-x', force: true });
  } catch { forceFailed = true; }
  rmSync(cur, { recursive: true, force: true });
  eq(forceFailed, 'force在current.json写失败时应抛错');
  const after4 = store.load('task-4');
  eq(after4 && after4.reviews.length === before4.reviews.length && after4.commits.includes('keep-me'), 'force失败应恢复旧主状态');
  eq(store.status('task-4').consistent === true, 'force失败后侧车应仍与主状态一致');

  // 首次open:没有旧状态可回滚,setCurrent失败时必须删掉本次新建主状态
  mkdirSync(cur);
  let freshFailed = false;
  try {
    store.open({ task: 'task-5', ...baseOpen });
  } catch { freshFailed = true; }
  rmSync(cur, { recursive: true, force: true });
  eq(freshFailed, '首次open在current.json写失败时应抛错');
  eq(!existsSync(join(flowDir, 'task-5.json')), '首次open失败不得遗留task主状态');
  eq(!existsSync(join(flowDir, 'task-5.reviews.jsonl')), '首次open失败不应留侧车');
} finally { rmSync(flowDir, { recursive: true, force: true }); }

console.log(fails.length ? '[FAIL] ' + fails.join(' | ') : '[OK] review 判据 ' + total + '/' + total);
process.exit(fails.length ? 1 : 0);
