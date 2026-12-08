/**
 * 做什么:components/repeat-guard.js —— 重复调用闸:A轨同参连发第5次硬拦;B轨跨模型轮次碎步压缩与空轮询硬闸
 * 入口:decide、check、noteOutcome、mount、reset、NAME
 * 判据:node --check;node test/guards.cases.mjs与test/irreversible-repeat.cases.mjs全PASS
 * 变更:2026-11-25建(本会话dsh_find同参重复触发)
 * 2026-11-28(Gemini 4 Neon): 按sessionId隔离状态防止多会话串台(判据:guards.cases.mjs与irreversible-repeat.cases.mjs)
 * 2026-11-30(Gemini 4 Neon): 统一用toolName修exec.tool.name豁免失效,扩充女仆团轮询豁免,STATES加trimMap防泄漏
 * 2026-12-01(Gemini 4 Neon): 第二阶段收口——LIMIT由3调至5(放行正常调试连跑3-4次,第5次刹死循环),支持入口归一化字段
 * 2026-12-03(Gemini 4 Neon): 新增B轨跨模型轮次碎步压缩(dsh_find合并|/短只读命令合并&&/read窄切片/edit连改)与job_output空轮询硬闸,并增noteOutcome回传结果
 * 2026-12-07(Gemini 4 Neon): analyzeJobOutcome先解包宿主信封res.value;decide防Track B warn吞Track A block;READ_TOOLS/EDIT_TOOLS补齐ops族
 * 2026-12-08(Gemini 4 Neon): Track B 的 find-fragment/read-narrow/edit-fragment 改为 warn 不再硬拦多步重构;hasRepeatOk 兼容 args.REPEAT_OK/repeat_ok
 * ⚠ 踩过:计累计会把正常反复读文件误伤,故A轨只计连续同参,B轨严格区分模型轮次与阶段穿插重置
 */
import { createHash } from 'node:crypto';
import { COMMAND_TOOLS, JOB_TOOLS, cmdText, commandSegments, toolName, trimMap } from './shared.js';

export const NAME = 'repeat-guard';
// 2026-12-01(Gemini 4 Neon): A轨阈值5,正常调试连跑3-4次不打扰,第5次刹住真死循环
const LIMIT = 5;
const TURN_GAP_MS = 250;
const DECAY_MS = 90_000;
const SHORT_CMD_MAX = 120;
// 2026-12-03(Gemini 4 Neon): job_output/ops_job_output移出永久EXEMPT,交由B轨空轮询硬闸治理
const EXEMPT = new Set(['maid_ask', 'inbox_read']);
const CMD_SET = new Set(COMMAND_TOOLS);
// 2026-12-07(Gemini 4 Neon): READ_TOOLS补入ops_read_files/ops_inspect_local_file;EDIT_TOOLS补入ops_replace/ops_batch/apply_patch
const READ_TOOLS = new Set(['read', 'read_file', 'ops_read_file', 'ops_read_files', 'ops_inspect_local_file', 'view_file']);
const EDIT_TOOLS = new Set(['edit', 'edit_file', 'ops_edit_file', 'ops_replace', 'ops_batch', 'apply_patch', 'write', 'write_file', 'ops_write_file']);
const READONLY_BIN = new Set([
  'cat', 'head', 'tail', 'wc', 'stat', 'file', 'pwd', 'which', 'type',
  'echo', 'env', 'printenv', 'ps', 'df', 'free', 'uname', 'whoami', 'id', 'hostname', 'date', 'test', '[',
]);
const GIT_READONLY_SUB = new Set(['status', 'diff', 'log', 'show', 'branch', 'rev-parse', 'describe', 'ls-files', 'remote']);
const STATES = new Map();

function sessionOf(exec) {
  return String(exec?._sessionId || exec?.agent?.session?.id || exec?.sessionId || 'global');
}

function turnOf(exec) {
  const id = exec?._turnId || exec?.rootCallId || exec?.turnId || exec?.agent?.turnId || '';
  return id ? String(id) : '';
}

