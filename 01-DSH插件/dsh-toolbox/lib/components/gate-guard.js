/**
 * 做什么:components/gate-guard.js —— 重门禁硬闸:拦截重门禁命令,双线分流(女仆子格<=999硬拦且不认GATE_RUN_OK=1,主格无GATE_RUN_OK=1硬拦并强制先调提问工具确认)并写jsonl留痕
 * 入口:NAME、defaultMode、SUBAGENT_BLOCK_LIMIT、isSubagent、isWhitelisted、decide、check、mount、logDir、resetCounters、getSubagentCount
 * 判据:node --check;node test/gate-guard.cases.mjs末行CASES PASS;红=重门禁漏拦、白名单误杀、子格认GATE_RUN_OK=1或主格未留痕
 * 变更:2026-12-03(Gemini 4 Neon): 新建DSH重Gate硬闸,支持白名单放行、女仆子格999次硬拦与主格GATE_RUN_OK=1放行留痕(判据:gate-guard.cases.mjs)
 * ⚠ 踩过:主人开着完全权限时绝不可依赖宿主弹窗,必须由本闸在工具层硬拦并强制经提问工具确认
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bjTimestamp, dayStamp } from '../../../_shared/core/obs-writer.mjs';
import { resolveSessionId } from '../../../_shared/core/session-id.mjs';
import { COMMAND_TOOLS, commandSegments, stripComments, stripDocHeredoc, stripSafeQuoted, trimMap } from './shared.js';

export const NAME = 'gate-guard';
export const defaultMode = 'block';
export const SUBAGENT_BLOCK_LIMIT = 999;

const SHELL_TOOLS = new Set([...COMMAND_TOOLS, 'ops_run_background', 'run_code']);
const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGINS_ROOT = join(HERE, '..', '..', '..');

/** 重门禁命中正则:命中总门禁/plugin-lint/textlint/npm run check即归重门禁 */
const HEAVY_GATE_RE = [
  /(?:^|[\s"'`\\/])(?:_gates[\\/])?run-gates\.(?:mjs|py)\b/i,
  /(?:^|[\s"'`\\/])run-all-gates\.py\b/i,
  /(?:^|[\s"'`\\/])plugin-lint\.mjs\b/i,
  /(?:^|[\s"'`\\/])textlint\.mjs\b/i,
  /\b(?:npm|pnpm)(?:\.cmd|\.exe)?(?:\s+--\S+(?:\s+\S+)?)*\s+run\s+check\b/i,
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
const ASK_APPROVAL_TTL_MS = 10 * 60 * 1000;

/** 2026-12-08: 盖章按用途分域——'gate' 管重门禁命令, 'team' 管开团拉人, 互不顶替 */
export function markAskApproved(sid = 'global', scope = 'gate', now = Date.now()) {
  askApprovedAt.set(String(sid || 'global') + "|" + String(scope || 'gate'), now);
  trimMap(askApprovedAt, 256);
}

export function hasRecentAsk(sid = 'global', scope = 'gate', now = Date.now()) {
  const ts = askApprovedAt.get(String(sid || 'global') + "|" + String(scope || 'gate'));
  return typeof ts === 'number' && (now - ts) <= ASK_APPROVAL_TTL_MS;
}

/** 一次性消费提问同意票(用于 team 开团票,用完即销防10分钟内重复白嫖开票) */
export function consumeAskApproved(sid = 'global', scope = 'gate', now = Date.now()) {
  const key = String(sid || 'global') + "|" + String(scope || 'gate');
  const ts = askApprovedAt.get(key);
  if (typeof ts === 'number' && (now - ts) <= ASK_APPROVAL_TTL_MS) {
    askApprovedAt.delete(key);
    return true;
  }
  return false;
}

export function resetCounters() {
  subagentCounts.clear();
  askApprovedAt.clear();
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

/** 判定单个命令段是否命中白名单 */
export function isWhitelisted(seg) {
  const s = String(seg || '').trim();
  if (!s) return false;
  return WHITELIST_RE.some((re) => re.test(s));
}

/** 纯判定:返回null或{tool,matched,subagent,okToken,sid} */
export function decide(exec) {
  const tn = exec._tool;
  if (!SHELL_TOOLS.has(tn)) return null;
  const cmd = exec._cmd;
  if (!cmd) return null;
  const uncommented = stripComments(stripDocHeredoc(cmd));
  const scan = stripSafeQuoted(uncommented);
  const segs = commandSegments(scan);
  let matched = '';
  for (const seg of segs) {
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
  const okToken = envOk || (inlineOk && (!exec?._requireAskTicket || hasRecentAsk(sid)));
  return { tool: tn, matched, subagent: sub, okToken, sid };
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
    // 2026-12-03(Gemini 4 Neon):女仆子格绝不认GATE_RUN_OK=1,按会话计数<=999一律硬拦,仅>999放行
    const count = (subagentCounts.get(hit.sid) || 0) + 1;
    subagentCounts.set(hit.sid, count);
    trimMap(subagentCounts, 256);
    if (count > SUBAGENT_BLOCK_LIMIT) {
      record({ tool: hit.tool, role: 'subagent', sid: hit.sid, matched: hit.matched, okToken: false, count, decision: 'subagent-allow' });
      return null;
    }
    record({ tool: hit.tool, role: 'subagent', sid: hit.sid, matched: hit.matched, okToken: false, count, decision: 'subagent-block' });
    return {
      source: NAME,
      detail: 'BLOCK subagent heavy-gate count=' + count + ' :: ' + hit.matched,
      message: '[重门禁闸]女仆子格禁自跑重门禁,请报女仆长经提问工具向大人确认(本次拦截' + count + '/' + SUBAGENT_BLOCK_LIMIT + ',子格不认GATE_RUN_OK=1)',
    };
  }

  // 主格(女仆长):有GATE_RUN_OK=1放行并留痕;无则硬拦并要求先调提问工具确认
  if (hit.okToken) {
    record({ tool: hit.tool, role: 'lead', sid: hit.sid, matched: hit.matched, okToken: true, decision: 'allow' });
    return null;
  }
  record({ tool: hit.tool, role: 'lead', sid: hit.sid, matched: hit.matched, okToken: false, decision: mode === 'block' ? 'block' : 'warn' });
  return {
    source: NAME,
    detail: 'BLOCK lead heavy-gate :: ' + hit.matched,
    message: '[重门禁闸]拦下重门禁命令:' + hit.matched + ';主格绝不依赖宿主弹窗,请先调maid_ask(approval面板)或ask_user_question请大人确认Y/N,获批后带GATE_RUN_OK=1再执行',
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
