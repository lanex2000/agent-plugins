/**
 * 做什么:tools/execute钩子本体(工序闸P1/P2/P5、F3写盘识别、改件留痕、拉人票扣减与调用日志)
 * 入口:touchedPath、summarizeArgs、isMaidSubagent、mountCallGate
 * 判据:node --check；桩ctx里tools/execute钩子仍在且事件名单不变；改一次文件后台账多一行
 * 变更:2026-11-03 桌面优先重构:删「叫格死闸」与「收口门禁」两段(回件线专用，桌面无消费方)
 * 2026-11-27(C组):调用日志只记argKeys/长度/脱敏类别，不再落args正文、目标正文或错误原文
 * 2026-11-28(Gemini 4 Neon): 用AsyncLocalStorage局部上下文替代全局TOUCHED_PATH消除并发竞态(判据:node --check)
 * 2026-12-02(Gemini 4 Neon): 接入spawn_teammate一次性拉人票运行期硬扣减;抽safeRun/safeNote/safeCallLog消除旁路重复try
 * 2026-12-08(Gemini 4 Neon): 接入待命只读锁(standby=true硬拦子格写盘/改码/git写操作/run_code写盘);writeGate缺省兜底改为warn
 * 2026-12-09(Gemini 4 Neon): spawn_teammate 被拦时调用 division.markSpawnBlocked(sid) 锁定同回合 maid_mode 自助授权
 * 2026-12-12 统一改用 resolveSessionId；主格角色白名单补 'head'；将 suspect 纳入子格待命硬拦
 * 2026-12-12(小Neon DSH-C): team_task_update 进待命派发锁；standby 同步拦主格非 read 写盘；全格硬拦 SUBAGENT_TOOL_NAMES 及子格 spawn；slug 满员硬拒且回滚落盘
 * 变更:2026-12-14: 修P0-4否定词(不开团/否/稍后/延后/defer);修P1-8已占用slug先拒不耗票、宿主isError/ok:false错误信封按失败退票回滚slug;终审返工:writeGate纯文件工具判定改逐hit核对,混写fs-write不再绕过
 * 变更:2026-12-17(Gemini 4 Neon): v10 P0-1/P1 isMaidSubagent与isAssistantAgent兼容exec.scope(对象形态)并补查agent.id/slug/subagents.namesOf;助理复用完整ASSISTANT_SRC_EXT_RE、硬拦apply_patch/ops_batch/maid_git(commit)/终审approved/串联命令,收窄git branch为只读并支持git -C/--no-pager;ASSISTANT_WARNED_ONCE改有界Set并随dispose清理
 * ⚠ 踩过:钩子里的日志/审计失败可以吞，但不许反过来拦活；只有「工序闸·拦」与「待命只读锁」向外抛
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { gateSection } from '../../../_shared/gate-modes.mjs';
import { rosterForWindow } from '../persona/naming.js';
import * as anchors from '../modules/anchors.js';
import * as gitx from '../modules/gitx.js';
import * as division from '../modules/division.js';
import { classifyWrite } from '../modules/write-scan.js';
import { resolveSessionId, resolveParentSessionId } from '../../../_shared/core/session-id.mjs';
import { SUBAGENT_TOOL_NAMES } from './tool-strip.js';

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
const GIT_GLOBAL_OPTS = '(?:\\s+(?:-[Cc]\\s+(?:"[^"]+"|\'[^\']+\'|\\S+)|--no-pager|--paginate|--bare|--git-dir=\\S+|--work-tree=\\S+))*';
const GIT_BRANCH_READONLY = 'branch(?:\\s+(?:--show-current|--all|--remotes|--list|--verbose|--merged|--no-merged|--contains|--sort=\\S+|-[arlv]+))*\\s*$';
const ASSISTANT_ALLOW_CMD_RE = new RegExp(
  '^(?:git(?:\\.exe)?' + GIT_GLOBAL_OPTS + '\\s+(?:(?:status|diff|log|show|rev-parse|describe|ls-files)(?:\\s|$)|' + GIT_BRANCH_READONLY + ')|node(?:\\.exe)?\\s+--check\\b|python3?(?:\\.exe)?\\s+-m\\s+py_compile\\b)',
  'i'
);

/** 统一提取工具执行上下文中的 Agent 对象(兼容 exec.agent 与对象形态 exec.scope) */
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


