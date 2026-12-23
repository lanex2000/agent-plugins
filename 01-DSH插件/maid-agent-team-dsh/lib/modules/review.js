/**
 * 做什么:模块review —— 任务级裁决与改动卡(v2 · 对应GitHub的PR+Review最小集)
 * 入口:VERDICTS、reviewGateEnabled、reviewGate、record、latest、completeAllowed、changeCard
 * 判据:node --check；reviewGate纯函数断言(见scripts/review-selftest.mjs)
 * 记录落 <DATA_ROOT>/state/reviews-<task>.jsonl；红＝node --check失败或导出契约不符
 * 变更:2026-10-29 P-019新建;2026-11-28 禁覆写approved;2026-12-01 校验非空taskId;2026-12-12 联动flow防自审与未重提approved、扩充ROW、返回真实相对路径、changeCard规范化路径与空检
 * ⚠ 踩过:notes必须带「文件:行号」，否则changes_requested无法落地(只退回不告诉改哪)
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, appendFileSync, existsSync } from 'node:fs';
import { join, posix, relative } from 'node:path';
import { stampDay } from '../core/log.js';
import { withLock } from '../flow/lock.js';
import { load as loadFlow } from '../flow/store.js';

// === 评审常量与闸门 ===
export const VERDICTS = ['pending', 'approved', 'changes_requested'];

const ROW = /[^\s:：]+\.(?:js|mjs|cjs|ts|tsx|jsx|go|rs|css|scss|less|html|htm|vue|svelte|md|json|yml|yaml|toml|xml|py|ps1|sh|bat|cmd|c|cc|cpp|h|hpp|cs|java|kt|rb|php|sql|csv|txt):\d+/i;

/** 闸开关:默认开(MAID_GATE_REVIEW=0 关)。 */
export function reviewGateEnabled() { return String(process.env.MAID_GATE_REVIEW ?? '') !== '0'; }

/** 纯函数:裁决合法性。notes在changes_requested时至少 1 条且必须带「文件:行号」。 */
export function reviewGate({ verdict, notes = [] } = {}) {
  const fails = [];
  const v = String(verdict || '').trim();
  if (!VERDICTS.includes(v)) fails.push('裁决只能是 ' + VERDICTS.join('／'));
  if (v === 'changes_requested') {
    if (!Array.isArray(notes) || notes.length === 0) fails.push('退回必须写 notes（至少 1 条，带文件:行号）');
    else if (!notes.some((n) => ROW.test(String(n)))) fails.push('notes 须带「文件:行号」');
  }
  return { ok: fails.length === 0, verdict: v, fails };
}

function dir(dataRoot) { const d = join(dataRoot, 'state'); try { mkdirSync(d, { recursive: true }); } catch { /* 可吞：已存在 */ } return d; }
function fileOf(dataRoot, taskId) {
  const raw = String(taskId);
  const safe = raw.replace(/[^\w.-]/g, '_');
  if (safe !== raw) {
    return join(dir(dataRoot), 'reviews-' + safe + '-' + createHash('sha1').update(raw).digest('hex').slice(0, 8) + '.jsonl');
  }
  return join(dir(dataRoot), 'reviews-' + safe + '.jsonl');
}

