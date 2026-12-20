/**
 * 做什么:ask.js——不阻塞的选项题面板(替代宿主ask_user_question在run_code里被120秒掐死、且超时不回交已答项)
 * 入口:openAsk / answerAsk / skipAsk / statusAsk / closeAsk / prune / renderAsk / readEvents
 * 判据:node --check；scripts/ask-selftest.mjs印ASK SELFTEST PASS；红＝取不回已答项、多选越限、事件断流
 * 变更:2026-11-25新建；同日补原子写与七日过期清理
 *      2026-11-28 校验空id与非法id,answerAsk禁止写入已关闭面板
 *      2026-12-02 M1:五题型(kind)+scope/optional/author/answeredBy、跳过与已答分离、
 *      事件流_events.jsonl、答案CAS独占写、dedupeKey复用同一卡
 *      2026-12-03(Gemini 4 Neon):approval默认补Y/N/D快捷选项并支持Y/N/D及中英文快捷确认映射(判据:scripts/ask-selftest.mjs)
 *      2026-12-07(Gemini 4 Neon):dedupeKey加锁防竞态,EEXIST重读磁盘胜出态,严校入参,prune仅删项重写索引并清孤立侧车
 *      2026-12-12 改用 _shared/core/atomic-fs.mjs 的 atomicWriteJson/atomicWriteText；prune 同步按 7 天/500 行截断 _events.jsonl
 *      2026-12-12(小Neon DSH-C): 落盘 sessionId 与非零 openedTurnSeq(缺省 fail-closed)；answer/skip/close 统一校验同会话且 turnSeq > openedTurnSeq；dedupeKey trim 且跳过已全答并刷新 openedTurnSeq；_index.json 损坏隔离重建；writeLocked 失败清侧车；nextSeq 逆序扫末条合法事件
 *      2026-12-17(Gemini 4 Neon): v10 turnSeq === 0 时落盘 0 而非 Number.MAX_SAFE_INTEGER，防止首轮开卡后永久死卡
 * ⚠ 踩过:宿主ask_user_question的答案只活在一次调用的返回值里,调用被掐就全丢;本件一律落盘
 *      事件流只追加不回改,seq进程内自增,启动时从文件尾恢复,读端只认更大seq
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { DATA_ROOT } from '../core/paths.js';
import { withLock } from '../flow/lock.js';
import { atomicWriteJson, atomicWriteText } from '../../../_shared/core/atomic-fs.mjs';

export const TOOL_NAME = 'maid_ask';
const KEEP_MS = 7 * 24 * 3600 * 1000;
const MAX_EVENTS = 500;
const KINDS = new Set(['approval', 'single', 'multi', 'fill', 'choice_extra']);
const DEFAULT_APPROVAL_OPTIONS = [
  { value: 'approve', label: 'Y/同意', desc: '批准执行' },
  { value: 'deny', label: 'N/拒绝', desc: '取消操作' },
  { value: 'defer', label: 'D/稍后', desc: '暂缓决定' },
];
const APPROVAL_SHORTCUTS = new Map([
  ['y', 'approve'], ['yes', 'approve'], ['approve', 'approve'], ['同意', 'approve'], ['批准', 'approve'], ['确认', 'approve'],
  ['n', 'deny'], ['no', 'deny'], ['deny', 'deny'], ['拒绝', 'deny'], ['取消', 'deny'], ['否', 'deny'],
  ['d', 'defer'], ['defer', 'defer'], ['稍后', 'defer'], ['延后', 'defer'],
]);

const DIR = () => join(DATA_ROOT, 'ask');
const IDX = () => join(DIR(), '_index.json');
const EVT = () => join(DIR(), '_events.jsonl');
const panelKey = (id) => 'ask:panel:' + String(id);
const IDX_KEY = 'ask:index';

function fileOf(id) {
  const raw = String(id ?? '');
  if (!raw || !/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error('ask面板id为空或含非法字符:' + raw);
  return join(DIR(), raw + '.json');
}

function read(id) {
  return JSON.parse(readFileSync(fileOf(id), 'utf8'));
}

/** 调用方必须已持panel锁;索引单独加锁并在锁内重读,两个面板并发开也不会各拿旧索引覆盖 */
function writeLocked(state) {
  mkdirSync(DIR(), { recursive: true });
  atomicWriteJson(fileOf(state.id), state, 1);
  withLock(IDX_KEY, () => {
    const idx = readIndex();
    const hit = idx.find((e) => e.id === state.id);
    if (!hit) idx.push({ id: state.id, createdAt: state.createdAt, dedupeKey: state.dedupeKey || '' });
    else if (state.dedupeKey) hit.dedupeKey = state.dedupeKey;
    atomicWriteJson(IDX(), idx, 1);
  });
}

