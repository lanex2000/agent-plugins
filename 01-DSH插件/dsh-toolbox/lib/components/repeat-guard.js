/**
 * 做什么:components/repeat-guard.js —— 重复调用闸:A轨同参连发第5次/A-B交替6次硬拦;B轨跨模型轮次碎步压缩、空轮询与网络失败熔断硬闸
 * 入口:decide、check、noteOutcome、mount、reset、NAME
 * 判据:node --check;node test/guards.cases.mjs与test/irreversible-repeat.cases.mjs全PASS
 * 变更:2026-11-25建(本会话dsh_find同参重复触发)
 * 2026-11-28(Gemini 4 Neon): 按sessionId隔离状态防止多会话串台(判据:guards.cases.mjs与irreversible-repeat.cases.mjs)
 * 2026-11-30(Gemini 4 Neon): 统一用toolName修exec.tool.name豁免失效,扩充女仆团轮询豁免,STATES加trimMap防泄漏
 * 2026-12-01(Gemini 4 Neon): 第二阶段收口——LIMIT由3调至5(放行正常调试连跑3-4次,第5次刹死循环),支持入口归一化字段
 * 2026-12-03(Gemini 4 Neon): 新增B轨跨模型轮次碎步压缩(dsh_find合并|/短只读命令合并&&/read窄切片/edit连改)与job_output空轮询硬闸,并增noteOutcome回传结果
 * 2026-12-07(Gemini 4 Neon): analyzeJobOutcome先解包宿主信封res.value;decide防Track B warn吞Track A block;READ_TOOLS/EDIT_TOOLS补齐ops族
 * 2026-12-08(Gemini 4 Neon): Track B 的 find-fragment/read-narrow/edit-fragment 改为 warn 不再硬拦多步重构;hasRepeatOk 兼容 args.REPEAT_OK/repeat_ok
 * 2026-12-12(Gemini 4 Neon): 复用shared.js的READ_TOOLS/WRITE_INVALIDATE_TOOLS/hasOkFlag并合并重复warn分支
 * 2026-12-17(Gemini 4 Neon): v10 P0-3——新指纹分支改samePolls:0消除Track B首轮误报;maid_session(read)按requestId/会话分桶;BOARD_RESET_TOOLS补maid_session(send);outcomeDigest剔除ts/timestamp/requestId/durationMs等易变元字段
 * 2026-12-20(Gemini 4 Neon): 新增网络熔断(3min内git push/pull/fetch/clone、gh、curl/wget/iwr/irm连续失败2次即硬拦,先于REPEAT_OK=1生效,补纯文本curl超时识别)
 * ⚠ 踩过:计累计会把正常反复读文件误伤,故A轨只计连续同参,B轨严格区分模型轮次与阶段穿插重置
 */
import { createHash } from 'node:crypto';
import { resolveSessionId } from '../../../_shared/core/session-id.mjs';
import {
  COMMAND_TOOLS,
  JOB_TOOLS,
  READ_TOOLS,
  WRITE_INVALIDATE_TOOLS,
  commandSegments,
  hasOkFlag,
  stripComments,
  stripSafeQuoted,
  trimMap,
} from './shared.js';

// === 常量与状态表 ===
export const NAME = 'repeat-guard';
// A轨阈值5,正常调试连跑3-4次不打扰,第5次刹住真死循环
const LIMIT = 5;
const TURN_GAP_MS = 250;
const DECAY_MS = 90_000;
const SHORT_CMD_MAX = 120;
// job_output/ops_job_output移出永久EXEMPT,交由B轨空轮询硬闸治理
const EXEMPT = new Set(['maid_ask', 'inbox_read']);
const CMD_SET = new Set(COMMAND_TOOLS);
const READONLY_BIN = new Set([
  'cat', 'head', 'tail', 'wc', 'stat', 'file', 'pwd', 'which', 'type',
  'echo', 'env', 'printenv', 'ps', 'df', 'free', 'uname', 'whoami', 'id', 'hostname', 'date', 'test', '[',
]);
const GIT_READONLY_SUB = new Set(['status', 'diff', 'log', 'show', 'branch', 'rev-parse', 'describe', 'ls-files', 'remote']);
const BOARD_RESET_TOOLS = new Set(['spawn_teammate', 'team_task_create', 'team_task_update', 'send_message', 'maid_session:send']);
const VOLATILE_DIGEST_KEYS = new Set([
  'ts', 'timestamp', 'requestId', 'request_id', 'durationMs', 'duration_ms',
  'elapsedMs', 'elapsed_ms', 'fetchedAt', 'fetched_at', 'serverTime', 'server_time',
  'traceId', 'trace_id', 'callId', 'call_id',
]);
const STATES = new Map();

