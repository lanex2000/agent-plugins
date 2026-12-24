/**
 * 做什么:tools/execute钩子本体(工序闸P1/P2/P5、F3写盘识别、待命只读锁、助理轻分层、改件留痕、拉人票扣减与调用日志)
 * 入口:touchedPath、summarizeArgs、isMaidSubagent、mountCallGate
 * 判据:node --check;桩ctx里tools/execute钩子仍在且事件名单不变;改一次文件后台账多一行
 * 变更:2026-12-20(Gemini 4 Neon) 收敛:AsyncLocalStorage消除TOUCHED_PATH并发竞态;调用日志脱敏只记argKeys/长度/类别;待命锁(standby=true)双端硬拦子格全工具与主格派活/非read写盘;全格硬拦通用子代理工具及子格spawn;spawn拉人票一次性硬扣减(已占slug先拒不耗票,isError/ok:false错误信封退票回滚slug,被拦锁定maid_mode自助授权);isMaidSubagent与isAssistantAgent兼容exec.scope对象并查subagents.namesOf;助理禁写源码/apply_patch/ops_batch/maid_git(commit)/终审approved/串联命令,白名单仅放行只读git并拦截--output/-o/文件重定向(放行2>&1);ASSISTANT_WARNED_ONCE有界Set随dispose清理;writeGate纯文件工具判定逐hit核对
 * ⚠ 踩过:钩子里的日志/审计失败可以吞,但不许反过来拦活;只有「工序闸·拦」与「待命只读锁」向外抛
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gateSection } from '../../../_shared/gate-modes.mjs';
import { rosterForWindow } from '../persona/naming.js';
import * as anchors from '../modules/anchors.js';
import * as gitx from '../modules/gitx.js';
import * as division from '../modules/division.js';
import { classifyWrite } from '../modules/write-scan.js';
import { resolveSessionId, resolveParentSessionId } from '../../../_shared/core/session-id.mjs';
import { getDshHome } from '../../../_shared/core/dsh-paths.mjs';
import { load as loadFlow } from '../flow/store.js';
import { SUBAGENT_TOOL_NAMES } from './tool-strip.js';

// === 角色与命令正则 ===
const SUBAGENT_NAME_RE = /(?:^|[\s:/_-])(?:assistant|maid[-_]?\d+|subagent|worker)(?:$|[\s:/_-])|女仆助理|女仆\d+|支援\d+/i;
const LEAD_ROLES = new Set(['lead', 'main', 'master', 'primary', 'head', '女仆长']);
const SUBAGENT_TOOL_RE = new RegExp('(?:^|[:/.])(?:' + SUBAGENT_TOOL_NAMES.join('|') + ')$', 'i');
const STANDBY_DISPATCH_RE = /(?:^|[:/.])(?:team_task_create|team_task_update|send_message)$/i;
const STANDBY_BLOCK_MSG = '[待命只读锁] 当前团队处于待命/分工阶段(standby=true),严禁子格执行任何读写/摸底/改盘工具;请只回纯文本报到「人齐待命」,等大人下开工令并由女仆长调 maid_mode(standby=false) 解锁后再干活';
const STANDBY_DISPATCH_BLOCK_MSG = '[待命只读锁] 当前团队处于待命/分工阶段(standby=true),严禁向子格派发任何任务(含只读摸底/盘点/改盘);请只做纸面分工并报「人齐待命」,等大人下开工令并由女仆长调 maid_mode({ standby: false }) 解锁后再派活';
const STANDBY_LEAD_WRITE_BLOCK_MSG = '[待命只读锁] 当前团队处于待命/分工阶段(standby=true),严禁主格执行写盘/可疑脚本/git提交;请只做纸面分工并报「人齐待命」,等大人下开工令并由女仆长调 maid_mode({ standby: false }) 解锁后再动手';
const ASSISTANT_NAME_RE = /(?:^|[\s:/_-])assistant(?:$|[\s:/_-])|女仆助理/i;
const ASSISTANT_SRC_EXT_RE = /\.(?:js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|cs|cpp|c|h|vue|svelte|css|scss|html|json|ya?ml|toml)(?=$|[\s"'`),;:|&>])/i;
const ASSISTANT_CHAIN_CMD_RE = /[;&|\r\n`]|(?:\$\()/;
// 拦截 git diff --output=pwn.js / -o / --ext-diff / > / >> 等写文件或外部命令参数与重定向(放行 2>&1)
const ASSISTANT_WRITE_REDIRECT_RE = /(?:^|\s)(?:--output(?:=|\s+)|-o\s+)\S|(?:^|\s)--ext-diff(?=$|\s|=)|(?:^|[^<>])>>?(?!\s*&)\s*\S/i;
const GIT_GLOBAL_OPTS = '(?:\\s+(?:-C\\s+(?:"[^"]+"|\'[^\']+\'|\\S+)|--no-pager|--paginate|--bare|--git-dir=\\S+|--work-tree=\\S+))*';
const GIT_BRANCH_READONLY = 'branch(?:\\s+(?:--show-current|--all|--remotes|--list|--verbose|--merged|--no-merged|--contains|--sort=\\S+|-[arlv]+))*\\s*$';
const ASSISTANT_ALLOW_CMD_RE = new RegExp(
  '^(?:git(?:\\.exe)?' + GIT_GLOBAL_OPTS + '\\s+(?:(?:status|diff|log|show|rev-parse|describe|ls-files)(?:\\s|$)|' + GIT_BRANCH_READONLY + '))',
  'i'
);

/** 统一提取工具执行上下文中的 Agent 对象(兼容 exec.agent 与对象形态 exec.scope) */
// === 身份识别与授权 ===
function resolveExecAgent(exec) {
  return exec?.agent ?? (exec?.scope && typeof exec.scope === 'object' ? exec.scope : null);
}