function rebuildCorruptIndex() {
  const dir = DIR();
  try {
    renameSync(IDX(), join(dir, '_index.corrupt-' + Date.now() + '.json'));
  } catch { /* 可吞:隔离失败仍继续重建 */ }
  const rebuilt = [];
  try {
    for (const f of readdirSync(dir)) {
      if (!/^ask-[A-Za-z0-9_-]+\.json$/.test(f)) continue;
      try {
        const st = JSON.parse(readFileSync(join(dir, f), 'utf8'));
        if (st && typeof st.id === 'string' && st.id) {
          rebuilt.push({ id: st.id, createdAt: st.createdAt || '', dedupeKey: String(st.dedupeKey || '').trim() });
        }
      } catch { /* 跳过损坏的单个面板文件 */ }
    }
  } catch { /* 目录不可读则按空索引重建 */ }
  rebuilt.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  mkdirSync(dir, { recursive: true });
  atomicWriteJson(IDX(), rebuilt, 1);
  return rebuilt;
}

function readIndex() {
  let raw;
  try { raw = readFileSync(IDX(), 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') return [];
    throw e;
  }
  try {
    const idx = JSON.parse(raw);
    if (!Array.isArray(idx)) throw new Error('不是数组');
    return idx;
  } catch {
    return rebuildCorruptIndex();
  }
}

/** 事件流:只追加,seq进程内自增;重启后逆序扫描末条合法事件恢复 */
let _seq = null;
function nextSeq() {
  if (_seq === null) {
    let last = 0;
    try {
      const lines = readFileSync(EVT(), 'utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const n = Number(JSON.parse(line)?.seq);
          if (Number.isFinite(n) && n > 0) { last = n; break; }
        } catch { /* 跳过半截或损坏行继续向前扫 */ }
      }
    } catch { last = 0; }
    _seq = last;
  }
  _seq += 1;
  return _seq;
}

function emit(type, state, items) {
  mkdirSync(DIR(), { recursive: true });
  const row = { seq: nextSeq(), at: new Date().toISOString(), panelId: state.id, rev: state.rev || 0, type };
  if (items) row.items = items;
  appendFileSync(EVT(), JSON.stringify(row) + '\n', 'utf8');
  return row;
}

/** 读事件:sinceSeq之后的所有行,按seq升序;读坏的行跳过不炸 */
export function readEvents(sinceSeq = 0) {
  let raw;
  try { raw = readFileSync(EVT(), 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') return [];
    throw e;
  }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; } // 可吞:半截行由下一次写补齐,不阻断读
    if ((Number(row.seq) || 0) > sinceSeq) out.push(row);
  }
  return out.sort((a, b) => a.seq - b.seq);
}

/** 按 7 天窗口与 500 行上限同步截断 _events.jsonl（仅在有裁剪时重写） */
function pruneEvents(now) {
  let raw;
  try { raw = readFileSync(EVT(), 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') return;
    throw e;
  }
  const origLines = raw.split('\n').filter((l) => l.trim());
  const kept = [];
  for (const line of origLines) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const ts = Date.parse(row.at || 0);
    if (Number.isFinite(ts) && now - ts > KEEP_MS) continue;
    kept.push(line);
  }
  const trimmed = kept.length > MAX_EVENTS ? kept.slice(-MAX_EVENTS) : kept;
  if (trimmed.length !== origLines.length) {
    atomicWriteText(EVT(), trimmed.length ? trimmed.join('\n') + '\n' : '');
  }
}