// === 摘要与状态辅助 ===
function isBoardResetCall(name, args) {
  if (BOARD_RESET_TOOLS.has(name)) return true;
  if (name === 'maid_session') {
    const act = String(args?.action ?? '').trim().toLowerCase();
    return act === 'send' && BOARD_RESET_TOOLS.has('maid_session:send');
  }
  return false;
}

function boardPollKind(name, args) {
  if (name === 'team_task_list') return 'team_task_list';
  if (name === 'maid_team') {
    const act = String(args?.action ?? 'board').trim().toLowerCase();
    return act === 'board' ? 'maid_team:board' : null;
  }
  if (name === 'maid_session') {
    const act = String(args?.action ?? '').trim().toLowerCase();
    if (act !== 'read') return null;
    // 按 requestId/会话标识分桶,避免不同会话或请求读回执互相串台
    const bucket = String(
      args?.requestId ?? args?.request_id ?? args?.sessionId ?? args?.session_id ?? args?.target ?? args?.id ?? '',
    ).trim();
    return bucket ? ('maid_session:read:' + bucket) : 'maid_session:read';
  }
  return null;
}

/** 递归序列化并剔除 ts/timestamp/requestId/durationMs 等易变元字段 */
function stableDigestJson(v, seen = new WeakSet()) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (seen.has(v)) return '"[Circular]"';
  seen.add(v);
  if (Array.isArray(v)) return '[' + v.map((item) => stableDigestJson(item, seen)).join(',') + ']';
  const keys = Object.keys(v).filter((k) => !VOLATILE_DIGEST_KEYS.has(k)).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableDigestJson(v[k], seen)).join(',') + '}';
}

function outcomeDigest(res) {
  let raw = '';
  try {
    if (typeof res === 'string') {
      const trimmed = res.trim();
      if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        try { raw = stableDigestJson(JSON.parse(trimmed)); } catch { raw = res; }
      } else {
        raw = res;
      }
    } else if (res && typeof res === 'object') {
      raw = stableDigestJson(res);
    } else {
      raw = String(res ?? '');
    }
  } catch {
    raw = String(res ?? '');
  }
  return createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

function sessionOf(exec) {
  return resolveSessionId(exec);
}

function turnOf(exec) {
  const id = exec?._turnId || exec?.rootCallId || exec?.turnId || exec?.agent?.turnId || '';
  return id ? String(id) : '';
}

function tsOf(exec) {
  return typeof exec?._ts === 'number' && Number.isFinite(exec._ts) ? exec._ts : Date.now();
}

/** 键序归一的JSON:同一份参数换个键序不该算不同,循环引用直接抛给调用方兜底 */
function stableJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
}

function keyOf(exec, name) {
  // 对整份参数做哈希,避免大文件只改末尾时被误判重复
  const args = exec?.arguments ?? {};
  let raw;
  try { raw = stableJson(args); } catch { raw = String(args); }
  return name + '|' + createHash('sha256').update(raw).digest('hex').slice(0, 32);
}

const MAX_UNDOS_PER_SESSION = 32;

function freshState() {
  return {
    last: null,
    count: 0,
    recentKeys: [],
    phase: '',
    find: null,
    cmd: null,
    read: null,
    edit: null,
    jobs: new Map(),
    boards: new Map(),
    netFails: new Map(),
    undos: new Map(),
    undoByExec: new WeakMap(),
    bucketSeq: { find: 0, cmd: 0, read: 0, edit: 0 },
  };
}

function callIdKeyOf(exec) {
  const cid = exec?.callId ?? exec?.id ?? exec?._callId ?? '';
  return cid ? ('cid:' + String(cid)) : '';
}