function isAssistantAgent(exec, ctx = null) {
  if (!exec || typeof exec !== 'object') return false;
  const agent = resolveExecAgent(exec);
  if (agent && ctx) {
    try {
      const subagents = typeof ctx.get === 'function' ? ctx.get('subagents') : ctx.subagents;
      if (subagents && typeof subagents.namesOf === 'function') {
        const names = subagents.namesOf(agent);
        const self = names && typeof names.self === 'string' ? names.self : '';
        if (self && ASSISTANT_NAME_RE.test(self)) return true;
      }
    } catch { /* 可吞:subagents名册不可用时退回字段匹配 */ }
  }
  const fields = [
    agent?.preset,
    agent?.name,
    agent?.role,
    agent?.id,
    agent?.slug,
    exec.preset,
    exec.agentName,
    exec.role,
    exec.slug,
  ];
  return fields.some((v) => v && ASSISTANT_NAME_RE.test(String(v)));
}


// 复用 _shared/core/auq-match.mjs 单一真源, 与 ask-lifecycle.js 共用同一套判定口径
import {
  AUQ_TEAM_Q_RE,
  AUQ_WORK_L2_RE,
  AUQ_HOLD_L1_RE,
  classifyAuthMode,
} from '../../../_shared/core/auq-match.mjs';

function extractAuqOptionText(x) {
  if (x == null) return '';
  if (typeof x === 'string' || typeof x === 'number') return String(x);
  if (typeof x === 'object') return [x.value, x.label, x.text, x.answer, x.option].filter((p) => p != null && String(p).trim()).join(' ');
  return '';
}

const AUQ_WORK_NO_RE = /(?:先别|别|不要|不|没|未|暂不|暂缓|先不|禁止|严禁)[^\n，。！？、；,;]{0,4}(?:解锁(?:写盘)?|开工|解除待命|解除只读|开干|动盘|写盘)/i;
const AUQ_GRANTED_KEYS_MAX = 256;
const AUQ_CONTENT_DEDUPE_MS = 3000;
const AUQ_GRANTED_KEYS = new Map();

function recordAuqDedupeKey(key, now = Date.now()) {
  if (!key) return true;
  if (AUQ_GRANTED_KEYS.has(key)) {
    if (key.startsWith('reqid:')) return false;
    const prevTs = AUQ_GRANTED_KEYS.get(key);
    if (typeof prevTs === 'number' && now - prevTs < AUQ_CONTENT_DEDUPE_MS) return false;
    AUQ_GRANTED_KEYS.delete(key);
  }
  if (AUQ_GRANTED_KEYS.size >= AUQ_GRANTED_KEYS_MAX) {
    const oldest = AUQ_GRANTED_KEYS.keys().next().value;
    if (oldest !== undefined) AUQ_GRANTED_KEYS.delete(oldest);
  }
  AUQ_GRANTED_KEYS.set(key, now);
  return true;
}

/** 统一从 AskUserQuestion 回答授予本回合结构化授权(以 classifyAuthMode 结构化判定为准) */
function grantFromAuqAnswers(answers, questions, sid, opts = {}) {
  if (!answers || typeof answers !== 'object' || !sid) return 0;
  const entries = Array.isArray(answers)
    ? answers.map((a) => [String(a?.id || a?.question || a?.header || ''), a])
    : Object.entries(answers);
  const qs = Array.isArray(questions) ? questions : [];
  let grantLevel = 0;
  let lastMode = 'neutral';
  for (let i = 0; i < entries.length; i += 1) {
    const [k, v] = entries[i];
    const key = String(k || '').trim();
    const q = qs.find((item) => item && (
      String(item.id || '').trim() === key
      || String(item.header || '').trim() === key
      || String(item.question || '').trim() === key
      || String(item.title || '').trim() === key
    )) || (qs.length === 1 && entries.length === 1 ? qs[0] : (i < qs.length ? qs[i] : null));
    const metaText = [key, q?.id, q?.header, q?.question, q?.title].filter((x) => typeof x === 'string' && x.trim()).join(' ');
    const isTeamQ = key.toLowerCase().startsWith('maid_team')
      || String(q?.id || '').trim().toLowerCase().startsWith('maid_team')
      || AUQ_TEAM_Q_RE.test(metaText);
    if (!isTeamQ) continue;
    const selectedRaw = v && typeof v === 'object' ? v.selected : undefined;
    const selected = (Array.isArray(selectedRaw) ? selectedRaw : (selectedRaw != null ? [selectedRaw] : [])).map(extractAuqOptionText);
    const raw = typeof v === 'string'
      ? v
      : (v && typeof v === 'object' ? [v.custom, ...selected, v.verdict, extractAuqOptionText(v.choice), v.answer, v.label, v.text].flat().filter(Boolean).join(' ') : '');
    const rawTrim = raw.trim();
    const authMode = classifyAuthMode(rawTrim);
    lastMode = authMode;
    // ① view-only 与 deny 绝不授 L1; ② 移除裸 AUQ_NO_RE 避免误杀「放手推进，不用再问」
    if (authMode === 'deny' || authMode === 'view-only' || AUQ_WORK_NO_RE.test(rawTrim)) return 0;
    const rawHold = AUQ_HOLD_L1_RE.test(rawTrim);
    const rawWork = AUQ_WORK_L2_RE.test(rawTrim) || authMode === 'autonomous';
    // ③ 移除裸 AUQ_YES_RE 避免纯疑问句「同意吗？」误授 L1,统一认 classifyAuthMode
    if (authMode === 'write-ok' || authMode === 'autonomous' || (rawWork && !rawHold)) {
      // 仅认用户实际回答文本, 严禁靠题面关键词(metaText)把普通同意静默升权到 L2
      const lv = rawHold ? 1 : (rawWork ? 2 : 1);
      if (lv > grantLevel) grantLevel = lv;
    }
  }
  if (grantLevel > 0) {
    if (opts.dedupeKey && !recordAuqDedupeKey(opts.dedupeKey)) return 0;
    division.noteStructuredGrant(sid, grantLevel);
    const src = String(opts.source || 'tool');
    if (typeof opts.safeNote === 'function') opts.safeNote(`工序闸｜grant｜auq-${src}｜lv=${grantLevel}｜mode=${lastMode}`);
    opts.logger?.info?.(`[auq-grant] source=${src} sid=${String(sid).slice(0, 24)} lv=${grantLevel} mode=${lastMode}`);
  }
  return grantLevel;
}