/** 清理:超过7天的面板连同文件与孤立侧车一起下掉,并同步按7天/500行截断_events.jsonl */
export function prune(now = Date.now()) {
  return withLock(IDX_KEY, () => {
    const orig = readIndex();
    let files = null;
    const getFiles = () => {
      if (files === null) {
        try { files = readdirSync(DIR()); } catch { files = []; }
      }
      return files;
    };
    let pruned = 0;
    const idx = orig.filter((e) => {
      const old = now - Date.parse(e.createdAt || 0) > KEEP_MS;
      if (old) {
        pruned += 1;
        if (existsSync(fileOf(e.id))) {
          try { unlinkSync(fileOf(e.id)); } catch { /* 可吞:清不掉就留到下次 */ }
        }
        for (const f of getFiles()) {
          if (f.startsWith(e.id + '.rev') && f.endsWith('.answer.json')) {
            try { unlinkSync(join(DIR(), f)); } catch { /* 可吞:侧车清不掉留到下次 */ }
          }
        }
      }
      return !old;
    });
    if (pruned > 0) {
      mkdirSync(DIR(), { recursive: true });
      atomicWriteJson(IDX(), idx, 1);
    }
    pruneEvents(now);
    return idx.length;
  });
}

function newId() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return 'ask-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '-' + randomBytes(3).toString('hex');
}

function normOptions(options) {
  return (options || []).map((o) => {
    if (typeof o === 'string') return { value: o, label: o, desc: '' };
    return { value: String(o.value ?? o.label ?? ''), label: String(o.label ?? o.value ?? ''), desc: String(o.desc ?? '') };
  });
}

function normItem(q, i) {
  const kind = KINDS.has(q.kind) ? q.kind : (q.options ? 'single' : 'fill');
  return {
    id: String(q.id || 'q' + (i + 1)),
    kind,
    title: String(q.title || q.question || ''),
    options: (kind === 'approval' && (!q.options || !q.options.length)) ? DEFAULT_APPROVAL_OPTIONS.map((o) => ({ ...o })) : normOptions(q.options),
    multi: kind === 'multi' ? true : Boolean(q.multi),
    maxSelect: kind === 'multi' ? Number(q.maxSelect || 0) || 0 : 0,
    minLen: kind === 'fill' ? Number(q.minLen ?? 1) : 0,
    maxLen: kind === 'fill' ? Number(q.maxLen ?? 200) : 0,
    extraRequiredWhen: kind === 'choice_extra' ? String(q.extraRequiredWhen ?? '') : '',
    optional: q.optional === undefined ? kind !== 'approval' : Boolean(q.optional),
    scope: q.scope || null,
    reversible: q.reversible === undefined ? null : Boolean(q.reversible),
    blocker: String(q.blocker || ''),
  };
}

function isFullyAnswered(state) {
  return Array.isArray(state?.items) && state.items.length > 0
    && state.items.every((q) => state.answers?.[q.id] && !state.answers[q.id].skipped);
}

/** 统一校验同会话与严格跨轮(turnSeq > openedTurnSeq),缺省 fail-closed */
function assertTurnAndSession(state, opts, action) {
  if (state.sessionId != null) {
    const reqSid = opts && opts.sessionId != null ? String(opts.sessionId).trim() : '';
    if (!reqSid || reqSid !== state.sessionId) {
      noteReject(state.id, 'session-mismatch-' + action);
      throw new Error('跨会话禁止' + action + '面板:' + state.id);
    }
  }
  if (state.openedTurnSeq != null) {
    const reqSeq = opts && opts.turnSeq != null ? Number(opts.turnSeq) : NaN;
    if (!Number.isFinite(reqSeq) || reqSeq <= 0 || reqSeq <= Number(state.openedTurnSeq)) {
      noteReject(state.id, 'same-turn-' + action);
      throw new Error('同轮或未推进轮次禁止' + action + '刚开的面板:请先停步等大人回复后再操作:' + state.id);
    }
  }
}