function clearUndo(st, exec) {
  const ukey = callIdKeyOf(exec);
  if (ukey) st.undos.delete(ukey);
  else if (exec && typeof exec === 'object') st.undoByExec.delete(exec);
}

function recordUndo(st, exec, bucket, fn) {
  st.bucketSeq[bucket] = (st.bucketSeq[bucket] || 0) + 1;
  const seq = st.bucketSeq[bucket];
  const rec = { bucket, seq, fn };
  const ukey = callIdKeyOf(exec);
  if (ukey) {
    st.undos.delete(ukey);
    st.undos.set(ukey, rec);
    trimMap(st.undos, MAX_UNDOS_PER_SESSION);
  } else if (exec && typeof exec === 'object') {
    st.undoByExec.set(exec, rec);
  }
}

// === 碎步与参数解析 ===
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
  if (bin === 'git') return GIT_READONLY_SUB.has((toks[1] || '').toLowerCase());
  if (bin === 'node' && toks.some((t) => t === '-v' || t === '--version')) return true;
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
  if (keep !== 'find' && st.find !== null) { st.find = null; st.bucketSeq.find += 1; }
  if (keep !== 'cmd' && st.cmd !== null) { st.cmd = null; st.bucketSeq.cmd += 1; }
  if (keep !== 'read' && st.read !== null) { st.read = null; st.bucketSeq.read += 1; }
  if (keep !== 'edit' && st.edit !== null) { st.edit = null; st.bucketSeq.edit += 1; }
}

function trackBHit(action, kind, name, count, detail, message, extra = null) {
  return { track: 'B', action, kind, name, count, ...(extra || {}), detail, message };
}

