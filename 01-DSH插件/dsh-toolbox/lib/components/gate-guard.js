/**
 * 做什么:components/gate-guard.js —— 重门禁硬闸与一次性提问审批票据库:拦截重门禁命令(子格一律硬拦,主格须经提问获批一次性核销),并写jsonl留痕
 * 入口:NAME、defaultMode、SUBAGENT_BLOCK_LIMIT、markAskApproved、hasRecentAsk、consumeAskApproved、isSubagent、isWhitelisted、decide、check、mount、logDir、resetCounters、getSubagentCount
 * 判据:node --check;node test/gate-guard.cases.mjs末行CASES PASS;红=重门禁漏拦、白名单误杀、子格逃生、裸填暗号放行或未留痕
 * 变更:2026-12-03(Gemini 4 Neon): 新建DSH重Gate硬闸
 * 2026-12-12: 票据缺失真实sid fail-closed;gate票一次性消费;isWhitelisted拒命令替换;_requireAskTicket默认true;移除子格超限fail-open;补yarn/bun
 * ⚠ 踩过:主人开着完全权限时绝不可依赖宿主弹窗,必须由本闸在工具层硬拦并强制经提问工具确认
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bjTimestamp, dayStamp, resolveRootCallId } from '../../../_shared/core/obs-writer.mjs';
import { resolveSessionId } from '../../../_shared/core/session-id.mjs';
import { SHELL_TOOLS, commandSegments, stripComments, stripDocHeredoc, stripSafeQuoted, trimMap } from './shared.js';

export const NAME = 'gate-guard';
export const defaultMode = 'block';
export const SUBAGENT_BLOCK_LIMIT = 999;

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGINS_ROOT = join(HERE, '..', '..', '..');

/** 重门禁命中正则:命中总门禁/plugin-lint/textlint/包管理器check即归重门禁 */
const HEAVY_GATE_RE = [
  /(?:^|[\s"'`\\/])(?:_gates[\\/])?run-gates\.(?:mjs|py)\b/i,
  /(?:^|[\s"'`\\/])run-all-gates\.py\b/i,
  /(?:^|[\s"'`\\/])plugin-lint\.mjs\b/i,
  /(?:^|[\s"'`\\/])textlint\.mjs\b/i,
  /\b(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?(?:\s+--\S+(?:\s+\S+)?)*\s+(?:run\s+)?check\b/i,
];

/** 放行白名单:单文件node --check、gen-persona.mjs --write、单条定向.cases.mjs用例 */
const WHITELIST_RE = [
  /^\s*(?:[^\s;&|]*[\\/])?node(?:\.exe)?\s+--check\s+(?:"[^"]+"|'[^']+'|\S+)\s*$/i,
  /^\s*(?:[^\s;&|]*[\\/])?node(?:\.exe)?\s+(?:"[^"]*gen-persona\.mjs"|'[^']*gen-persona\.mjs'|[^\s;&|]*gen-persona\.mjs)\s+--write\s*$/i,
  /^\s*(?:[^\s;&|]*[\\/])?node(?:\.exe)?\s+(?:"[^"]*\.cases\.mjs"|'[^']*\.cases\.mjs'|[^\s;&|]*\.cases\.mjs)(?:\s+[^\n;&|]*)?$/i,
];

/** 女仆子格特征:命中preset/name/role关键词或isSubagent标志 */
const SUBAGENT_NAME_RE = /(?:^|[\s:/_-])(?:assistant|maid[-_]?\d+|subagent|worker)(?:$|[\s:/_-])|女仆助理|女仆\d+|支援\d+/i;

const subagentCounts = new Map();
const askApprovedAt = new Map();
const consumedByRoot = new Map();
const ASK_APPROVAL_TTL_MS = 10 * 60 * 1000;

function validSid(sid) {
  const s = String(sid || '').trim();
  return s && s !== 'global' ? s : '';
}

function findTicketKey(sid, scope = 'gate', now = Date.now()) {
  const s = validSid(sid);
  if (!s) return '';
  const sc = String(scope || 'gate');
  const candidates = (sc !== 'team' && sc !== 'gate') ? [s + '|' + sc, s + '|gate'] : [s + '|' + sc];
  for (const key of candidates) {
    const ts = askApprovedAt.get(key);
    if (typeof ts === 'number' && (now - ts) <= ASK_APPROVAL_TTL_MS) return key;
  }
  return '';
}

/** 盖章按用途分域;缺失真实sid时fail-closed拒签全局共享票 */
export function markAskApproved(sid, scope = 'gate', now = Date.now()) {
  const s = validSid(sid);
  if (!s) return false;
  askApprovedAt.set(s + '|' + String(scope || 'gate'), now);
  trimMap(askApprovedAt, 256);
  return true;
}

export function hasRecentAsk(sid, scope = 'gate', now = Date.now()) {
  return Boolean(findTicketKey(sid, scope, now));
}

/** 一次性消费提问同意票(用完即销;同一PTC rootCallId子树内幂等防外层run_code与内层pwsh双层抢票) */
export function consumeAskApproved(sid, scope = 'gate', now = Date.now(), rootCallId = '') {
  const s = validSid(sid);
  const sc = String(scope || 'gate');
  const rid = String(rootCallId || '').trim();
  const rootKey = (s && rid) ? (rid + '|' + s + '|' + sc) : '';
  if (rootKey) {
    const prevTs = consumedByRoot.get(rootKey);
    if (typeof prevTs === 'number' && (now - prevTs) <= ASK_APPROVAL_TTL_MS) return true;
  }
  const key = findTicketKey(sid, scope, now);
  if (!key) return false;
  askApprovedAt.delete(key);
  if (rootKey) {
    consumedByRoot.set(rootKey, now);
    trimMap(consumedByRoot, 256);
  }
  return true;
}

export function resetCounters() {
  subagentCounts.clear();
  askApprovedAt.clear();
  consumedByRoot.clear();
}
export const clear = resetCounters;
export const reset = resetCounters;

export function getSubagentCount(sid = 'global') {
  return subagentCounts.get(String(sid || 'global')) || 0;
}

/** 识别女仆子格(非主格) */
export function isSubagent(exec) {
  if (!exec || typeof exec !== 'object') return false;
  if (exec.agent?.isSubagent === true || exec.isSubagent === true) return true;
  const fields = [
    exec.agent?.preset,
    exec.agent?.name,
    exec.agent?.role,
    exec.agent?.id,
    exec.preset,
    exec.agentName,
    exec.role,
  ];
  return fields.some((v) => v && SUBAGENT_NAME_RE.test(String(v)));
}

/** 判定单个命令段是否命中白名单(拒绝含命令替换的段) */
export function isWhitelisted(seg) {
  const s = String(seg || '').trim();
  if (!s || /\$\(|`/.test(s)) return false;
  return WHITELIST_RE.some((re) => re.test(s));
}

/** 纯判定(无副作用):返回null或{tool,matched,subagent,okToken,envOk,requireTicket,sid} */
export function decide(exec) {
  const tn = exec._tool;
  if (!SHELL_TOOLS.has(tn)) return null;
  const cmd = exec._cmd;
  if (!cmd) return null;
  const uncommented = stripDocHeredoc(stripComments(cmd));
  const scan = stripSafeQuoted(uncommented);
  let matched = '';
  for (const seg of commandSegments(scan)) {
    if (isWhitelisted(seg)) continue;
    if (HEAVY_GATE_RE.some((re) => re.test(seg))) {
      matched = seg.replace(/\s+/g, ' ').slice(0, 140);
      break;
    }
  }
  if (!matched) return null;
  const sub = isSubagent(exec);
  const envOk = process.env.GATE_RUN_OK === '1';
  const inlineOk = /(?:^|[\s;&|(])(?:\$env:)?GATE_RUN_OK\s*=\s*["']?1["']?(?=$|[\s;&|)])/.test(uncommented);
  const sid = resolveSessionId(exec);
  const requireTicket = exec?._requireAskTicket !== false;
  const okToken = envOk || (inlineOk && (!requireTicket || hasRecentAsk(sid, 'gate')));
  return { tool: tn, matched, subagent: sub, okToken, envOk, requireTicket, sid };
}

/** 日志根:env优先,否则<插件根>/_logs/maid-agent-team-dsh/gate-guard */
export function logDir() {
  return process.env.GATE_GUARD_LOG_DIR || join(PLUGINS_ROOT, '_logs', 'maid-agent-team-dsh', 'gate-guard');
}

function record(row) {
  try {
    const dir = logDir();
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'gate-guard-' + dayStamp() + '.jsonl'), JSON.stringify({ ts: bjTimestamp(), ...row }) + '\n', 'utf8');
  } catch {
    /* 可吞:留痕失败不许反过来挡住拦截 */
  }
}

export function check(exec, mode = defaultMode) {
  const hit = decide(exec);
  if (!hit) return null;

  if (hit.subagent) {
    const count = (subagentCounts.get(hit.sid) || 0) + 1;
    subagentCounts.set(hit.sid, count);
    trimMap(subagentCounts, 256);
    record({ tool: hit.tool, role: 'subagent', sid: hit.sid, matched: hit.matched, okToken: false, count, decision: 'subagent-block' });
    return {
      source: NAME,
      detail: 'BLOCK subagent heavy-gate count=' + count + ' :: ' + hit.matched,
      message: '[重门禁闸]女仆子格禁自跑重门禁,请报女仆长经提问工具向大人确认(已拦截' + count + '次,子格不认GATE_RUN_OK=1)',
    };
  }

  if (hit.okToken && (hit.envOk || !hit.requireTicket || consumeAskApproved(hit.sid, 'gate', Date.now(), resolveRootCallId(exec)))) {
    record({ tool: hit.tool, role: 'lead', sid: hit.sid, matched: hit.matched, okToken: true, decision: 'allow' });
    return null;
  }
  record({ tool: hit.tool, role: 'lead', sid: hit.sid, matched: hit.matched, okToken: false, decision: mode === 'block' ? 'block' : 'warn' });
  return {
    source: NAME,
    detail: 'BLOCK lead heavy-gate :: ' + hit.matched,
    message: '[重门禁闸]拦下重门禁命令:' + hit.matched + ';请先调ask_user_question(GUI点选卡片)或maid_ask(纯文本落盘,须把题面贴进对话)请大人确认Y/N,获批后带GATE_RUN_OK=1再执行',
  };
}

export function mount(chain, config = {}) {
  chain.push({
    name: NAME,
    defaultMode,
    enabled: config.enabled !== false && process.env.GATE_GUARD_OFF !== '1',
    check,
  });
  return chain;
}