export function openAsk(questions, meta = {}) {
  if (!Array.isArray(questions) || !questions.length) throw new Error('questions必须是非空数组');
  prune();
  const items = questions.map(normItem);
  const ids = items.map((x) => x.id);
  if (new Set(ids).size !== ids.length) throw new Error('题目id重复:' + ids.join(','));

  const dedupeKey = String(meta.dedupeKey || '').trim();
  const sessionId = meta.sessionId != null && String(meta.sessionId).trim() ? String(meta.sessionId).trim() : null;
  const hasTurnCtx = sessionId !== null || meta.turnSeq !== undefined;
  const hasExplicitSeq = meta.turnSeq !== undefined && meta.turnSeq !== null && meta.turnSeq !== '' && typeof meta.turnSeq !== 'boolean';
  const rawSeq = hasExplicitSeq ? Number(meta.turnSeq) : NaN;
  // 2026-12-17(Gemini 4 Neon): 严校 turnSeq 非空/非null且有限>=0才落盘,否则 fail-closed 落盘 Number.MAX_SAFE_INTEGER
  const openedTurnSeq = hasTurnCtx
    ? (Number.isFinite(rawSeq) && rawSeq >= 0 ? Math.trunc(rawSeq) : Number.MAX_SAFE_INTEGER)
    : null;

  const createOrReuse = () => {
    if (dedupeKey) {
      const idx = readIndex();
      for (let i = idx.length - 1; i >= 0; i -= 1) {
        if (String(idx[i].dedupeKey || '').trim() !== dedupeKey) continue;
        const reused = withLock(panelKey(idx[i].id), () => {
          let old = null;
          try { old = read(idx[i].id); } catch { return null; }
          if (!old || old.closed || isFullyAnswered(old)) return null;
          if (sessionId !== null && old.sessionId && old.sessionId !== sessionId) return null;
          old.triggerCount = Number(old.triggerCount || 1) + 1;
          if (hasTurnCtx) {
            old.openedTurnSeq = openedTurnSeq;
            if (!old.sessionId && sessionId) old.sessionId = sessionId;
          }
          writeLocked(old);
          emit('dedupe', old);
          return old;
        });
        if (reused) return reused;
      }
    }

    const now = new Date();
    const state = {
      id: newId(),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + KEEP_MS).toISOString(),
      author: meta.author || { kind: 'maid', name: '女仆长' },
      dedupeKey,
      sessionId,
      openedTurnSeq,
      triggerCount: 1,
      rev: 0,
      closed: false,
      items,
      answers: {},
    };
    withLock(panelKey(state.id), () => { writeLocked(state); emit('open', state); });
    return state;
  };
  return dedupeKey ? withLock('ask:dedupe:' + dedupeKey, createOrReuse) : createOrReuse();
}

/** 校验并归一化答案:多选越限、填空超长、选其他没填,一律拒收 */
function normAnswer(item, v) {
  const raw = typeof v === 'string' ? { choice: [v] } : (v || {});
  const _rawChoice = raw.choice ?? raw.selected ?? [];
  let choice = (Array.isArray(_rawChoice) ? _rawChoice : [_rawChoice]).map(String);
  const text = String(raw.text ?? raw.custom ?? '');
  let verdict = raw.verdict ?? null;
  if (verdict !== null) {
    const mapped = APPROVAL_SHORTCUTS.get(String(verdict).trim().toLowerCase());
    if (mapped) verdict = mapped;
  }
  if (verdict !== null && !['approve', 'deny', 'defer'].includes(verdict)) throw new Error('verdict只能是approve/deny/defer:' + item.id);

  if (item.kind === 'approval') {
    if (!verdict && choice.length === 1) {
      const mapped = APPROVAL_SHORTCUTS.get(choice[0].trim().toLowerCase());
      if (mapped) verdict = mapped;
    }
    if (!verdict) throw new Error('审批题必须给verdict(支持approve/deny/defer或Y/N/D快捷确认):' + item.id);
  } else if (item.kind === 'multi') {
    choice = [...new Set(choice)];
    if (!choice.length) throw new Error('多选题至少选一项:' + item.id);
    if (item.maxSelect && choice.length > item.maxSelect) throw new Error('多选超过上限' + item.maxSelect + ':' + item.id);
    if (item.options.length > 0) {
      const bad = choice.find((c) => !item.options.some((o) => o.value === c));
      if (bad !== undefined) throw new Error('多选题选项无效:' + bad + '(' + item.id + ')');
    }
  } else if (item.kind === 'fill') {
    const body = (text || choice.join('／')).trim();
    if (body.length < item.minLen) throw new Error('填空少于下限' + item.minLen + ':' + item.id);
    if (item.maxLen && body.length > item.maxLen) throw new Error('填空超过上限' + item.maxLen + ':' + item.id);
    return { choice: [], text: body, verdict, skipped: false, at: new Date().toISOString() };
  } else if (item.kind === 'choice_extra') {
    choice = [...new Set(choice)];
    if (!choice.length) throw new Error('选项题必须选一项:' + item.id);
    if (item.options.length > 0) {
      const bad = choice.find((c) => !item.options.some((o) => o.value === c));
      if (bad !== undefined) throw new Error('选项题选项无效:' + bad + '(' + item.id + ')');
    }
    if (item.extraRequiredWhen && choice.includes(item.extraRequiredWhen) && !text.trim()) throw new Error('选了' + item.extraRequiredWhen + '必须填补充:' + item.id);
  } else {
    if (choice.length !== 1) throw new Error('单选题必须且只能选一项:' + item.id);
    if (item.options.length > 0 && !item.options.some((o) => o.value === choice[0])) {
      throw new Error('单选题选项无效:' + choice[0] + '(' + item.id + ')');
    }
  }
  return { choice, text, verdict, skipped: false, at: new Date().toISOString() };
}