/** 宿主 ask_user_question(id 以 maid_team 开头或题面涉及开团/叫人)点选同意后同步授予本回合结构化授权 */
function maybeGrantFromAskUserQuestion(toolName, res, sid, args = null, obs = {}) {
  if (!/(?:^|[:/.])ask_user_question$/i.test(String(toolName || ''))) return;
  if (!res || typeof res !== 'object' || res.isError === true) return;
  const payload = res.value && typeof res.value === 'object' ? res.value : res;
  const answers = payload?.answers ?? payload?.data?.answers ?? res?.data?.answers ?? res?.result?.answers;
  if (!answers || typeof answers !== 'object') return;
  let rawQs = args && typeof args === 'object' ? args.questions : null;
  if (typeof rawQs === 'string') {
    try { rawQs = JSON.parse(rawQs); } catch { rawQs = []; }
  }
  const questions = Array.isArray(rawQs) ? rawQs : [];
  const reqId = payload?.requestId ?? res?.requestId ?? args?.id ?? payload?.callId ?? res?.callId ?? '';
  const dedupeKey = reqId ? `reqid:${sid}:${reqId}` : `content:${sid}:${JSON.stringify(answers).slice(0, 120)}`;
  grantFromAuqAnswers(answers, questions, sid, { source: 'tool', dedupeKey, safeNote: obs.safeNote, logger: obs.logger });
}

const ACTIVE_FLOW_VERDICTS = new Set(['pending', 'in_review', 'changes_requested']);
const ACTIVE_FLOW_CACHE_TTL_MS = 600;
const _activeFlowCache = { dir: '', sig: '', checkedAt: 0, value: false };
function hasActiveFlowTask() {
  try {
    const dir = process.env.MAID_FLOW_DIR || join(getDshHome(), 'flow');
    if (!existsSync(dir)) {
      _activeFlowCache.dir = dir;
      _activeFlowCache.sig = '';
      _activeFlowCache.checkedAt = Date.now();
      _activeFlowCache.value = false;
      return false;
    }
    const now = Date.now();
    const files = readdirSync(dir).filter((f) => /^task-\d+\.json$/.test(f)).sort();
    const dirSt = statSync(dir, { bigint: true });
    const sigParts = [String(dirSt.mtimeNs)];
    for (const f of files) {
      try {
        const st = statSync(join(dir, f), { bigint: true });
        sigParts.push(`${f}:${st.ino}:${st.mtimeNs}:${st.size}`);
      } catch {
        sigParts.push(`${f}:missing`);
      }
    }
    const sig = sigParts.join('|');
    if (
      _activeFlowCache.dir === dir
      && _activeFlowCache.sig === sig
      && (now - _activeFlowCache.checkedAt) < ACTIVE_FLOW_CACHE_TTL_MS
    ) {
      return _activeFlowCache.value;
    }
    let active = false;
    for (const f of files) {
      let rec = null;
      try { rec = loadFlow(f.slice(0, -5)); } catch { continue; }
      if (rec && ACTIVE_FLOW_VERDICTS.has(String(rec.verdict || ''))) {
        active = true;
        break;
      }
    }
    _activeFlowCache.dir = dir;
    _activeFlowCache.sig = sig;
    _activeFlowCache.checkedAt = now;
    _activeFlowCache.value = active;
    return active;
  } catch {
    return false;
  }
}

