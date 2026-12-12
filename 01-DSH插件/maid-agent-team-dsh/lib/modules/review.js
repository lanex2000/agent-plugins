/**
 * 做什么:模块review —— 任务级裁决与改动卡(v2 · 对应GitHub的PR+Review最小集)
 * 入口:VERDICTS、reviewGate、record、latest、completeAllowed、changeCard
 * 判据:node --check；reviewGate纯函数断言(见scripts/review-selftest.mjs)
 * 记录落 <DATA_ROOT>/state/reviews-<task>.jsonl；红＝node --check失败或导出契约不符
 * 变更:2026-10-29 P-019 新建(A2)；不改任何现有语义
 * 2026-11-28(Gemini 4 Neon): 禁覆写已approved终态,completeAllowed兼容读取maid_flow审批记录(判据:review-selftest.mjs)
 * 2026-12-01(Gemini 4 Neon): record校验非空taskId,latest末行JSON损坏打warn留痕(判据:review-selftest.mjs)
 * ⚠ 踩过:notes必须带「文件:行号」，否则changes_requested无法落地(只退回不告诉改哪)
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { stampDay } from '../core/log.js';
import { withLock } from '../flow/lock.js';
import { load as loadFlow } from '../flow/store.js';

export const VERDICTS = ['pending', 'approved', 'changes_requested'];

const ROW = /[^\s:：]+\.(?:js|mjs|cjs|ts|md|json|yml|yaml|py|ps1|sh|csv|txt):\d+/;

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
  // 2026-11-27:任务名换字符会让「甲/乙」和「a/b」「a_b」撞成同一个文件名，
  //   一个任务的approved会被另一个继承;撞名时补一段短哈希
  const raw = String(taskId);
  const safe = raw.replace(/[^\w.-]/g, '_');
  if (safe !== raw) {
    return join(dir(dataRoot), 'reviews-' + safe + '-' + createHash('sha1').update(raw).digest('hex').slice(0, 8) + '.jsonl');
  }
  return join(dir(dataRoot), 'reviews-' + safe + '.jsonl');
}

/** 落一行裁决；round自动 +1(同task) */
export function record(dataRoot, { taskId, verdict, notes = [], reviewer = '' } = {}) {
  // 2026-12-01(Gemini 4 Neon):拒绝空taskId防止落盘到reviews-.jsonl
  const tid = String(taskId ?? '').trim();
  if (!tid) throw new Error('裁决不合法：taskId 不能为空');
  const g = reviewGate({ verdict, notes });
  if (!g.ok) throw new Error('裁决不合法：' + g.fails.join('；'));
  return withLock('review:' + String(dataRoot) + ':' + tid, () => {
    // 锁内重读上一行再算round:同进程并发record不会都拿到同一个round
    const prev = latest(dataRoot, tid);
    if (prev && prev.verdict === 'approved') throw new Error('任务已approved终态,禁止覆写:' + tid);
    const round = (prev?.round || 0) + 1;
    const row = { ts: new Date().toISOString(), stamp: stampDay(new Date()), taskId: tid, verdict: g.verdict, notes, reviewer, round };
    const fp = fileOf(dataRoot, tid);
    // 2026-12-01(Gemini 4 Neon): 若既有文件末尾缺换行先补\n,避免续写粘在损坏半行后
    let prefix = '';
    if (existsSync(fp)) {
      const raw = readFileSync(fp, 'utf8');
      if (raw.length && !raw.endsWith('\n')) prefix = '\n';
    }
    appendFileSync(fp, prefix + JSON.stringify(row) + '\n', 'utf8');
    return row;
  });
}

/** 读最后一裁决；没有返回null */
export function latest(dataRoot, taskId) {
  // 2026-12-01(Gemini 4 Neon): 统一trim taskId、兼容CRLF空行,末行损坏时warn并向前找最后有效行防击穿approved终态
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
    try { flowRec = loadFlow(tid); } catch { /* 可吞:flow读取失败退回本地裁决 */ }
  }
  // 2026-11-30(修):两套状态机各写各盘,旧changes_requested会永久屏蔽maid_flow的新approved
  //   ⇒ 按时间戳取最新裁决,谁新认谁
  const rTs = r && r.ts ? Date.parse(r.ts) : NaN;
  const fTs = flowRec && flowRec.updated ? Date.parse(flowRec.updated) : NaN;
  const flowNewer = Number.isFinite(fTs) && (!Number.isFinite(rTs) || fTs > rTs);
  if (flowRec && flowNewer) {
    return { ok: flowRec.verdict === 'approved', why: flowRec.verdict === 'approved' ? 'approved(maid_flow)' : 'maid_flow状态＝' + flowRec.verdict };
  }
  if (!r) return { ok: false, why: '没有裁决记录:先跑maid_review或maid_flow拿approved' };
  // 2026-11-27:行内taskId必须与本任务一致,撞名或串文件时不认
  if (String(r.taskId || '').trim() !== tid) {
    return { ok: false, why: '裁决记录的 taskId 与本任务不符：' + String(r.taskId) };
  }
  return { ok: r.verdict === 'approved', why: r.verdict === 'approved' ? 'approved' : '最后裁决＝' + r.verdict };
}

/** 改动卡(J3):把git show --stat摘要与scopes命中渲染成一张人读卡。 */
export function changeCard({ taskId = '', commit = '', statLines = [], scopes = [], touched = [], criteria = [] } = {}) {
  const norm = (s) => String(s ?? '').trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '').toLowerCase();
  const body = (Array.isArray(touched) && touched.length > 0)
    ? touched.map(norm).filter(Boolean)
    : statLines.filter((l) => /\|/.test(l)).map((l) => norm(l.split('|')[0].trim())).filter((x) => x && !/files? changed|insertion|deletion/i.test(x));
  const declared = scopes.map(norm).filter(Boolean);
  const matchScope = (b, s) => s === '.' || b === s || b.startsWith(s + '/');
  const hit = declared.filter((s) => body.some((b) => matchScope(b, s)));
  const outOfScope = body.filter((b) => !declared.some((s) => matchScope(b, s)));
  const MAX_SHOW = 30;
  const outDisplay = outOfScope.length > MAX_SHOW
    ? outOfScope.slice(0, MAX_SHOW).join('、') + '...共' + outOfScope.length + '项'
    : outOfScope.join('、');
  const rawMd = [
    '改动卡｜task=' + (taskId || '(未写)') + '｜commit=' + (commit || '(未写)'),
    '- 文件数：' + body.length + '；scopes 命中：' + hit.length + '/' + declared.length,
    outOfScope.length ? '- 越界：' + outDisplay : '- 越界：无',
    criteria.length ? '- 判据：' + criteria.join('；') : '- 判据：(未写)',
  ].join('\n');
  const md = rawMd.length > 4000 ? rawMd.slice(0, 4000) + '...(已截断)' : rawMd;
  return { ok: outOfScope.length === 0, commit, files: body.length, hit: hit.length, outOfScope, text: md };
}