export function answerAsk(id, answers, by = { kind: 'user', name: '大人' }, opts = {}) {
  return withLock(panelKey(id), () => {
    const state = read(id);
    if (state.closed) throw new Error('面板已收口关闭,禁止继续写入:' + id);
    assertTurnAndSession(state, opts, '自答');
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) throw new Error('answers必须是对象');
    if (Object.keys(answers).length === 0) throw new Error('answers不能为空对象');

    const next = {};
    for (const [k, v] of Object.entries(answers)) {
      const item = state.items.find((x) => x.id === k);
      if (!item) throw new Error('没有这道题:' + k);
      next[k] = { ...normAnswer(item, v), by };
    }

    state.answers = { ...state.answers, ...next };
    state.rev = Number(state.rev || 0) + 1;
    let newlyTeamApproved = false;
    if (!state.teamGrantConsumed && isTeamPanel(state) && summarizeApproval(state) === 'approve') {
      state.teamGrantConsumed = true;
      newlyTeamApproved = true;
    }

    const ansFile = join(DIR(), state.id + '.rev' + state.rev + '.answer.json');
    const payload = JSON.stringify({ panelId: state.id, rev: state.rev, answeredBy: by, answeredAt: new Date().toISOString(), answers: next }, null, 1);
    try {
      writeFileSync(ansFile, payload, { encoding: 'utf8', flag: 'wx' });
    } catch (e) {
      if (e && e.code === 'EEXIST') {
        const winner = read(id);
        emit('dedupe', winner, Object.keys(next));
        return winner;
      }
      throw e;
    }

    try {
      writeLocked(state);
    } catch (e) {
      try { unlinkSync(ansFile); } catch { /* 可吞:清理失败不影响原始错误抛出 */ }
      throw e;
    }
    emit('answer', state, Object.keys(next));
    if (newlyTeamApproved) {
      Object.defineProperty(state, 'newlyTeamApproved', { value: true, enumerable: false, configurable: true });
    }
    return state;
  });
}

export function skipAsk(id, itemIds = [], by = { kind: 'user', name: '大人' }, opts = {}) {
  return withLock(panelKey(id), () => {
    const state = read(id);
    if (state.closed) throw new Error('面板已收口关闭:' + id);
    assertTurnAndSession(state, opts, '跳过');
    const ids = itemIds.length ? itemIds : state.items.filter((x) => x.optional).map((x) => x.id);
    if (!ids.length) throw new Error('面板里没有可跳过的题:' + id);
    for (const k of ids) {
      const item = state.items.find((x) => x.id === k);
      if (!item) throw new Error('没有这道题:' + k);
      if (!item.optional) throw new Error('必答题不能跳过:' + k);
      state.answers[k] = { choice: [], text: '', verdict: null, skipped: true, at: new Date().toISOString(), by };
    }
    state.rev = Number(state.rev || 0) + 1;
    writeLocked(state);
    emit('skip', state, ids);
    return state;
  });
}