// === B轨碎步与轮询 ===
function checkTrackB(st, exec, name, turnId, now) {
  const args = exec?.arguments ?? {};
  clearUndo(st, exec);

  // 1. job_output / ops_job_output空轮询硬闸:首查放行,第2次warn,第3次block
  if (JOB_TOOLS.has(name)) {
    const jid = jobIdOf(args);
    if (!jid) return null;
    const rec = st.jobs.get(jid);
    if (!rec || (now - rec.lastTs) > DECAY_MS || rec.emptyPolls < 1) return null;
    const attempt = rec.emptyPolls + 1;
    const isBlock = rec.emptyPolls >= 2;
    return trackBHit(
      isBlock ? 'block' : 'warn',
      'job-empty-poll',
      name,
      attempt,
      (isBlock ? 'BLOCK' : 'WARN') + ' job-empty-poll ' + jid + ' x' + attempt,
      isBlock
        ? '[重复闸]作业' + jid + '已达第' + attempt + '次空轮询且仍在运行;请停止轮询,改为等待执行结束后回报结果;确需强查请先等后台结束'
        : '[重复闸]作业' + jid + '第' + attempt + '次空轮询(无新增输出且仍在运行);建议先等执行结束后再回报结果,第3次将拦截',
      {
        fixHint: isBlock
          ? '停止轮询作业 ' + jid + ',等后台结束后再回报结果'
          : '暂缓轮询作业 ' + jid + ',等待产生新输出或结束后再查',
      },
    );
  }

  // 1b. 任务板/会话回读无变化去重: team_task_list / maid_team(board) / maid_session(read) 连续无变化第2次warn,第3次block
  const boardKind = boardPollKind(name, args);
  if (boardKind) {
    const rec = st.boards.get(boardKind);
    if (rec && (now - rec.lastTs) <= DECAY_MS && rec.samePolls >= 1) {
      const attempt = rec.samePolls + 1;
      const isBlock = rec.samePolls >= 2;
      return trackBHit(
        isBlock ? 'block' : 'warn',
        'board-unchanged-poll',
        name,
        attempt,
        (isBlock ? 'BLOCK' : 'WARN') + ' board-unchanged-poll ' + boardKind + ' x' + attempt,
        isBlock
          ? '[重复闸] ' + boardKind + ' 连续第' + attempt + '次结果无变化;请停止重复查板,等状态变化后再查;确需强查请传 repeat_ok:true'
          : '[重复闸] ' + boardKind + ' 第' + attempt + '次结果无变化;第3次将拦截,建议暂缓查板或先推动在办项',
        { fixHint: '等待派单/改卡或新消息后再调用 ' + boardKind + ',确需强查传 repeat_ok:true' },
      );
    }
    return null;
  }
  if (isBoardResetCall(name, args)) {
    st.boards.clear();
  }

  // 2. dsh_find:同path同模式非翻页,连续换词第2次起warn;含|的合并查询立即放行并重置
  if (name === 'dsh_find') {
    resetNonJobBuckets(st, 'find');
    st.phase = 'find';
    const { pathKey, mode, hasContent } = findScopeKey(args);
    if (!pathKey) return null;
    const term = findTermOf(args, hasContent);
    const offset = Number(args.offset || 0);
    const scope = pathKey + '|' + mode;
    const prev = st.find;
    if (prev && prev.scope === scope && offset > 0 && term && prev.lastTerm === term) {
      prev.lastTs = now;
      prev.lastTurnId = turnId;
      return null;
    }
    const prevSnap = prev ? { ...prev, terms: prev.terms.slice() } : null;
    if (term && term.includes('|')) {
      st.find = { scope, count: 1, terms: [term], lastTerm: term, lastTurnId: turnId, lastTs: now };
      recordUndo(st, exec, 'find', () => { st.find = prevSnap; });
      return null;
    }
    if (!prev || prev.scope !== scope || (now - prev.lastTs) > DECAY_MS) {
      st.find = { scope, count: 1, terms: term ? [term] : [], lastTerm: term, lastTurnId: turnId, lastTs: now };
      recordUndo(st, exec, 'find', () => { st.find = prevSnap; });
      return null;
    }
    if (term && term !== prev.lastTerm) {
      const mergedTerms = prev.terms.includes(term) ? prev.terms : [...prev.terms, term];
      const merged = mergedTerms.filter(Boolean).join('|') || term;
      const suggestion = hasContent ? 'content: "' + merged + '", literal: false' : 'query: "' + merged + '"';
      prev.count += 1;
      prev.terms = mergedTerms;
      prev.lastTerm = term;
      prev.lastTurnId = turnId;
      prev.lastTs = now;
      recordUndo(st, exec, 'find', () => { st.find = prevSnap; });
      if (prev.count >= 2) {
        const msg = prev.count === 2
          ? '[重复闸]同目录第2次拆查;下次建议一次带上全部并列词:' + suggestion
          : '[重复闸]同目录连续拆查dsh_find(第' + prev.count + '次);建议列齐同义词并用|合并为一次调用:' + suggestion;
        return trackBHit('warn', 'find-fragment', name, prev.count, 'WARN find-fragment x' + prev.count + ' ' + suggestion, msg, {
          suggestion,
          fixHint: '合并为单次 dsh_find(' + suggestion + ') 检索',
        });
      }
    }
    prev.lastTs = now;
    prev.lastTurnId = turnId;
    return null;
  }

  // 3. 短只读命令(单段<=120字):跨轮第3次block并拼cmd1 && cmd2 && cmd3
  if (CMD_SET.has(name)) {
    const rawCmd = exec._cmd.trim();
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
      recordUndo(st, exec, 'cmd', () => { st.cmd = prevSnap; });
      return null;
    }
    if (!isNewTurn(prev, turnId, now)) {
      prev.lastTs = now;
      return null;
    }
    const nextCount = prev.count + 1;
    if (nextCount >= 3) {
      const merged = [...prev.cmds, rawCmd].slice(-3).join(' && ');
      return trackBHit(
        'block', 'cmd-fragment', name, nextCount,
        'BLOCK cmd-fragment x' + nextCount,
        '[重复闸]跨轮第' + nextCount + '次单发短只读命令;请合并为一条:' + merged + ';确需单发加REPEAT_OK=1',
        { suggestion: merged, fixHint: '合并为单条只读命令执行: ' + merged },
      );
    }
    prev.count = nextCount;
    prev.cmds.push(rawCmd);
    prev.lastTurnId = turnId;
    prev.lastTs = now;
    recordUndo(st, exec, 'cmd', () => { st.cmd = prevSnap; });
    return null;
  }

  // 4. 读工具:极窄切片(<=20行)第4次/常规小步(<=120行)第3次warn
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
      recordUndo(st, exec, 'read', () => { st.read = prevSnap; });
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
    recordUndo(st, exec, 'read', () => { st.read = prevSnap; });
    if (prev.narrowCount >= 4 || prev.smallCount >= 3) {
      const narrow = prev.narrowCount >= 4;
      const kind = narrow ? 'read-narrow' : 'read-small';
      const count = narrow ? prev.narrowCount : prev.smallCount;
      const msg = narrow
        ? '[重复闸]跨轮第' + count + '次对同一文件做<=20行极窄切片读取(' + target + ');建议加大单次读取行数减少往返'
        : '[重复闸]跨轮第' + count + '次小步分段读同一文件(' + target + ');建议扩大单次读取窗口减少往返';
      return trackBHit('warn', kind, name, count, 'WARN ' + kind + ' ' + target + ' x' + count, msg, {
        fixHint: '增大单次读取窗口(如 limit:200)减少对 ' + target + ' 的分段往返',
      });
    }
    return null;
  }

  // 5. edit/write:跨轮同文件无校验穿插第3次起warn(严禁提及ops_batch/apply_patch)
  if (WRITE_INVALIDATE_TOOLS.has(name)) {
    resetNonJobBuckets(st, 'edit');
    st.phase = 'edit';
    const target = fileTargetOf(args);
    if (!target) return null;
    const prev = st.edit;
    const prevSnap = prev ? { ...prev } : null;
    if (!prev || prev.target !== target || (now - prev.lastTs) > DECAY_MS) {
      st.edit = { target, count: 1, lastTurnId: turnId, lastTs: now };
      recordUndo(st, exec, 'edit', () => { st.edit = prevSnap; });
      return null;
    }
    if (!isNewTurn(prev, turnId, now)) {
      prev.lastTs = now;
      return null;
    }
    prev.count += 1;
    prev.lastTurnId = turnId;
    prev.lastTs = now;
    recordUndo(st, exec, 'edit', () => { st.edit = prevSnap; });
    if (prev.count >= 3) {
      const advice = prev.count >= 5 ? '建议整批梳理完再改' : '建议合并改动';
      return trackBHit(
        'warn', 'edit-fragment', name, prev.count,
        'WARN edit-fragment ' + target + ' x' + prev.count,
        '[重复闸]跨轮连续第' + prev.count + '次改同一文件(' + target + ');' + advice,
        { fixHint: '合并 ' + target + ' 剩余修改一次性写入,改完直接提交推送走 CI' },
      );
    }
    return null;
  }

  // 其它工具穿插:重置碎步阶段
  resetNonJobBuckets(st, '');
  st.phase = 'other';
  return null;
}