const AUQ_NO_RE = /(?:不同意|不要|不批准|不确认|不通过|没同意|未同意|不开团|别开团|不想开团|暂不开团|拒绝|取消|否决|延后|稍后|暂缓|先缓|再等等|\b(?:no|deny|reject|cancel|nope|defer|later)\b|^\s*否(?:\s|[，,。.;；]|$)|[，,。.;；]\s*否(?:\s|[，,。.;；]|$))/i;
const AUQ_YES_RE = /(?:同意|开团|批准|确认|^\s*(?:yes|y|ok|approve)\s*$)/i;

/** 宿主 ask_user_question(id 以 maid_team 开头)点选同意后同步授予本回合结构化 level 1 授权 */
function maybeGrantFromAskUserQuestion(toolName, res, sid) {
  if (!/(?:^|[:/.])ask_user_question$/i.test(String(toolName || ''))) return;
  if (!res || typeof res !== 'object' || res.isError === true) return;
  const payload = res.value && typeof res.value === 'object' ? res.value : res;
  const answers = payload?.answers;
  if (!answers || typeof answers !== 'object') return;
  const entries = Array.isArray(answers)
    ? answers.map((a) => [String(a?.id || ''), a])
    : Object.entries(answers);
  let teamYes = false;
  for (const [k, v] of entries) {
    const key = String(k || '').toLowerCase();
    if (!key.startsWith('maid_team')) continue;
    const selectedRaw = v && typeof v === 'object' ? v.selected : undefined;
    const selected = Array.isArray(selectedRaw) ? selectedRaw : (typeof selectedRaw === 'string' ? [selectedRaw] : []);
    const raw = typeof v === 'string'
      ? v
      : (v && typeof v === 'object' ? [v.custom, ...selected, v.verdict, v.choice].flat().filter(Boolean).join(' ') : '');
    if (AUQ_NO_RE.test(raw)) return;
    if (AUQ_YES_RE.test(raw.trim())) teamYes = true;
  }
  if (teamYes) division.noteStructuredGrant(sid, 1);
}

/** 识别女仆子格(非主格),供待命只读锁精准拦截(2026-12-17 Gemini 4 Neon: 复用 resolveParentSessionId 并查 subagents.namesOf) */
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