/** 落一行裁决；round自动 +1(同task)，返回含真实相对落盘路径 file 的记录 */
// === 裁决记录与查询 ===
export function record(dataRoot, { taskId, verdict, notes = [], reviewer = '' } = {}) {
  const tid = String(taskId ?? '').trim();
  if (!tid) throw new Error('裁决不合法：taskId 不能为空');
  const g = reviewGate({ verdict, notes });
  if (!g.ok) throw new Error('裁决不合法：' + g.fails.join('；'));
  return withLock('review:' + String(dataRoot) + ':' + tid, () => {
    const prev = latest(dataRoot, tid);
    if (prev && prev.verdict === 'approved') throw new Error('任务已approved终态,禁止覆写:' + tid);
    if (prev && prev.verdict === 'changes_requested' && g.verdict === 'pending') {
      throw new Error('任务处于 changes_requested 状态，禁止用 pending 覆盖:' + tid);
    }
    if (/^task-\d+$/.test(tid)) {
      let flowRec = null;
      try {
        flowRec = loadFlow(tid);
      } catch (e) {
        if (!e || e.code !== 'ENOENT') throw new Error('flow 状态文件损坏或不可读，拒绝绕过校验(' + tid + ')：' + String((e && e.message) || e));
      }
      if (flowRec) {
        const who = String(reviewer ?? '').trim();
        const writer = String(flowRec.writer ?? '').trim();
        if (writer && who && who === writer) {
          throw new Error('写的人不许自审：reviewer 不能与 flow.writer 相同 (' + who + ')');
        }
        if (flowRec.verdict === 'approved' && g.verdict !== 'approved') {
          throw new Error('flow 已处于 approved 终态，禁止用 ' + g.verdict + ' 覆写:' + tid);
        }
        if (flowRec.verdict === 'changes_requested' && (g.verdict === 'approved' || g.verdict === 'pending')) {
          throw new Error('flow 处于 changes_requested 未重提，禁止写入 ' + g.verdict + ':' + tid);
        }
        if (flowRec.verdict !== g.verdict && (g.verdict === 'approved' || g.verdict === 'changes_requested')) {
          throw new Error('flow 处于 ' + flowRec.verdict + '，请走 maid_flow(action=review) 统一裁决而非单写 maid_review(' + g.verdict + '):' + tid);
        }
      }
    }
    const round = (prev?.round || 0) + 1;
    const row = { ts: new Date().toISOString(), stamp: stampDay(new Date()), taskId: tid, verdict: g.verdict, notes, reviewer, round };
    const fp = fileOf(dataRoot, tid);
    let prefix = '';
    if (existsSync(fp)) {
      const raw = readFileSync(fp, 'utf8');
      if (raw.length && !raw.endsWith('\n')) prefix = '\n';
    }
    appendFileSync(fp, prefix + JSON.stringify(row) + '\n', 'utf8');
    return { ...row, file: relative(dataRoot, fp).replace(/\\/g, '/') };
  });
}

/** 读最后一裁决；没有返回null */
export function latest(dataRoot, taskId) {
  const tid = String(taskId ?? '').trim();
  if (!tid) return null;
  const p = fileOf(dataRoot, tid);
  if (!existsSync(p)) return null;
  const lines = readFileSync(p, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try { return JSON.parse(lines[i]); } catch (e) {
      if (i === lines.length - 1) {
        console.warn('[maid-review] 裁决末行JSON损坏(' + p + ')：' + String((e && e.message) || e));
      }
    }
  }
  return null;
}

/** B1判据:只有approved才允许complete */
export function completeAllowed(dataRoot, taskId) {
  if (!reviewGateEnabled()) return { ok: true, why: '闸已关（MAID_GATE_REVIEW=0）' };
  const tid = String(taskId ?? '').trim();
  if (!tid) return { ok: false, why: 'taskId 不能为空' };
  const r = latest(dataRoot, tid);
  let flowRec = null;
  if (/^task-\d+$/.test(tid)) {
    try {
      flowRec = loadFlow(tid);
    } catch (e) {
      if (!e || e.code !== 'ENOENT') return { ok: false, why: 'maid_flow 状态文件损坏(' + tid + ')：' + String((e && e.message) || e) };
    }
  }
  const rTs = r && r.ts ? Date.parse(r.ts) : NaN;
  const fTs = flowRec && flowRec.updated ? Date.parse(flowRec.updated) : NaN;
  const flowNewer = Number.isFinite(fTs) && (!Number.isFinite(rTs) || fTs > rTs);
  if (flowRec && flowNewer) {
    return { ok: flowRec.verdict === 'approved', why: flowRec.verdict === 'approved' ? 'approved(maid_flow)' : 'maid_flow状态＝' + flowRec.verdict };
  }
  if (!r) return { ok: false, why: '没有裁决记录:先跑maid_review或maid_flow拿approved' };
  if (String(r.taskId || '').trim() !== tid) {
    return { ok: false, why: '裁决记录的 taskId 与本任务不符：' + String(r.taskId) };
  }
  return { ok: r.verdict === 'approved', why: r.verdict === 'approved' ? 'approved' : '最后裁决＝' + r.verdict };
}