// === 网络熔断与总判定 ===
const NET_FUSE_WINDOW_MS = 3 * 60 * 1000;
const NET_FAIL_ERR_RE = /Could not connect|Connection reset|Failed to connect|Connection was reset|timed out|after \d+ ms|TLS handshake timeout|unable to access|ECONNRESET|ECONNREFUSED|ETIMEDOUT|SSL_ERROR|schannel|Could not resolve host/i;
const GH_LOCAL_ONLY_RE = /^\s*(?:[^\s;&|]*[\\/])?gh(?:\.exe)?\s+(?:--version|-v|--help|-h|help|completion|alias|config)\b/i;
function netFuseKeys(exec) {
  const raw = String(exec?._cmd || exec?.arguments?.command || exec?.arguments?.code || '');
  if (!raw) return [];
  const cleaned = stripSafeQuoted(stripComments(raw));
  const keys = new Set();
  for (const seg of commandSegments(cleaned)) {
    const s = seg.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, '').replace(/^(?:sudo|env|doas|nohup|command)\s+/i, '');
    if (!s) continue;
    const gm = /^(?:[^\s;&|]*[\\/])?git(?:\.exe)?\s+(?:(?:-[A-Za-z](?:\s+\S+)?|--[a-zA-Z0-9-]+(?:=\S+)?)\s+)*(push|pull|fetch|clone)\b/i.exec(s);
    if (gm) { keys.add('git ' + gm[1].toLowerCase()); continue; }
    if (/^(?:[^\s;&|]*[\\/])?gh(?:\.exe)?(?:\s|$)/i.test(s) && !GH_LOCAL_ONLY_RE.test(s)) {
      keys.add('gh');
      continue;
    }
    if (/^(?:[^\s;&|]*[\\/])?(?:curl|wget|Invoke-WebRequest|iwr|Invoke-RestMethod|irm)(?:\.exe)?(?:\s|$)/i.test(s)) {
      keys.add('http-net');
    }
  }
  return [...keys];
}
function netFuseCheck(st, exec, now) {
  const keys = netFuseKeys(exec);
  if (!keys.length) return null;
  for (const key of keys) {
    const rec = st.netFails.get(key);
    if (rec && (now - rec.lastTs) <= NET_FUSE_WINDOW_MS && rec.count >= 2) {
      return { track: 'B', action: 'block', kind: 'net-fuse', name: exec._tool, count: rec.count + 1, detail: 'BLOCK net-fuse ' + key + ' x' + (rec.count + 1), message: '[网络熔断] ' + key + ' 已连续 ' + rec.count + ' 次连接失败,禁止原地 Start-Sleep 重试,请立即停止并向大人汇报网络/代理故障', fixHint: '停止原地重试,向大人汇报网络/代理故障' };
    }
  }
  return null;
}