function tsOf(exec) {
  return typeof exec?._ts === 'number' && Number.isFinite(exec._ts) ? exec._ts : Date.now();
}

function hasRepeatOk(exec) {
  if (process.env.REPEAT_OK === '1') return true;
  // 2026-12-08(Gemini 4 Neon): 兼容非 shell 工具通过 args.REPEAT_OK / args.repeat_ok 显式放行
  const args = exec?.arguments;
  if (args && typeof args === 'object') {
    const flag = args.REPEAT_OK ?? args.repeat_ok;
    if (flag === true || flag === 1 || String(flag || '').trim() === '1') return true;
  }
  const _cmd = exec?._normalized ? exec._cmd : cmdText(args);
  return /REPEAT_OK\s*=\s*1/.test(_cmd);
}

/** 键序归一的JSON:同一份参数换个键序不该算不同,循环引用直接抛给调用方兜底 */
function stableJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
}

function keyOf(exec, name) {
  // 2026-11-30(修):整份参数做哈希,不再截前2000字——大文件只改末尾原来被误判重复
  const args = exec?.arguments ?? {};
  let raw;
  try { raw = stableJson(args); } catch { raw = String(args); }
  return name + '|' + createHash('sha256').update(raw).digest('hex').slice(0, 32);
}

function freshState() {
  return {
    last: null,
    count: 0,
    phase: '',
    find: null,
    cmd: null,
    read: null,
    edit: null,
    jobs: new Map(),
    lastUndo: null,
  };
}

function isNewTurn(bucket, turnId, now) {
  if (!bucket) return true;
  if (turnId || bucket.lastTurnId) return turnId !== bucket.lastTurnId;
  return (now - bucket.lastTs) >= TURN_GAP_MS;
}

function findScopeKey(args) {
  const a = args && typeof args === 'object' ? args : {};
  const list = [];
  if (Array.isArray(a.paths)) {
    for (const p of a.paths) {
      const s = String(p || '').trim().replace(/\\/g, '/').toLowerCase();
      if (s) list.push(s);
    }
  }
  if (a.path) {
    const s = String(a.path).trim().replace(/\\/g, '/').toLowerCase();
    if (s) list.push(s);
  }
  const pathKey = Array.from(new Set(list)).sort().join('|');
  const hasContent = Boolean(String(a.content || '').trim()) || /^content:/i.test(String(a.query || '').trim());
  const mode = hasContent ? 'content' : String(a.mode || 'name').toLowerCase();
  return { pathKey, mode, hasContent };
}

function findTermOf(args, hasContent) {
  const a = args && typeof args === 'object' ? args : {};
  if (hasContent) {
    const c = String(a.content || '').trim();
    if (c) return c;
    const m = /^content:(.*)$/i.exec(String(a.query || '').trim());
    return m ? m[1].trim() : '';
  }
  return String(a.query || '').trim();
}