/** 规范化相对路径：posix.normalize + 去前导/尾斜杠，越界相对路径(..)标记为 escaped */
// === 变更卡片生成 ===
function normScopePath(s) {
  const raw = String(s ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!raw) return { path: '', escaped: false };
  const p = posix.normalize(raw).replace(/^\/+/, '').replace(/\/+$/, '').toLowerCase();
  if (!p || p === '..' || p.startsWith('../')) return { path: '', escaped: true, raw };
  return { path: p, escaped: false };
}

/** 改动卡(J3):把git diff-tree的touched列表(或statLines兜底)与scopes命中渲染成一张人读卡 */
export function changeCard({ taskId = '', commit = '', statLines = [], scopes = [], touched = [], criteria = [] } = {}) {
  const rawBody = (Array.isArray(touched) && touched.length > 0)
    ? touched
    : statLines.filter((l) => /\|/.test(l)).map((l) => l.split('|')[0].trim()).filter((x) => x && !/files? changed|insertion|deletion/i.test(x));
  const body = [];
  const escapedBody = [];
  for (const item of rawBody) {
    const r = normScopePath(item);
    if (r.escaped) escapedBody.push(r.raw);
    else if (r.path) body.push(r.path);
  }
  const declared = [];
  const escapedScopes = [];
  for (const item of (Array.isArray(scopes) ? scopes : [])) {
    const r = normScopePath(item);
    if (r.escaped) escapedScopes.push(r.raw);
    else if (r.path) declared.push(r.path);
  }
  const warnings = [];
  if (escapedScopes.length) warnings.push('scopes 含越界相对路径：' + escapedScopes.join('、'));
  if (escapedBody.length) warnings.push('变更含越界相对路径：' + escapedBody.join('、'));
  if (!declared.length) warnings.push('scopes 为空，无法校验写作用域');
  if (!body.length && !escapedBody.length) warnings.push('未检测到任何文件变更');

  const matchScope = (b, s) => s === '.' || b === s || b.startsWith(s + '/');
  const hit = declared.filter((s) => body.some((b) => matchScope(b, s)));
  const outOfScope = [...escapedBody, ...body.filter((b) => !declared.some((s) => matchScope(b, s)))];
  const MAX_SHOW = 30;
  const outDisplay = outOfScope.length > MAX_SHOW
    ? outOfScope.slice(0, MAX_SHOW).join('、') + '...共' + outOfScope.length + '项'
    : outOfScope.join('、');
  const lines = [
    '改动卡｜task=' + (taskId || '(未写)') + '｜commit=' + (commit || '(未写)'),
    '- 文件数：' + (body.length + escapedBody.length) + '；scopes 命中：' + hit.length + '/' + declared.length,
    outOfScope.length ? '- 越界：' + outDisplay : '- 越界：无',
  ];
  if (warnings.length) lines.push('- 告警：' + warnings.join('；'));
  lines.push(criteria.length ? '- 判据：' + criteria.join('；') : '- 判据：(未写)');
  const rawMd = lines.join('\n');
  const md = rawMd.length > 4000 ? rawMd.slice(0, 4000) + '...(已截断)' : rawMd;
  return {
    ok: outOfScope.length === 0 && warnings.length === 0,
    commit,
    files: body.length + escapedBody.length,
    hit: hit.length,
    outOfScope,
    text: md,
  };
}