export function decide(exec) {
  const name = exec._tool;
  if (EXEMPT.has(name)) return null;
  const sid = sessionOf(exec);
  const st = STATES.get(sid) || freshState();
  const key = keyOf(exec, name);
  if (st.last === key) st.count += 1;
  else { st.last = key; st.count = 1; }
  st.recentKeys.push(key);
  if (st.recentKeys.length > 6) st.recentKeys.shift();
  STATES.delete(sid);
  STATES.set(sid, st);
  trimMap(STATES, 256);

  // 网络熔断必须在 REPEAT_OK=1 之前生效, 防止环境变量绕过2次熔断
  const nowFuse = tsOf(exec);
  const netHit = netFuseCheck(st, exec, nowFuse);
  if (netHit) return netHit;

  if (hasOkFlag('REPEAT_OK', exec)) return null;

  const turnId = turnOf(exec);
  const now = tsOf(exec);
  const hitB = checkTrackB(st, exec, name, turnId, now);
  const isAltLoop = st.recentKeys.length === 6
    && st.recentKeys[0] !== st.recentKeys[1]
    && st.recentKeys[0] === st.recentKeys[2] && st.recentKeys[2] === st.recentKeys[4]
    && st.recentKeys[1] === st.recentKeys[3] && st.recentKeys[3] === st.recentKeys[5];
  if (hitB && (hitB.action !== 'warn' || (st.count < LIMIT && !isAltLoop))) return hitB;

  if (st.count >= LIMIT) {
    return { track: 'A', action: 'block', kind: 'same-args', name, count: st.count };
  }
  if (isAltLoop) {
    return {
      track: 'A',
      action: 'block',
      kind: 'alt-loop',
      name,
      count: 6,
      detail: 'BLOCK alt-loop ' + name + ' x6',
      message: '[重复闸]检测到 A-B 交替重复调用循环(连续6次),请跳出重试循环并改换排查路径(确需放行加REPEAT_OK=1)',
      fixHint: '停止交替重试,检查前置状态或换用不同参数/工具',
    };
  }
  return hitB || null;
}

// === 结果回传与挂载 ===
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
    const EMPTY_JOB_HINT_RE = /^(?:\[?running\]?|no new output|still running|运行中|暂无新输出)$/i;
    const chunks = [
      data.stdout, data.stderr, data.output, data.text, data.delta,
      res.stdout, res.stderr, res.output, res.text, res.delta,
      ...mcpTexts,
    ].filter((x) => typeof x === 'string' && x.trim().length > 0 && !EMPTY_JOB_HINT_RE.test(x.trim()));
    const hasOutput = chunks.length > 0 || (typeof data.newBytes === 'number' && data.newBytes > 0) || (typeof res.newBytes === 'number' && res.newBytes > 0);
    return { running, hasOutput, status: status || (running ? 'running' : 'done') };
  }
  return { running: false, hasOutput: true, status: 'done' };
}