function isShortReadOnlyCmd(rawCmd) {
  const cmd = String(rawCmd || '').trim();
  if (!cmd || cmd.length > SHORT_CMD_MAX) return false;
  const segs = commandSegments(cmd);
  if (segs.length !== 1) return false;
  if (/(?:^|\s)(?:>>?|1>|2>)|\|\s*tee\b/i.test(cmd)) return false;
  const toks = cmd.split(/\s+/).filter(Boolean);
  if (!toks.length) return false;
  const bin = toks[0].replace(/^["']|["']$/g, '').split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase();
  if (READONLY_BIN.has(bin)) return true;
  if (bin === 'git') {
    const sub = (toks[1] || '').toLowerCase();
    return GIT_READONLY_SUB.has(sub);
  }
  if (bin === 'node' && toks.some((t) => t === '-v' || t === '--version' || t === '--check')) return true;
  if ((bin === 'python' || bin === 'python3' || bin === 'npm') && toks.some((t) => t === '-v' || t === '-V' || t === '--version')) return true;
  return false;
}

function fileTargetOf(args) {
  const a = args && typeof args === 'object' ? args : {};
  let raw = a.file_path ?? a.filePath ?? a.path ?? a.AbsolutePath ?? a.target_file ?? '';
  if (!raw && Array.isArray(a.files) && a.files.length === 1 && a.files[0] && typeof a.files[0] === 'object') {
    raw = a.files[0].path ?? a.files[0].file_path ?? a.files[0].filePath ?? '';
  }
  return String(raw || '').trim().replace(/\\/g, '/').toLowerCase();
}

function readSliceLines(args) {
  const a = args && typeof args === 'object' ? args : {};
  const src = (Array.isArray(a.files) && a.files.length === 1 && a.files[0] && typeof a.files[0] === 'object') ? a.files[0] : a;
  for (const k of ['limit', 'lines', 'line_count', 'max_lines', 'num_lines']) {
    if (src[k] !== undefined) {
      const n = Number(src[k]);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  const s = src.start_line ?? src.startLine ?? src.StartLine;
  const e = src.end_line ?? src.endLine ?? src.EndLine;
  if (s !== undefined && e !== undefined) {
    const sn = Number(s);
    const en = Number(e);
    if (Number.isFinite(sn) && Number.isFinite(en) && en >= sn) return en - sn + 1;
  }
  return 0;
}

function jobIdOf(args) {
  const a = args && typeof args === 'object' ? args : {};
  return String(a.job_id ?? a.jobId ?? a.id ?? '').trim();
}

function resetNonJobBuckets(st, keep) {
  if (keep !== 'find') st.find = null;
  if (keep !== 'cmd') st.cmd = null;
  if (keep !== 'read') st.read = null;
  if (keep !== 'edit') st.edit = null;
}

function checkTrackB(st, exec, name, turnId, now) {
  const args = exec?.arguments ?? {};
  st.lastUndo = null;

  // 1. job_output / ops_job_output空轮询硬闸:首查放行,第2次warn,第3次block
  if (JOB_TOOLS.has(name)) {
    const jid = jobIdOf(args);
    if (!jid) return null;
    const rec = st.jobs.get(jid);
    if (!rec || (now - rec.lastTs) > DECAY_MS) return null;
    const attempt = rec.emptyPolls + 1;
    if (rec.emptyPolls >= 2) {
      return {
        track: 'B',
        action: 'block',
        kind: 'job-empty-poll',
        name,
        count: attempt,
        detail: 'BLOCK job-empty-poll ' + jid + ' x' + attempt,
        message: '[重复闸]作业' + jid + '已达第' + attempt + '次空轮询且仍在运行;请停止轮询,改为等待执行结束后回报结果;确需强查请加REPEAT_OK=1',
      };
    }
    if (rec.emptyPolls >= 1) {
      return {
        track: 'B',
        action: 'warn',
        kind: 'job-empty-poll',
        name,
        count: attempt,
        detail: 'WARN job-empty-poll ' + jid + ' x' + attempt,
        message: '[重复闸]作业' + jid + '第' + attempt + '次空轮询(无新增输出且仍在运行);建议先等执行结束后再回报结果,第3次将拦截',
      };
    }
    return null;
  }

  // 2. dsh_find:同path同模式非翻页,非单词分别单独查询第2次直接block(不分同轮/跨轮);含|的合并查询立即放行并重置
  if (name === 'dsh_find') {
    resetNonJobBuckets(st, 'find');
    st.phase = 'find';
    const { pathKey, mode, hasContent } = findScopeKey(args);
    // 2026-12-06: 未传 path/paths 的全局检索不参与碎步判定——否则不同目录会挤进同一个空桶,
    // 被误判成「同目录拆碎查」;这类查询交给 A 轨(同参连发第 5 次)兜底
    if (!pathKey) return null;
    const term = findTermOf(args, hasContent);
    const offset = Number(args.offset || 0);
    const scope = pathKey + '|' + mode;
    const prev = st.find;
    // 翻页(同一检索词且offset>0)不计入碎步
    if (prev && prev.scope === scope && offset > 0 && term && prev.lastTerm === term) {
      prev.lastTs = now;
      prev.lastTurnId = turnId;
      return null;
    }
    // 已按建议用|合并多词查询时直接放行并重置计数,避免死循环误拦(Gemini 4 Neon)
    if (term && term.includes('|')) {
      const prevSnap = prev ? { ...prev, terms: prev.terms.slice() } : null;
      st.find = { scope, count: 1, terms: [term], lastTerm: term, lastTurnId: turnId, lastTs: now };
      st.lastUndo = () => { st.find = prevSnap; };
      return null;
    }
    const prevSnap = prev ? { ...prev, terms: prev.terms.slice() } : null;
    if (!prev || prev.scope !== scope || (now - prev.lastTs) > DECAY_MS) {
      st.find = { scope, count: 1, terms: term ? [term] : [], lastTerm: term, lastTurnId: turnId, lastTs: now };
      st.lastUndo = () => { st.find = prevSnap; };
      return null;
    }
    // 同目录同模式换新单词(不论同轮或跨轮):第3次才block,前两次放行(Gemini 4 Neon 2026-12-03回调)
    if (term && term !== prev.lastTerm) {
      const mergedTerms = prev.terms.includes(term) ? prev.terms : [...prev.terms, term];
      const merged = mergedTerms.filter(Boolean).join('|') || term;
      const suggestion = hasContent
        ? 'content: "' + merged + '", literal: false'
        : 'query: "' + merged + '"';
      prev.count += 1;
      prev.terms = mergedTerms;
      prev.lastTerm = term;
      prev.lastTurnId = turnId;
      prev.lastTs = now;
      st.lastUndo = () => { st.find = prevSnap; };
      if (prev.count === 2) {
        return {
          track: 'B',
          action: 'warn',
          kind: 'find-fragment',
          name,
          count: prev.count,
          suggestion,
          detail: 'WARN find-fragment x2 ' + suggestion,
          message: '[重复闸]同目录第2次拆查;下次建议一次带上全部并列词:' + suggestion,
        };
      }
      if (prev.count < 3) return null;
      // 2026-12-08(Gemini 4 Neon): find-fragment 降为 warn 不再硬拦递进排障,真死循环由 Track A 同参连发第 5 次兜底
      return {
        track: 'B',
        action: 'warn',
        kind: 'find-fragment',
        name,
        count: prev.count,
        suggestion,
        detail: 'WARN find-fragment x' + prev.count + ' ' + suggestion,
        message: '[重复闸]同目录连续拆查dsh_find(第' + prev.count + '次);建议列齐同义词并用|合并为一次调用:' + suggestion,
      };
    }
    prev.lastTs = now;
    prev.lastTurnId = turnId;
    return null;
  }

  // 3. 短只读命令(单段<=120字):跨轮第3次block并拼cmd1 && cmd2 && cmd3
  if (CMD_SET.has(name)) {
    const rawCmd = (exec?._normalized ? exec._cmd : cmdText(args)).trim();
    // 任意命令执行都会重置edit/find/read阶段(例如写后验证命令清零edit连改)
    resetNonJobBuckets(st, 'cmd');
    st.phase = 'cmd';
    if (!isShortReadOnlyCmd(rawCmd)) {
      st.cmd = null;
      return null;
    }
    const prev = st.cmd;
    const prevSnap = prev ? { ...prev, cmds: prev.cmds.slice() } : null;
    if (!prev || (now - prev.lastTs) > DECAY_MS) {
      st.cmd = { count: 1, cmds: [rawCmd], lastTurnId: turnId, lastTs: now };
      st.lastUndo = () => { st.cmd = prevSnap; };
      return null;
    }
    if (!isNewTurn(prev, turnId, now)) {
      prev.lastTs = now;
      return null;
    }
    prev.count += 1;
    prev.cmds.push(rawCmd);
    prev.lastTurnId = turnId;
    prev.lastTs = now;
    st.lastUndo = () => { st.cmd = prevSnap; };
    if (prev.count >= 3) {
      const merged = prev.cmds.slice(-3).join(' && ');
      return {
        track: 'B',
        action: 'block',
        kind: 'cmd-fragment',
        name,
        count: prev.count,
        suggestion: merged,
        detail: 'BLOCK cmd-fragment x' + prev.count,
        message: '[重复闸]跨轮第' + prev.count + '次单发短只读命令;请合并为一条:' + merged + ';确需单发加REPEAT_OK=1',
      };
    }
    return null;
  }

  // 4. read/read_file/ops_read_file/view_file:极窄切片(<=20行)第4次block,常规小步(<=120行)第3次warn
  if (READ_TOOLS.has(name)) {
    resetNonJobBuckets(st, 'read');
    st.phase = 'read';
    const target = fileTargetOf(args);
    const lines = readSliceLines(args);
    if (!target || lines <= 0 || lines > 120) {
      st.read = null;
      return null;
    }
    const isNarrow = lines <= 20;
    const prev = st.read;
    const prevSnap = prev ? { ...prev } : null;
    if (!prev || prev.target !== target || (now - prev.lastTs) > DECAY_MS) {
      st.read = { target, smallCount: 1, narrowCount: isNarrow ? 1 : 0, lastTurnId: turnId, lastTs: now };
      st.lastUndo = () => { st.read = prevSnap; };
      return null;
    }
    if (!isNewTurn(prev, turnId, now)) {
      prev.lastTs = now;
      return null;
    }
    prev.smallCount += 1;
    prev.narrowCount = isNarrow ? prev.narrowCount + 1 : 0;
    prev.lastTurnId = turnId;
    prev.lastTs = now;
    st.lastUndo = () => { st.read = prevSnap; };
    // 2026-12-08(Gemini 4 Neon): read-narrow 降为 warn 不再硬拦递进排障,真死循环由 Track A 同参连发第 5 次兜底
    if (prev.narrowCount >= 4) {
      return {
        track: 'B',
        action: 'warn',
        kind: 'read-narrow',
        name,
        count: prev.narrowCount,
        detail: 'WARN read-narrow ' + target + ' x' + prev.narrowCount,
        message: '[重复闸]跨轮第' + prev.narrowCount + '次对同一文件做<=20行极窄切片读取(' + target + ');建议加大单次读取行数减少往返',
      };
    }
    if (prev.smallCount >= 3) {
      return {
        track: 'B',
        action: 'warn',
        kind: 'read-small',
        name,
        count: prev.smallCount,
        detail: 'WARN read-small ' + target + ' x' + prev.smallCount,
        message: '[重复闸]跨轮第' + prev.smallCount + '次小步分段读同一文件(' + target + ');建议扩大单次读取窗口减少往返',
      };
    }
    return null;
  }

  // 5. edit/write:跨轮同文件无校验穿插第3次warn、第5次block(严禁提及ops_batch/apply_patch)
  if (EDIT_TOOLS.has(name)) {
    resetNonJobBuckets(st, 'edit');
    st.phase = 'edit';
    const target = fileTargetOf(args);
    if (!target) return null;
    const prev = st.edit;
    const prevSnap = prev ? { ...prev } : null;
    if (!prev || prev.target !== target || (now - prev.lastTs) > DECAY_MS) {
      st.edit = { target, count: 1, lastTurnId: turnId, lastTs: now };
      st.lastUndo = () => { st.edit = prevSnap; };
      return null;
    }
    if (!isNewTurn(prev, turnId, now)) {
      prev.lastTs = now;
      return null;
    }
    prev.count += 1;
    prev.lastTurnId = turnId;
    prev.lastTs = now;
    st.lastUndo = () => { st.edit = prevSnap; };
    // 2026-12-08(Gemini 4 Neon): edit-fragment 降为 warn 不再硬拦正常多步重构,真死循环由 Track A 同参连发第 5 次兜底
    if (prev.count >= 5) {
      return {
        track: 'B',
        action: 'warn',
        kind: 'edit-fragment',
        name,
        count: prev.count,
        detail: 'WARN edit-fragment ' + target + ' x' + prev.count,
        message: '[重复闸]跨轮连续第' + prev.count + '次改同一文件(' + target + ')且未穿插校验;建议整批梳理完再改或先跑一次校验',
      };
    }
    if (prev.count >= 3) {
      return {
        track: 'B',
        action: 'warn',
        kind: 'edit-fragment',
        name,
        count: prev.count,
        detail: 'WARN edit-fragment ' + target + ' x' + prev.count,
        message: '[重复闸]跨轮连续第' + prev.count + '次改同一文件(' + target + ')且未穿插校验;建议合并改动或先跑一次校验',
      };
    }
    return null;
  }

  // 其它工具穿插:重置碎步阶段
  resetNonJobBuckets(st, '');
  st.phase = 'other';
  return null;
}

export function decide(exec) {
  // 2026-12-01(Gemini 4 Neon):优先复用入口归一化字段,同时兼容独立单测直传raw exec
  const name = exec?._tool || toolName(exec);
  if (EXEMPT.has(name)) return null;
  const sid = sessionOf(exec);
  const st = STATES.get(sid) || freshState();
  const key = keyOf(exec, name);
  if (st.last === key) st.count += 1;
  else { st.last = key; st.count = 1; }
  // 2026-11-30(Gemini 4 Neon):刷新活跃顺序并限容256,防多会话长跑内存泄漏
  STATES.delete(sid);
  STATES.set(sid, st);
  trimMap(STATES, 256);

  if (hasRepeatOk(exec)) return null;

  // B轨先判(如job_output空轮询、dsh_find跨轮碎步等)
  const turnId = turnOf(exec);
  const now = tsOf(exec);
  const hitB = checkTrackB(st, exec, name, turnId, now);
  // 2026-12-07(Gemini 4 Neon): Track B仅返回warn时若Track A已达LIMIT,优先返回Track A block防止死循环被warn吞掉
  if (hitB && (hitB.action !== 'warn' || st.count < LIMIT)) return hitB;

  // A轨同参连续LIMIT=5保持不变
  if (st.count >= LIMIT) {
    return { track: 'A', action: 'block', kind: 'same-args', name, count: st.count };
  }
  if (hitB) return hitB;
  return null;
}

function isFailedResult(res) {
  if (!res) return false;
  if (res instanceof Error) return true;
  if (typeof res === 'object') {
    if (res.ok === false || res.isError === true) return true;
    if (res.error && typeof res.error !== 'boolean') return true;
    if (typeof res.exitCode === 'number' && res.exitCode !== 0 && !('running' in res) && res.status !== 'running') return true;
  }
  return false;
}

function analyzeJobOutcome(res) {
  if (res == null) return { running: true, hasOutput: false, status: 'running' };
  // 2026-12-07(Gemini 4 Neon): 先解包宿主信封res.value,避免把信封自带res.content误判为有新输出导致空轮询闸失效
  if (typeof res === 'object' && !Array.isArray(res)) {
    if ('isError' in res && 'value' in res && res.value !== undefined) {
      return analyzeJobOutcome(res.value);
    }
    if (res.value && typeof res.value === 'object' && !Array.isArray(res.value)) {
      return analyzeJobOutcome(res.value);
    }
  }
  if (typeof res === 'string') {
    const t = res.trim();
    const done = /\b(?:done|completed|finished|exited|failed|error)\b|已完成|已结束/i.test(t);
    const emptyHint = !t || /^(?:\[?running\]?|no new output|still running|运行中|暂无新输出)$/i.test(t);
    return { running: !done, hasOutput: !emptyHint, status: done ? 'done' : 'running' };
  }
  if (typeof res === 'object') {
    const data = res.data && typeof res.data === 'object' ? res.data : res;
    const status = String(data.status ?? res.status ?? '').toLowerCase();
    const doneByStatus = Boolean(status) && ['done', 'completed', 'finished', 'exited', 'failed', 'cancelled', 'canceled', 'stopped', 'error'].includes(status);
    const doneByFlag = data.done === true || res.done === true || data.completed === true || res.completed === true || data.running === false || res.running === false || typeof (data.exitCode ?? res.exitCode) === 'number';
    const running = !(doneByStatus || doneByFlag);
    const mcpArr = Array.isArray(res) ? res : (Array.isArray(res.content) ? res.content : (Array.isArray(data.content) ? data.content : []));
    const mcpTexts = mcpArr.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text);
    const chunks = [
      data.stdout, data.stderr, data.output, data.text, data.delta,
      res.stdout, res.stderr, res.output, res.text, res.delta,
      ...mcpTexts,
    ].filter((x) => typeof x === 'string' && x.trim().length > 0);
    const hasOutput = chunks.length > 0 || (typeof data.newBytes === 'number' && data.newBytes > 0) || (typeof res.newBytes === 'number' && res.newBytes > 0);
    return { running, hasOutput, status: status || (running ? 'running' : 'done') };
  }
  return { running: false, hasOutput: true, status: 'done' };
}

/** 2026-12-03(Gemini 4 Neon):执行结果回传——失败重试回滚碎步计数,job_output回传是否空轮询/状态变更 */
export function noteOutcome(exec, res) {
  const name = exec?._tool || toolName(exec);
  if (EXEMPT.has(name)) return;
  const sid = sessionOf(exec);
  const st = STATES.get(sid);
  if (!st) return;

  if (JOB_TOOLS.has(name)) {
    const jid = jobIdOf(exec?.arguments);
    if (!jid) return;
    const now = tsOf(exec);
    const out = analyzeJobOutcome(res);
    const prev = st.jobs.get(jid) || { emptyPolls: 0, lastStatus: '', lastTs: now };
    const statusChanged = Boolean(prev.lastStatus) && prev.lastStatus !== out.status;
    if (!out.running || out.hasOutput || statusChanged) {
      prev.emptyPolls = 0;
      // 作业有新输出或状态变更时也清零A轨计数,防活跃流式作业误触LIMIT=5
      st.count = 0;
    } else {
      prev.emptyPolls += 1;
    }
    prev.lastStatus = out.status;
    prev.lastTs = now;
    st.jobs.delete(jid);
    st.jobs.set(jid, prev);
    trimMap(st.jobs, 64);
    return;
  }

  // 失败重试不计碎步
  if (isFailedResult(res) && typeof st.lastUndo === 'function') {
    st.lastUndo();
    st.lastUndo = null;
  }
}

export function check(exec) {
  const hit = decide(exec);
  if (!hit) return null;
  if (hit.track === 'B') {
    return {
      source: NAME,
      action: hit.action || 'block',
      detail: hit.detail || ('BLOCK ' + hit.kind + ' ' + hit.name + ' x' + hit.count),
      message: hit.message,
    };
  }
  return {
    source: NAME,
    action: 'block',
    detail: 'BLOCK repeat ' + hit.name + ' x' + hit.count,
    message: '[重复闸]同一调用已连续第' + hit.count + '次:' + hit.name + ';先读上次结果再决定,确实要重发请加REPEAT_OK=1或传repeat_ok=true',
  };
}

/** 探针用:清状态 */
export function reset(sessionId) {
  if (sessionId) STATES.delete(String(sessionId));
  else STATES.clear();
}

export function mount(chain, config = {}) {
  chain.push({
    name: NAME,
    enabled: config.enabled !== false && process.env.REPEAT_GUARD_OFF !== '1',
    check,
  });
  return chain;
}