/** 判定面板是否属于开团/拉人审批域(dedupeKey 或任意题 id 以 maid_team 开头) */
export function isTeamPanel(state) {
  if (!state || typeof state !== 'object') return false;
  if (String(state.dedupeKey || '').startsWith('maid_team')) return true;
  return Array.isArray(state.items) && state.items.some((q) => String(q?.id || '').startsWith('maid_team'));
}

/** 扫整张面板的非可选审批题, 任一 deny→deny; 有 defer 或未答→defer; 全 approve 才 approve */
export function summarizeApproval(state) {
  const rank = { none: 0, approve: 1, defer: 2, deny: 3 };
  let out = 'none';
  let seen = false;
  for (const item of state?.items || []) {
    if (item.kind !== 'approval' || item.optional) continue;
    seen = true;
    const ans = state?.answers?.[item.id];
    const v = ans && ans.verdict ? String(ans.verdict) : 'defer';
    if ((rank[v] ?? 0) > rank[out]) out = v;
  }
  return seen ? out : 'none';
}

export function statusAsk(id) {
  return withLock(panelKey(id), () => {
    const state = read(id);
    const done = state.items.filter((q) => state.answers[q.id] && !state.answers[q.id].skipped).map((q) => q.id);
    const skipped = state.items.filter((q) => state.answers[q.id] && state.answers[q.id].skipped).map((q) => q.id);
    const remaining = state.items.filter((q) => !state.answers[q.id]).map((q) => q.id);
    return { state, answered: done, skipped, remaining, rev: state.rev || 0 };
  });
}

export function closeAsk(id, opts = {}) {
  // 2026-12-20: P2-2.2 路径B 解耦收口与作答——closeAsk 允许同轮作废未答卡(只校验同会话, 不再要求 turnSeq > openedTurnSeq)
  return withLock(panelKey(id), () => {
    const state = read(id);
    if (state.sessionId != null) {
      const reqSid = opts && opts.sessionId != null ? String(opts.sessionId).trim() : '';
      if (!reqSid || reqSid !== state.sessionId) {
        noteReject(state.id, 'session-mismatch-收口');
        throw new Error('跨会话禁止收口面板:' + state.id);
      }
    }
    state.closed = true;
    state.rev = Number(state.rev || 0) + 1;
    writeLocked(state);
    emit('close', state);
    return state;
  });
}

export function renderAsk(state) {
  const lines = ['# ' + state.id + (state.closed ? '（已收口）' : ''), ''];
  for (const q of state.items) {
    const a = state.answers[q.id];
    const mark = !a ? '[ ] ' : (a.skipped ? '[-] ' : '[x] ');
    lines.push(mark + q.id + '.' + q.kind + ' ' + q.title);
    if (q.options.length) lines.push('   ' + q.options.map((o) => o.label).join(' ／ '));
    if (a && !a.skipped) {
      const bits = [];
      if (a.verdict) bits.push(a.verdict);
      if (a.choice.length) bits.push(a.choice.join('／'));
      if (a.text) bits.push('补:' + a.text);
      lines.push('   → ' + bits.join('｜'));
    }
    if (a && a.skipped) lines.push('   → 已跳过');
    lines.push('');
  }
  const done = Object.values(state.answers).filter((a) => a && !a.skipped).length;
  const sk = Object.values(state.answers).filter((a) => a && a.skipped).length;
  lines.push('已答 ' + done + '/' + state.items.length + (sk ? '（跳过 ' + sk + '）' : ''));
  return lines.join('\n');
}

/** 记一条拒答事件:校验没过也留痕,事后能查谁试过什么 */
export function noteReject(panelId, reason) {
  const id = String(panelId || '');
  if (!id) return null;
  return emit('reject', { id, rev: 0 }, [String(reason || '')]);
}

/** 审批去重键:同类动作同一目标只留一张卡 */
export function makeDedupeKey(kind, scope, cmdHash = '') {
  const raw = [kind, scope && scope.kind, scope && scope.target, cmdHash].join('|');
  return createHash('sha1').update(raw).digest('hex').slice(0, 12);
}