/** 执行结果回传——失败重试回滚碎步计数,job_output回传是否空轮询/状态变更 */
export function noteOutcome(exec, res) {
  const name = exec._tool;
  if (EXEMPT.has(name)) return;
  const sid = sessionOf(exec);
  const st = STATES.get(sid);
  if (!st) return;
  // 记录网络命令连接失败(多段遍历 netFuseKeys;补齐纯文本 curl: (28) Connection timed out)
  const netKeys = netFuseKeys(exec);
  if (netKeys.length) {
    let txt = '';
    if (typeof res === 'string') {
      txt = res;
    } else {
      try { txt = JSON.stringify(res ?? '') ?? ''; }
      catch { txt = String(res ?? ''); }
    }
    const nowN = tsOf(exec);
    const hasNetErr = NET_FAIL_ERR_RE.test(txt);
    const impliedFail = isFailedResult(res) || /\brc=[1-9]\d*\b|fatal:\s*unable to access|TLS handshake timeout|\bcurl:\s*\((?!0\))\d+\)|\bConnection timed out\b/i.test(txt);
    if (hasNetErr && impliedFail) {
      for (const netKey of netKeys) {
        const prev = st.netFails.get(netKey);
        const count = prev && (nowN - prev.lastTs) <= NET_FUSE_WINDOW_MS ? prev.count + 1 : 1;
        st.netFails.set(netKey, { count, lastTs: nowN });
      }
      trimMap(st.netFails, 16);
    } else if (!impliedFail) {
      for (const netKey of netKeys) st.netFails.delete(netKey);
    }
  }

  const boardKind = boardPollKind(name, exec?.arguments);
  if (boardKind) {
    const now = tsOf(exec);
    const digest = outcomeDigest(res);
    const prev = st.boards.get(boardKind);
    if (prev && prev.lastDigest === digest && (now - prev.lastTs) <= DECAY_MS) {
      prev.samePolls += 1;
      prev.lastTs = now;
    } else {
      st.boards.set(boardKind, { lastDigest: digest, samePolls: 0, lastTs: now });
    }
    trimMap(st.boards, 32);
    return;
  }
  if (isBoardResetCall(name, exec?.arguments)) {
    st.boards.clear();
  }

  if (JOB_TOOLS.has(name)) {
    const jid = jobIdOf(exec?.arguments);
    if (!jid) return;
    const now = tsOf(exec);
    const out = analyzeJobOutcome(res);
    const prev = st.jobs.get(jid) || { emptyPolls: 0, lastStatus: '', lastTs: now };
    const statusChanged = Boolean(prev.lastStatus) && prev.lastStatus !== out.status;
    if (!out.running || out.hasOutput || statusChanged) {
      prev.emptyPolls = 0;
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

  const ukey = callIdKeyOf(exec);
  let undoRec = null;
  if (ukey) {
    undoRec = st.undos.get(ukey);
    st.undos.delete(ukey);
  } else if (exec && typeof exec === 'object') {
    undoRec = st.undoByExec.get(exec);
    st.undoByExec.delete(exec);
  }
  if (isFailedResult(res) && undoRec && typeof undoRec.fn === 'function') {
    // 仅当该桶未被后续并发调用覆盖时才回滚,防前序失败误回滚后序状态
    if (st.bucketSeq[undoRec.bucket] === undoRec.seq) {
      undoRec.fn();
    }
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
      ...(hit.fixHint ? { fixHint: hit.fixHint } : {}),
    };
  }
  return {
    source: NAME,
    action: 'block',
    detail: 'BLOCK repeat ' + hit.name + ' x' + hit.count,
    message: '[重复闸]同一调用已连续第' + hit.count + '次:' + hit.name + ';先读上次结果再决定,确实要重发请加REPEAT_OK=1或传repeat_ok=true',
    fixHint: '先核对上次 ' + hit.name + ' 结果并调整参数,确需重发传 repeat_ok:true',
  };
}

/** 探针用:清状态 */
export function reset(sessionId) {
  if (sessionId) STATES.delete(String(sessionId));
  else STATES.clear();
}
export const clear = reset;

export function mount(chain, config = {}) {
  chain.push({
    name: NAME,
    enabled: config.enabled !== false && process.env.REPEAT_GUARD_OFF !== '1',
    check,
  });
  return chain;
}