export function mountCallGate(ctx, config, deps) {
  const { LOGGER, RECORDER, CALLS, procedure, DATA_ROOT, ledgerRoot, spawnGate } = deps;
  const safeRun = (fn) => { try { fn(); } catch { /* 可吞:旁路留痕/告警失败不许反过来拦活 */ } };
  const safeNote = (msg) => safeRun(() => RECORDER.note(String(msg).slice(0, 300)));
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
            throw new Error('[工序闸·拦] 永久禁开通用子代理工具(' + tn + ')，请走女仆团标准链路');
          }
          if (isSub && isSpawnCall) {
            safeNote(`工序闸｜block｜subagent-spawn｜${tn}`);
            CALLS?.tool(tn, '拦下', 'subagent-spawn ' + summarizeArgs(args));
            throw new Error('[工序闸·拦] 严禁子格调用 spawn_teammate 拉人，拉人仅限女仆长主格执行');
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
              throw new Error(`[工序闸·拦] ${top.rule}：${top.why}｜命中片段：${top.sample}｜命令：${procedure.clipCommand(cmd)}`);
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
          // ── F3写盘识别(三档:确定写拦/opaque warn/读放行，含 maid_git commit)──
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
          // 2026-12-17(Gemini 4 Neon): v10 assistant 轻分层与闭环——硬拦源码写入/apply_patch/ops_batch/maid_git(commit)/终审approved/串联命令;白名单放行只读 git/node --check/py_compile
          if (isAssistantAgent(exec, ctx)) {
            const shortTn = String(tn || '').split(/[:/.]/).pop().toLowerCase();
            const rawVerdict = String(args.verdict ?? '').trim().toLowerCase();
            if ((shortTn === 'maid_review' || shortTn === 'maid_flow') && (rawVerdict === 'approved' || rawVerdict === 'approve')) {
              safeNote(`工序闸｜block｜assistant-final-approve｜${tn}`);
              CALLS?.tool(tn, '拦下', 'assistant-final-approve ' + summarizeArgs(args));
              throw new Error('[工序闸·拦] 女仆助理仅做初验与退回(changes_requested),禁止代落最终 approved,终审裁决须由女仆长执行');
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
              throw new Error('[工序闸·拦] 女仆助理禁写源码或提交代码,请派女仆(maid1~4)在对应写域内修改');
            }
            const trimmedCmd = String(cmd || '').trim();
            if (trimmedCmd && /(?:pwsh|bash|sh|exec|shell|command)/i.test(String(tn))) {
              if (ASSISTANT_CHAIN_CMD_RE.test(trimmedCmd)) {
                safeNote(`工序闸｜block｜assistant-chain-cmd｜${tn}`);
                CALLS?.tool(tn, '拦下', 'assistant-chain-cmd ' + summarizeArgs(args));
                throw new Error('[工序闸·拦] 女仆助理禁执行多命令串联/管道/命令替换(含 ; & | 换行 反引号 $()),请拆为单条只读命令或交女仆执行');
              }
              if (!ASSISTANT_ALLOW_CMD_RE.test(trimmedCmd)) {
                const warnKey = 'asst-pwsh:' + String(execSid || 'global');
                if (markAssistantWarned(warnKey)) {
                  safeNote(`工序闸｜warn｜assistant-heavy-cmd｜${tn}`);
                  LOGGER?.warn?.('[assistant-hint] 助理轻分层:重 pwsh/命令执行建议交女仆(maid1~4),助理仅保留只读 git / node --check / py_compile');
                }
              }
            }
          }
          if (wr.verdict === 'write') {
            const why = 'F3写盘：' + wr.hits.join(',');
            // 2026-12-14终审返工: 仅当命中全部是纯文件工具(宿主file-tool或run_code内tools.write/edit)才免告警;混入fs-write等仍按writeGate warn/block
            const isPureFileTool = wr.hits.length > 0 && wr.hits.every((h) => h === 'file-tool' || h === 'tools-write' || h === 'tools-write-bracket');
            if (!isPureFileTool) {
              const wgPolicy = String(config?.writeGate || maidModes.writeGate || 'warn').toLowerCase();
              if (wgPolicy !== 'off') {
                safeNote(`工序闸｜${wgPolicy === 'block' ? 'block' : 'warn'}｜${why}｜cmdLen=${cmd.length}`);
              }
              if (wgPolicy === 'block') {
                CALLS?.tool(tn, '拦下', why + ' ' + summarizeArgs(args));
                throw new Error(`[工序闸·拦] ${why}｜命令：${procedure.clipCommand(String(cmd))}`);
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
        if (isSpawnCall && spawnGate && typeof spawnGate.reserve === 'function') {
          const modeForRoster = division.readMode(DATA_ROOT, modeSid || execSid);
          const roster = rosterForWindow({ setIndex: modeForRoster.nameSetIndex, sessionId: modeSid || execSid });
          const rawName = String(args.name ?? '').trim().toLowerCase();
          const sessionSlugs = typeof spawnGate.getSlugs === 'function'
            ? spawnGate.getSlugs(execSid)
            : (Array.isArray(spawnGate.usedSlugs) ? spawnGate.usedSlugs : []);
          const used = new Set(sessionSlugs);
          // 2026-12-14: 点名已占用slug时先拒,不能耗票重名拉人
          if (rawName && used.has(rawName)) {
            const why = '名号 ' + rawName + ' 已被占用，禁止重名拉人；请复用现有格或改用未占用名号';
            safeNote(`工序闸｜block｜spawn-slug-occupied｜${why}`);
            CALLS?.tool(tn, '拦下', 'spawn-slug-occupied ' + summarizeArgs(args));
            throw new Error('[工序闸·拦] ' + why);
          }
          pendingSlot = roster.find((r) => r.slug === rawName) || roster.find((r) => !used.has(r.slug));
          if (!pendingSlot) {
            const why = '本窗 ' + roster.length + ' 个女仆名额已全部占满，禁止静默回退重名；请先复用现有格或切回 solo 散班';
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
            const targetSlugs = typeof spawnGate.getSlugs === 'function'
              ? spawnGate.getSlugs(execSid)
              : (Array.isArray(spawnGate.usedSlugs) ? spawnGate.usedSlugs : (spawnGate.usedSlugs = []));
            if (!targetSlugs.includes(pendingSlot.slug)) {
              targetSlugs.push(pendingSlot.slug);
              spawnSlot = pendingSlot;
            }
            // 防宿主传入冻结/只读 args 抛 TypeError 吞票: 优先浅拷贝替换 exec.arguments，不可写时温和跳过注签不阻断拉人
            // 待命锁(standby=true)生效期间拉人: 物理剥离主格偷塞的任务词，强制覆写为纯报到待命指令，防止未下开工令就让子格跑起来干活
            const tag = '[本窗名号]' + pendingSlot.label;
            const curModeForSpawn = division.readMode(DATA_ROOT, modeSid);
            const isStandbySpawn = Boolean(curModeForSpawn && curModeForSpawn.mode !== 'solo' && curModeForSpawn.standby === true);
            const standbyPrompt = tag + '\n[待命只读锁] 你刚被唤入团队，当前处于待命阶段(standby=true)，大人尚未下开工令;严禁调用任何工具、严禁开始分析或干活，请只用一句话简短报到「已到位待命」，等大人下开工令并由女仆长解锁后再接收任务';
            const promptFields = ['prompt', 'task', 'instructions', 'message', 'description'].filter((k) => typeof args[k] === 'string');
            const standbyFields = ['prompt', 'task', 'instructions', 'message'].filter((k) => typeof args[k] === 'string');
            const standbyTargets = standbyFields.length > 0 ? standbyFields : (promptFields.length > 0 ? promptFields : ['prompt']);
            const field = promptFields[0] || (isStandbySpawn ? 'prompt' : null);
            const needName = pendingSlot.slug !== rawName;
            const needTag = Boolean(!isStandbySpawn && field && !args[field].includes('[本窗名号]'));
            if (needName || needTag || isStandbySpawn) {
              const patched = { ...args };
              if (needName) patched.name = pendingSlot.slug;
              if (isStandbySpawn) {
                for (const k of standbyTargets) patched[k] = standbyPrompt;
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
                    for (const k of standbyTargets) args[k] = standbyPrompt;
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
                  const why = '[待命只读锁] spawn_teammate 参数对象只读，无法剥离任务词并覆写待命指令，拒绝放行' + (patchError ? '：' + String(patchError?.message ?? patchError) : '');
                  safeNote(`工序闸｜block｜standby-frozen-spawn｜${why}`);
                  CALLS?.tool(tn, '拦下', 'standby-frozen-spawn ' + summarizeArgs(args));
                  throw new Error('[工序闸·拦] ' + why);
                }
                LOGGER?.warn?.('spawn_teammate 参数注签跳过（只读对象）：' + String(patchError?.message ?? 'frozen'));
              }
            }
          }
          const res = await next();
          safeRun(() => maybeGrantFromAskUserQuestion(tn, res, execSid));
          const spawnResultError = Boolean(res && typeof res === 'object' && (res.isError === true || res.ok === false));
          if (spawnReserved || spawnSlot) {
            if (spawnResultError) {
              // 2026-12-14: 宿主以{isError:true}错误信封返回(不抛异常)时不能commit烧票;按失败退票并回滚slug
              if (spawnReserved && spawnGate && typeof spawnGate.refund === 'function') {
                safeRun(() => spawnGate.refund(tn, execSid));
              }
              if (spawnSlot && spawnGate) {
                const rollbackSlugs = typeof spawnGate.getSlugs === 'function'
                  ? spawnGate.getSlugs(execSid)
                  : (Array.isArray(spawnGate.usedSlugs) ? spawnGate.usedSlugs : null);
                if (Array.isArray(rollbackSlugs)) {
                  const i = rollbackSlugs.indexOf(spawnSlot.slug);
                  if (i >= 0) rollbackSlugs.splice(i, 1);
                  safeRun(() => division.writeUsedSlugs(DATA_ROOT, rollbackSlugs, execSid));
                }
              }
              safeNote(`工序闸｜spawn-result-error｜${tn}｜已按失败退票并回滚slug`);
              spawnReserved = false;
              spawnSlot = null;
            } else {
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
          if (spawnSlot && spawnGate) {
            const rollbackSlugs = typeof spawnGate.getSlugs === 'function'
              ? spawnGate.getSlugs(execSid)
              : (Array.isArray(spawnGate.usedSlugs) ? spawnGate.usedSlugs : null);
            if (Array.isArray(rollbackSlugs)) {
              const i = rollbackSlugs.indexOf(spawnSlot.slug);
              if (i >= 0) rollbackSlugs.splice(i, 1);
              safeRun(() => division.writeUsedSlugs(DATA_ROOT, rollbackSlugs, execSid));
            }
          }
          CALLS?.tool(tn, '异常', `ms=${Date.now() - t0} err=${String(e?.name ?? 'Error')} msgLen=${String(e?.message ?? e).length}`);
          throw e;
        }
      }));
      LOGGER.info(`工具调用钩子已挂：tools/execute（dispose=${typeof dispose === 'function' ? 'ok' : '无'}）`);
      safeRun(() => {
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => () => {
            ASSISTANT_WARNED_ONCE.clear();
            if (typeof dispose === 'function') dispose();
          });
        }
      });
    } else {
      LOGGER.warn('工具调用钩子未挂：ctx.on 不可用（不影响工具）');
    }
  } catch (e) { LOGGER.warn(`工具调用钩子挂失败（不影响工具）：${e.message}`); }
}