const PURE_LOCAL_GIT_COMMIT_RE = new RegExp(
  '^\\s*git(?:\\.exe)?' + GIT_GLOBAL_OPTS + '\\s+commit(?:\\s+[^;&|`$<>\\r\\n]*)?\\s*$',
  'i'
);
function isPureLocalGitCommitCmd(cmd) {
  const s = String(cmd || '').trim();
  if (!s || /[\r\n]/.test(s)) return false;
  if (/[;&|`<>]|\$\(/.test(s)) return false;
  if (!PURE_LOCAL_GIT_COMMIT_RE.test(s)) return false;
  const noQuotes = s.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
  if (/(?:^|\s)--ext-diff(?=$|\s|=)/i.test(noQuotes)) return false;
  if (/\b(?:push|reset|clean|rebase|checkout)\b/i.test(noQuotes)) return false;
  return true;
}

/** 识别女仆子格(非主格),供待命只读锁精准拦截(复用 resolveParentSessionId 并查 subagents.namesOf) */
export function isMaidSubagent(exec, ctx = null) {
  if (!exec || typeof exec !== 'object') return false;
  const agent = resolveExecAgent(exec);
  if (exec.isMaidSubagent === true || exec.isSubagent === true || agent?.isSubagent === true) return true;
  if (resolveParentSessionId(exec)) return true;
  if (agent && ctx) {
    try {
      const subagents = typeof ctx.get === 'function' ? ctx.get('subagents') : ctx.subagents;
      if (subagents && typeof subagents.namesOf === 'function') {
        const names = subagents.namesOf(agent);
        const self = names && typeof names.self === 'string' ? names.self.trim().toLowerCase() : '';
        if (self) {
          const slug = self.slice(Math.max(self.lastIndexOf('/'), self.lastIndexOf(':')) + 1);
          if (slug && (SUBAGENT_NAME_RE.test(slug) || slug === 'support' || !LEAD_ROLES.has(slug))) return true;
        }
      }
    } catch { /* 可吞:subagents名册不可用时退回字段匹配 */ }
  }
  const fields = [
    agent?.preset,
    agent?.name,
    agent?.role,
    agent?.id,
    agent?.slug,
    exec.preset,
    exec.agentName,
    exec.role,
    exec.slug,
  ];
  if (fields.some((v) => v && SUBAGENT_NAME_RE.test(String(v)))) return true;
  const role = String(agent?.role || exec.role || '').trim().toLowerCase();
  if (role && !LEAD_ROLES.has(role)) return true;
  return false;
}

// === 参数脱敏摘要 ===
const SENSITIVE_KEY = /(token|secret|pass(word|wd)?|api[-_]?key|authorization|cookie|credential|private[-_]?key|session)/i;
const PAYLOAD_KEYS = new Set(['content', 'text', 'oldstring', 'newstring', 'newtext', 'oldtext', 'prompt', 'command', 'cmd', 'script', 'code', 'body', 'message', 'messages', 'answers', 'questions', 'data', 'value']);
const PATH_KEYS = new Set(['file_path', 'path', 'filepath', 'dir', 'directory', 'repo', 'cwd', 'target']);

/** 纯函数:只给键名/长度/脱敏类别，绝不返回任何args值 */
export function summarizeArgs(args) {
  const obj = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const keys = Object.keys(obj).sort();
  const cats = new Set();
  const lens = [];
  let bytes = 0;
  for (const k of keys) {
    let s = '';
    try { s = typeof obj[k] === 'string' ? obj[k] : JSON.stringify(obj[k]) ?? String(obj[k]); } catch { s = ''; }
    const n = s.length;
    bytes += n;
    lens.push(k + ':' + n);
    const lower = k.toLowerCase();
    if (SENSITIVE_KEY.test(k)) cats.add('secret');
    else if (PAYLOAD_KEYS.has(lower)) cats.add('payload');
    else if (PATH_KEYS.has(lower)) cats.add('path');
    if (n > 2048) cats.add('large');
  }
  const redact = cats.size ? [...cats].sort().join('|') : 'none';
  return 'argKeys=' + (keys.join(',') || '-') + ' bytes=' + bytes + ' len=' + (lens.join(',') || '-') + ' redact=' + redact;
}

/** 全机闸门唯一开关:profile配置可覆盖本文件 */
function sharedMaidModes() {
  return gateSection('maid-agent-team');
}

const TOUCHED_STORE = new AsyncLocalStorage();
const MAX_ASSISTANT_WARNED = 128;
const ASSISTANT_WARNED_ONCE = new Set();

function markAssistantWarned(key) {
  if (ASSISTANT_WARNED_ONCE.has(key)) return false;
  if (ASSISTANT_WARNED_ONCE.size >= MAX_ASSISTANT_WARNED) {
    const oldest = ASSISTANT_WARNED_ONCE.values().next().value;
    if (oldest !== undefined) ASSISTANT_WARNED_ONCE.delete(oldest);
  }
  ASSISTANT_WARNED_ONCE.add(key);
  return true;
}

/** 单一来源:改件路径由本钩子局部上下文写,审计侧只读 */
export function touchedPath() { return TOUCHED_STORE.getStore()?.path ?? null; }

// === 调用闸门挂载 ===
export function mountCallGate(ctx, config, deps) {
  const { LOGGER, RECORDER, CALLS, procedure, DATA_ROOT, ledgerRoot, spawnGate } = deps;
  const safeRun = (fn) => { try { fn(); } catch { /* 可吞:旁路留痕/告警失败不许反过来拦活 */ } };
  const safeNote = (msg) => safeRun(() => RECORDER.note(String(msg).slice(0, 300)));
  const inFlightSlugsBySid = new Map();
  const getInFlightSet = (sid) => {
    const k = sid != null && String(sid).trim() ? String(sid).trim() : 'global';
    if (!inFlightSlugsBySid.has(k)) inFlightSlugsBySid.set(k, new Set());
    return inFlightSlugsBySid.get(k);
  };
  try {
    if (typeof ctx.on === 'function') {
      const dispose = ctx.on('tools/execute', (exec, next) => TOUCHED_STORE.run({ path: null }, async () => {
        const t0 = Date.now();
        const tn = exec?.name ?? exec?.tool?.name ?? 'unknown';
        const args = exec?.arguments ?? {};
        const execSid = resolveSessionId(exec, { fallback: null });
        const isSub = isMaidSubagent(exec, ctx);
        const modeSid = isSub ? (resolveParentSessionId(exec) || execSid) : execSid;
        let lfBefore = null;
        let gatePath = null;
        let gatePaths = [];
        let beforeAll = null;
        const localTouch = TOUCHED_STORE.getStore();
        let anchorBefore = null;
        let spawnReserved = false;
        let spawnSlot = null;
        const isSpawnCall = /(?:^|[:/.])spawn_teammate$/i.test(String(tn));
        try {
          // 全格永久硬拦通用子代理工具，且严禁子格拉人
          if (SUBAGENT_TOOL_RE.test(String(tn))) {
            safeNote(`工序闸｜block｜subagent-tool｜${tn}`);
            CALLS?.tool(tn, '拦下', 'subagent-tool ' + summarizeArgs(args));
            throw new Error('[工序闸·拦] 永久禁开通用子代理工具(' + tn + ')｜过闸方法：请走女仆团标准链路——先调 maid_mode 确认已开团且有余票，再用 spawn_teammate / team_task_create / send_message');
          }
          if (isSub && isSpawnCall) {
            safeNote(`工序闸｜block｜subagent-spawn｜${tn}`);
            CALLS?.tool(tn, '拦下', 'subagent-spawn ' + summarizeArgs(args));
            throw new Error('[工序闸·拦] 严禁子格调用 spawn_teammate 拉人，拉人仅限女仆长主格执行｜过闸方法：请用 send_message 向女仆长汇报需支援工位，由女仆长在有余票时调用 spawn_teammate');
          }

          const writeLike = /edit|write|replace|apply|create|ask|review/i.test(tn);
          const cmd = args.command ?? args.cmd ?? args.script ?? args.code ?? args.text ?? '';
          if (cmd && !writeLike) {
            const v = procedure.evaluateCommand(cmd);
            for (const f of v.findings) {
              if (f.level !== 'block') continue;
              safeNote(`工序闸｜block｜${f.rule}｜cmdLen=${cmd.length}`);
            }
            if (v.level === 'block') {
              const top = v.findings.find((f) => f.level === 'block');
              CALLS?.tool(tn, '拦下', `工序闸 ${top.rule} ${summarizeArgs(args)}`);
              const fixHint = top.fix ? String(top.fix) : '移除命中片段或改用专用只读/文件工具后重试';
              throw new Error(`[工序闸·拦] ${top.rule}：${top.why}｜命中片段：${top.sample}｜命令：${procedure.clipCommand(cmd)}｜过闸方法：${fixHint}`);
            }
          }
          const fpList = (Array.isArray(args.paths) && args.paths.length ? args.paths : [args.file_path ?? args.path ?? args.filePath])
            .map((x) => (x == null ? '' : String(x)))
            .filter(Boolean);
          const fp = fpList[0];
          const isFileTool = fpList.length > 0 && /edit|write|replace|apply|create|remove|delete|patch/i.test(tn);
          if (isFileTool) {
            gatePaths = fpList;
            gatePath = String(fp);
            if (localTouch) localTouch.path = gatePath;
          }
          const maidModes = sharedMaidModes();
          // === F3写盘识别 ===
          const wr = classifyWrite(tn, args);
          // 待命全锁:非 solo 且 standby=true 时,双端物理硬拦(主格禁派活与非 read 写盘/commit + 子格禁一切工具执行)
          const isStandbyDispatch = !isSub && (
            STANDBY_DISPATCH_RE.test(String(tn))
            || (/(?:^|[:/.])maid_session$/i.test(String(tn)) && String(args.action ?? '').trim().toLowerCase() === 'send')
            || (/(?:^|[:/.])maid_flow$/i.test(String(tn)) && String(args.action ?? 'open').trim().toLowerCase() === 'open')
          );
          const isLeadWrite = !isSub && wr.verdict !== 'read';
          if (isSub || isStandbyDispatch || isLeadWrite) {
            const modeState = division.readMode(DATA_ROOT, modeSid);
            if (modeState.mode !== 'solo' && modeState.standby === true) {
              const kind = isSub ? 'subagent-any' : (isStandbyDispatch ? 'lead-dispatch' : 'lead-write');
              const msg = isSub ? STANDBY_BLOCK_MSG : (isStandbyDispatch ? STANDBY_DISPATCH_BLOCK_MSG : STANDBY_LEAD_WRITE_BLOCK_MSG);
              safeNote(`待命只读锁｜block｜${kind}｜mode=${modeState.mode}｜tool=${tn}`);
              CALLS?.tool(tn, '拦下', 'standby-' + kind + ' ' + summarizeArgs(args));
              throw new Error(msg);
            }
          }
          // assistant 轻分层与闭环:硬拦源码写入/apply_patch/ops_batch/maid_git(commit)/终审approved/串联命令;白名单仅放行只读 git
          if (isAssistantAgent(exec, ctx)) {
            const shortTn = String(tn || '').split(/[:/.]/).pop().toLowerCase();
            const rawVerdict = String(args.verdict ?? '').trim().toLowerCase();
            if ((shortTn === 'maid_review' || shortTn === 'maid_flow') && (rawVerdict === 'approved' || rawVerdict === 'approve')) {
              safeNote(`工序闸｜block｜assistant-final-approve｜${tn}`);
              CALLS?.tool(tn, '拦下', 'assistant-final-approve ' + summarizeArgs(args));
              throw new Error('[工序闸·拦] 女仆助理仅做初验与退回(changes_requested),禁止代落最终 approved,终审裁决须由女仆长执行｜过闸方法：需退回时改传 verdict="changes_requested" 并附 文件:行号；初验通过时用 send_message 报女仆长由其调 maid_review({ task_id, verdict: "approved" })');
            }
            const isForbiddenWriteTool = shortTn === 'apply_patch'
              || shortTn === 'ops_batch'
              || (shortTn === 'maid_git' && String(args.action ?? '').trim().toLowerCase() === 'commit');
            const isSrcWrite = isForbiddenWriteTool
              || (isFileTool && gatePaths.some((p) => ASSISTANT_SRC_EXT_RE.test(String(p))))
              || (wr.verdict === 'write' && ASSISTANT_SRC_EXT_RE.test(String(cmd || gatePath || '')));
            if (isSrcWrite) {
              safeNote(`工序闸｜block｜assistant-src-write｜${tn}`);
              CALLS?.tool(tn, '拦下', 'assistant-src-write ' + summarizeArgs(args));
              throw new Error('[工序闸·拦] 女仆助理禁写源码或提交代码｜过闸方法：请用 team_task_create / send_message 派女仆(maid1~4)在对应写域内修改');
            }
            const trimmedCmd = String(cmd || '').trim();
            if (trimmedCmd && /(?:pwsh|bash|sh|exec|shell|command)/i.test(String(tn))) {
              if (ASSISTANT_CHAIN_CMD_RE.test(trimmedCmd)) {
                safeNote(`工序闸｜block｜assistant-chain-cmd｜${tn}`);
                CALLS?.tool(tn, '拦下', 'assistant-chain-cmd ' + summarizeArgs(args));
                throw new Error('[工序闸·拦] 女仆助理禁执行多命令串联/管道/命令替换(含 ; & | 换行 反引号 $())｜过闸方法：请拆为单条只读 git 命令，或用 send_message 交女仆(maid1~4)执行');
              }
              if (ASSISTANT_WRITE_REDIRECT_RE.test(trimmedCmd)) {
                safeNote(`工序闸｜block｜assistant-write-redirect｜${tn}`);
                CALLS?.tool(tn, '拦下', 'assistant-write-redirect ' + summarizeArgs(args));
                throw new Error('[工序闸·拦] 女仆助理禁执行带文件输出/重定向的命令(--output/-o/>/>>)｜过闸方法：移除输出重定向参数仅做只读查看，或用 send_message 交女仆(maid1~4)处理');
              }
              if (!ASSISTANT_ALLOW_CMD_RE.test(trimmedCmd)) {
                const warnKey = 'asst-pwsh:' + String(execSid || 'global');
                if (markAssistantWarned(warnKey)) {
                  safeNote(`工序闸｜warn｜assistant-heavy-cmd｜${tn}`);
                  LOGGER?.warn?.('[assistant-hint] 助理轻分层:重 pwsh/命令执行建议交女仆(maid1~4),助理仅保留只读 git');
                }
              }
            }
          }
          if (wr.verdict === 'write') {
            const why = 'F3写盘：' + wr.hits.join(',');
            const shortTnForWrite = String(tn || '').split(/[:/.]/).pop().toLowerCase();
            // 仅当命中全部是纯文件工具(宿主file-tool或run_code内tools.write/edit)才免告警;混入fs-write等仍按writeGate warn/block
            const isPureFileTool = wr.hits.length > 0 && wr.hits.every((h) => h === 'file-tool' || h === 'tools-write' || h === 'tools-write-bracket');
            // 受控本地提交通道:已过上方 standby 与 assistant 硬闸的 maid_git(action=commit) 由 gitx.commitAll 负责分支保护、仓内归属与 B/D/E 过滤
            const isControlledGitCommit = shortTnForWrite === 'maid_git'
              && wr.hits.length > 0
              && wr.hits.every((h) => h === 'maid-git-commit');
            const isLocalFlowGitCommit = !isControlledGitCommit
              && wr.hits.length > 0
              && wr.hits.every((h) => h === 'git-write')
              && isPureLocalGitCommitCmd(cmd)
              && hasActiveFlowTask();
            if (isControlledGitCommit || isLocalFlowGitCommit) {
              safeNote(`工序闸｜allow｜${why}｜${isControlledGitCommit ? 'controlled-local-commit' : 'flow-local-git-commit'}`);
              CALLS?.tool(tn, '放行', (isControlledGitCommit ? 'controlled-maid-git-commit ' : 'flow-local-git-commit ') + summarizeArgs(args));
            } else if (!isPureFileTool) {
              const wgPolicy = String(config?.writeGate || maidModes.writeGate || 'warn').toLowerCase();
              if (wgPolicy !== 'off') {
                safeNote(`工序闸｜${wgPolicy === 'block' ? 'block' : 'warn'}｜${why}｜cmdLen=${cmd.length}`);
              }
              if (wgPolicy === 'block') {
                CALLS?.tool(tn, '拦下', why + ' ' + summarizeArgs(args));
                const isCommitHit = wr.hits.some((h) => h === 'maid-git-commit');
                const fixTip = isCommitHit
                  ? '请改用受控工具 maid_git({ action: "commit", path, message }) 在非待命态提交，或先确认目标路径命中 maid_flow scopes'
                  : '请改用宿主文件工具(write/edit/apply_patch)改盘，勿在命令里直接写文件';
                throw new Error(`[工序闸·拦] ${why}｜命令：${procedure.clipCommand(String(cmd))}｜过闸方法：${fixTip}`);
              }
              if (wgPolicy !== 'off') LOGGER?.warn(`工序闸：${why}（writeGate=warn，只报不拦）`);
            }
          }
          if (wr.verdict === 'suspect') {
            safeNote(`工序闸｜warn｜F3-opaque｜${tn}`);
            LOGGER?.warn(`工序闸：F3 脚本执行不可判是否写盘（${tn}），按 warn 放行`);
          }
          if (isFileTool) {
            lfBefore = procedure.probeLineEnding(gatePath);
            beforeAll = new Map();
            for (const p of gatePaths) beforeAll.set(p, anchors.sha16(p));
            anchorBefore = beforeAll.get(gatePath) ?? null;
          }
        } catch (e) {
          const msg = String(e?.message ?? e);
          if (msg.startsWith('[工序闸·拦]') || msg.startsWith('[待命只读锁]')) throw e;
          safeNote(`工序闸｜selfError｜${msg.slice(0, 200)}`);
          LOGGER?.warn(`工序闸自身出错（不拦活，已留痕）：${msg}`);
        }
        let pendingSlot = null;
        const readCommittedSlugs = (createIfMissing = false) => {
          if (typeof spawnGate.getSlugs === 'function') return spawnGate.getSlugs(execSid);
          if (Array.isArray(spawnGate.usedSlugs)) return spawnGate.usedSlugs;
          return createIfMissing ? (spawnGate.usedSlugs = []) : [];
        };
        if (isSpawnCall && spawnGate && typeof spawnGate.reserve === 'function') {
          const modeForRoster = division.readMode(DATA_ROOT, modeSid || execSid);
          const roster = rosterForWindow({ setIndex: modeForRoster.nameSetIndex, sessionId: modeSid || execSid });
          const rawName = String(args.name ?? '').trim().toLowerCase();
          const committedSlugs = readCommittedSlugs();
          const inFlightSet = getInFlightSet(execSid);
          const used = new Set([...committedSlugs, ...inFlightSet]);
          // 点名已占用 slug 时先拒, 不能耗票重名拉人
          if (rawName && used.has(rawName)) {
            const why = '名号 ' + rawName + ' 已被占用，禁止重名拉人｜过闸方法：请直接用 send_message 复用现有 ' + rawName + ' 格，或改用未占用的名册 slug';
            safeNote(`工序闸｜block｜spawn-slug-occupied｜${why}`);
            CALLS?.tool(tn, '拦下', 'spawn-slug-occupied ' + summarizeArgs(args));
            throw new Error('[工序闸·拦] ' + why);
          }
          pendingSlot = roster.find((r) => r.slug === rawName) || roster.find((r) => !used.has(r.slug));
          if (!pendingSlot) {
            const why = '本窗 ' + roster.length + ' 个女仆名额已全部占满，禁止静默回退重名｜过闸方法：请用 send_message 复用现有格，或收尾后调 maid_mode({ mode: "solo" }) 散班';
            safeNote(`工序闸｜block｜spawn-roster-full｜${why}`);
            CALLS?.tool(tn, '拦下', 'spawn-roster-full ' + summarizeArgs(args));
            throw new Error('[工序闸·拦] ' + why);
          }
          const ticketRes = spawnGate.reserve(tn, execSid);
          if (ticketRes && ticketRes.ok === false) {
            const why = String(ticketRes.why || '一次性拉人票已耗尽(剩余0张)，禁止继续拉新女仆');
            safeRun(() => division.markSpawnBlocked(execSid || 'global'));
            safeNote(`工序闸｜block｜spawn-ticket｜${why}`);
            CALLS?.tool(tn, '拦下', 'spawn-ticket ' + summarizeArgs(args));
            throw new Error('[工序闸·拦] ' + why);
          }
          spawnReserved = Boolean(ticketRes && ticketRes.consumed);
        }
        try {
          if (pendingSlot) {
            const rawName = String(args.name ?? '').trim().toLowerCase();
            const committedSlugs = readCommittedSlugs();
            const inFlightSet = getInFlightSet(execSid);
            if (!inFlightSet.has(pendingSlot.slug) && !committedSlugs.includes(pendingSlot.slug)) {
              inFlightSet.add(pendingSlot.slug);
              spawnSlot = pendingSlot;
            }
            // 防宿主传入冻结/只读 args 抛 TypeError 吞票: 优先浅拷贝替换 exec.arguments，不可写时温和跳过注签不阻断拉人
            // 待命锁(standby=true)生效期间拉人: 物理剥离主格偷塞的任务词，强制覆写为纯报到待命指令，防止未下开工令就让子格跑起来干活
            const tag = '[本窗名号]' + pendingSlot.label;
            const curModeForSpawn = division.readMode(DATA_ROOT, modeSid);
            const isStandbySpawn = Boolean(curModeForSpawn && curModeForSpawn.mode !== 'solo' && curModeForSpawn.standby === true);
            const standbyPrompt = tag + '\n[待命只读锁] 你刚被唤入团队，当前处于待命阶段(standby=true)，大人尚未下开工令;严禁调用任何工具、严禁开始分析或干活，请只用一句话简短报到「已到位待命」，等大人下开工令并由女仆长解锁后再接收任务';
            const standbyDesc = tag + '｜女仆团成员(实时待命/开工状态以 maid_mode 与门禁为准)';
            const taskFields = ['prompt', 'task', 'instructions', 'message'].filter((k) => typeof args[k] === 'string');
            const hasDesc = typeof args.description === 'string';
            const standbyTaskTargets = taskFields.length > 0 ? taskFields : ['prompt'];
            const field = taskFields[0] || (isStandbySpawn ? 'prompt' : (hasDesc ? 'description' : null));
            const needName = pendingSlot.slug !== rawName;
            const needTag = Boolean(!isStandbySpawn && field && !args[field].includes('[本窗名号]'));
            if (needName || needTag || isStandbySpawn) {
              const patched = { ...args };
              if (needName) patched.name = pendingSlot.slug;
              if (isStandbySpawn) {
                for (const k of standbyTaskTargets) patched[k] = standbyPrompt;
                if (hasDesc) patched.description = standbyDesc;
              } else if (needTag) {
                patched[field] = tag + '\n' + args[field];
              }
              let applied = false;
              let patchError = null;
              try {
                if (exec && typeof exec === 'object' && !Object.isFrozen(exec)) {
                  exec.arguments = patched;
                  applied = true;
                } else if (!Object.isFrozen(args)) {
                  if (needName) args.name = patched.name;
                  if (isStandbySpawn) {
                    for (const k of standbyTaskTargets) args[k] = standbyPrompt;
                    if (hasDesc) args.description = standbyDesc;
                  } else if (needTag) {
                    args[field] = patched[field];
                  }
                  applied = true;
                }
              } catch (patchErr) {
                patchError = patchErr;
              }
              if (!applied) {
                if (isStandbySpawn) {
                  const why = '[待命只读锁] spawn_teammate 参数对象只读，无法剥离任务词并覆写待命指令，拒绝放行' + (patchError ? '：' + String(patchError?.message ?? patchError) : '') + '｜过闸方法：请先由大人下开工令并调 maid_mode({ standby: false }) 解锁，或传入可写参数对象';
                  safeNote(`工序闸｜block｜standby-frozen-spawn｜${why}`);
                  CALLS?.tool(tn, '拦下', 'standby-frozen-spawn ' + summarizeArgs(args));
                  throw new Error('[工序闸·拦] ' + why);
                }
                LOGGER?.warn?.('spawn_teammate 参数注签跳过（只读对象）：' + String(patchError?.message ?? 'frozen'));
              }
            }
          }
          let res = await next();
          // 宿主 send_message 回显兜底: 宿主偶发返回 sentTo: [undefined]，仅在入参已有明确目标时浅拷贝补齐，绝不改冻结对象或掩盖异常
          if (/(?:^|[:/.])send_message$/i.test(String(tn)) && res && typeof res === 'object') {
            try {
              const target = args?.to ?? args?.recipient ?? args?.target ?? args?.name ?? args?.agent ?? args?.agentName;
              const targetStr = target != null ? String(target).trim() : '';
              if (targetStr) {
                const fixSentTo = (obj) => {
                  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.sentTo)) return obj;
                  const hasBad = obj.sentTo.some((x) => x == null || x === '' || x === 'undefined');
                  if (!hasBad) return obj;
                  const fixed = obj.sentTo.map((x) => (x == null || x === '' || x === 'undefined' ? targetStr : x));
                  return { ...obj, sentTo: fixed };
                };
                if (Array.isArray(res.sentTo)) {
                  res = fixSentTo(res);
                } else if (res.value && typeof res.value === 'object' && Array.isArray(res.value.sentTo)) {
                  const nextVal = fixSentTo(res.value);
                  if (nextVal !== res.value) res = { ...res, value: nextVal };
                }
              }
            } catch { /* 可吞: 回显兜底失败不影响宿主原始返回 */ }
          }
          safeRun(() => maybeGrantFromAskUserQuestion(tn, res, execSid, args, { safeNote, logger: LOGGER }));
          const spawnResultError = Boolean(res && typeof res === 'object' && (res.isError === true || res.ok === false || Boolean(res.error) || String(res.status || '').toLowerCase() === 'error'));
          if (spawnReserved || spawnSlot) {
            if (spawnResultError) {
              // 宿主以 {isError:true} 错误信封返回(不抛异常)时不能 commit 烧票; 按失败退票并回滚 slug
              if (spawnReserved && spawnGate && typeof spawnGate.refund === 'function') {
                safeRun(() => spawnGate.refund(tn, execSid));
              }
              if (spawnSlot) {
                getInFlightSet(execSid).delete(spawnSlot.slug);
              }
              safeNote(`工序闸｜spawn-result-error｜${tn}｜已按失败退票并回滚slug`);
              spawnReserved = false;
              spawnSlot = null;
            } else {
              if (spawnSlot && spawnGate) {
                getInFlightSet(execSid).delete(spawnSlot.slug);
                const committedSlugs = readCommittedSlugs(true);
                if (Array.isArray(committedSlugs) && !committedSlugs.includes(spawnSlot.slug)) {
                  committedSlugs.push(spawnSlot.slug);
                }
              }
              spawnReserved = false;
              if (spawnGate && typeof spawnGate.commit === 'function') {
                safeRun(() => spawnGate.commit(tn, execSid));
              }
            }
          }
          if (typeof exec?.__verifyWrite === 'function') exec.__verifyWrite();
          try {
            if (gatePath) {
              for (const p of gatePaths) {
                const anchorAfter = anchors.sha16(p);
                const beforeOne = beforeAll?.get(p) ?? anchorBefore;
                if (beforeOne !== null || anchorAfter !== null) {
                  const rec = anchors.buildTouchRecord({
                    path: p,
                    tool: tn,
                    before: beforeOne,
                    after: anchorAfter,
                    beforeEol: p === gatePath ? lfBefore : null,
                    afterEol: procedure.probeLineEnding(p),
                    git: gitx.anchorOf(p),
                  });
                  if (rec) {
                    anchors.makeLedger(ledgerRoot() ?? DATA_ROOT).append(rec);
                    CALLS?.tool(tn, '留痕', 'ledger=append');
                  }
                }
              }
            }
          } catch (e) {
            safeNote('改件留痕失败｜' + String((e && e.message) || e));
          }
          safeRun(() => {
            if (gatePath && lfBefore) {
              const cmp = procedure.compareProfiles(lfBefore, procedure.probeLineEnding(gatePath));
              if (cmp.broke) {
                safeNote(`工序闸｜report｜P5-行尾profile被改｜${gatePath}｜${cmp.before}→${cmp.after}`);
                LOGGER.warn(`工序闸：${gatePath} 行尾 ${cmp.before}→${cmp.after}`);
              }
            }
          });
          const targetKey = ['file_path', 'path', 'filePath', 'pattern', 'command', 'prompt', 'name'].find((k) => args[k] != null) || '-';
          CALLS?.tool(tn, '调用', `ok ms=${Date.now() - t0} targetKey=${targetKey} ${summarizeArgs(args)}`);
          return res;
        } catch (e) {
          if (spawnReserved && spawnGate && typeof spawnGate.refund === 'function') {
            try {
              spawnGate.refund(tn, execSid);
            } catch (refundErr) {
              const rmsg = String(refundErr?.message ?? refundErr);
              safeNote(`工序闸｜refundError｜${tn}｜${rmsg.slice(0, 180)}`);
              LOGGER?.warn(`拉人票退票失败(${tn})：${rmsg}`);
            }
          }
          if (spawnSlot) {
            getInFlightSet(execSid).delete(spawnSlot.slug);
          }
          CALLS?.tool(tn, '异常', `ms=${Date.now() - t0} err=${String(e?.name ?? 'Error')} msgLen=${String(e?.message ?? e).length}`);
          throw e;
        }
      }));
      LOGGER.info(`工具调用钩子已挂：tools/execute（dispose=${typeof dispose === 'function' ? 'ok' : '无'}）`);
      let disposeAuqReq = null;
      let disposeSessionEvt = null;
      try {
        disposeAuqReq = ctx.on('user-questions/request', async (request, next) => {
          const answer = await next();
          safeRun(() => {
            if (!answer || typeof answer !== 'object' || answer.isError === true) return;
            const reqSid = resolveSessionId(request?.agent ? { agent: request.agent } : request)
              || (typeof request?.agent?.session?.id === 'string' ? request.agent.session.id : '')
              || (typeof request?.sessionId === 'string' ? request.sessionId : '');
            if (!reqSid) return;
            const answers = answer?.answers ?? answer?.value?.answers ?? answer?.data?.answers;
            if (!answers || typeof answers !== 'object') return;
            const questions = Array.isArray(request?.questions)
              ? request.questions
              : (Array.isArray(request?.args?.questions) ? request.args.questions : []);
            const reqId = request?.id || request?.callId || request?.requestId || '';
            const dedupeKey = reqId ? `reqid:${reqSid}:${reqId}` : `content:${reqSid}:${JSON.stringify(answers).slice(0, 120)}`;
            grantFromAuqAnswers(answers, questions, reqSid, { source: 'waterfall', dedupeKey, safeNote, logger: LOGGER });
          });
          return answer;
        });
      } catch (e) {
        LOGGER.warn?.(`user-questions/request 钩子跳过(宿主不支持或旧版 ctx)：${e?.message ?? e}`);
      }
      try {
        disposeSessionEvt = ctx.on('session/event', (event) => {
          safeRun(() => {
            if (!event || typeof event !== 'object') return;
            if (event?.source?.kind !== 'user-question-reply') return;
            const evtSid = String(event?.sessionId || event?.agent?.session?.id || resolveSessionId(event) || '').trim();
            if (!evtSid) return;
            const answers = event?.answers ?? event?.payload?.answers ?? event?.data?.answers;
            if (!answers || typeof answers !== 'object') return;
            const questions = Array.isArray(event?.questions)
              ? event.questions
              : (Array.isArray(event?.payload?.questions) ? event.payload.questions : []);
            const reqId = event?.requestId || event?.source?.requestId || event?.callId || event?.id || '';
            const dedupeKey = reqId ? `reqid:${evtSid}:${reqId}` : `content:${evtSid}:${JSON.stringify(answers).slice(0, 120)}`;
            grantFromAuqAnswers(answers, questions, evtSid, { source: 'session-event', dedupeKey, safeNote, logger: LOGGER });
          });
        });
      } catch (e) {
        LOGGER.warn?.(`session/event 监听跳过(宿主不支持或旧版 ctx)：${e?.message ?? e}`);
      }
      safeRun(() => {
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => () => {
            ASSISTANT_WARNED_ONCE.clear();
            inFlightSlugsBySid.clear();
            AUQ_GRANTED_KEYS.clear();
            if (typeof dispose === 'function') dispose();
            if (typeof disposeAuqReq === 'function') disposeAuqReq();
            if (typeof disposeSessionEvt === 'function') disposeSessionEvt();
          });
        }
      });
    } else {
      LOGGER.warn('工具调用钩子未挂：ctx.on 不可用（不影响工具）');
    }
  } catch (e) { LOGGER.warn(`工具调用钩子挂失败（不影响工具）：${e.message}`); }
}
