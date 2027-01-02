/**
 * 做什么:components/gate-guard.js —— 重门禁硬闸与一次性提问审批票据库:禁绝AB/DSH/反重力本地测试与门禁(无逃生口)、禁本地语法/lint/单测检查(仅白名单 gen-persona.mjs --write)、CI手动触发/轮询硬拦(无逃生口)、重门禁主格审批核销并写jsonl留痕
 * 入口:NAME、defaultMode、markAskApproved、hasRecentAsk、consumeAskApproved、isSubagent、isWhitelisted、decide、check、mount、logDir、resetCounters
 * 判据:node --check;node test/gate-guard.cases.mjs末行CASES PASS;红=三仓本地测试或CI触发漏拦/可绕过、白名单误杀、子格逃生、裸填暗号放行或未留痕
 * 变更:2026-12-03(Gemini 4 Neon): 新建DSH重Gate硬闸
 *      2027-01-02(女仆1 霓·群青): NO_GATE_FALLBACK_SCOPES 加 'evidence'(不进 AUTONOMOUS_ALLOWED_SCOPES); evidence 票不可由 gate 宽票回退
 * 2026-12-12(Gemini 4 Neon): 票据缺失真实sid fail-closed;gate票一次性消费;isWhitelisted拒命令替换;_requireAskTicket默认true;移除子格超限fail-open;补yarn/bun
 * 2026-12-16(Gemini 4 Neon): 彻底禁止AB/DSH/反重力三仓本地测试与门禁(无逃生口);新增no-backup-copy禁物理备份与工作克隆(无逃生口);新增gh workflow run/dispatches拦截
 * 2026-12-17(Gemini 4 Neon): v10 P0-4——run_code接入extractRunCodeShellPayloads与stripCodeLiterals防文档字面量误拦;no-backup-copy豁免dsh-scratch/临时缓存并去除orig裸词误伤
 * 2026-12-20(Gemini 4 Neon): 严格零本地检查(仅保留gen-persona.mjs --write);ci-dispatch改为硬拦(含run watch/-R参数/repository_dispatch);放行测试脚本只读查看;补python3.12/pythonw/py -3.12与heredoc绕过拦截;heavy-gate移除环境变量逃生口仅认审批票
 * 2027-01-01: 只放行独立单条 gh api GET repositories/.../contents/... 取云端源码(无管道/重定向/执行);仍硬拦本地测试/检查/CI触发
 * ⚠ 踩过:主人开着完全权限时绝不可依赖宿主弹窗,必须由本闸在工具层硬拦并强制经提问工具确认
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bjTimestamp, dayStamp, resolveRootCallId } from '../../../_shared/core/obs-writer.mjs';
import { resolveSessionId } from '../../../_shared/core/session-id.mjs';
import { SHELL_TOOLS, commandSegments, extractRunCodeShellPayloads, stripCodeLiterals, stripComments, stripDocHeredoc, stripSafeQuoted, trimMap } from './shared.js';

// === 常量与规则表 ===
export const NAME = 'gate-guard';
export const defaultMode = 'block';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGINS_ROOT = join(HERE, '..', '..', '..');

/** 三仓及临时副本特征:AB / DSH / 反重力 / dsh-scratch 临时副本 */
const THREE_REPO_ONLY_RE = /(?:astrbot(?:_plugin_[a-z0-9_-]*)?|02-AB侧|DSH-Plugins|01-DSH插件|dsh-toolbox|maid-agent-team-dsh|dsh-ab-plugins|agent-plugins|\.gemini|Antigravity|04-Antigravity插件|chief-partner|context-guard|everything-search)/i;
const THREE_REPO_RE = /(?:astrbot(?:_plugin_[a-z0-9_-]*)?|02-AB侧|DSH-Plugins|01-DSH插件|dsh-toolbox|maid-agent-team-dsh|dsh-ab-plugins|agent-plugins|\.gemini|Antigravity|04-Antigravity插件|chief-partner|context-guard|everything-search|dsh-scratch)/i;

/** 三仓专属测试与门禁脚本(无条件硬拦,无逃生口,含通配符与循环批跑) */
const REPO_TEST_SCRIPT_RE = [
  /(?:^|[\s"'`\\/*])[^\s"'`;&|]*\.cases\.mjs\b/i,
  /(?:^|[\s"'`\\/*])[^\s"'`;&|]*-selftest\.mjs\b/i,
  /(?:^|[\s"'`\\/])check\.mjs\b/i,
  /(?:^|[\s"'`\\/])check-surface\.mjs\b/i,
  /(?:^|[\s"'`\\/])check-chain-pointer\.mjs\b/i,
  /(?:^|[\s"'`\\/])check-section-owners\.mjs\b/i,
  /(?:^|[\s"'`\\/])check-tool-hook-order\.mjs\b/i,
  /(?:^|[\s"'`\\/])verify-sister-persona\.mjs\b/i,
  /(?:^|[\s"'`\\/])maid-check\.mjs\b/i,
  /(?:^|[\s"'`\\/])audit\.mjs\b/i,
  // 补齐 AB 冒烟与自检脚本零绕过硬拦
  /(?:^|[\s"'`\\/])ab-smoke\.py\b/i,
  /(?:^|[\s"'`\\/])ab-cli\.py\b[^\n;&|]*\bselftest\b/i,
];

/** Python 解释器前缀(支持 python3.12 / pythonw / py -3.12) */
const PY_BIN_RE = '(?:python(?:w|3(?:\\.\\d+)?)?|py(?:w)?)(?:\\.exe)?(?:\\s+-\\d+(?:\\.\\d+)?(?:-(?:32|64))?)?';

/** 通用测试/检查/lint运行器(命中三仓路径、cwd或dsh-scratch时硬拦且无逃生口) */
const GENERIC_TEST_RUNNER_RE = [
  new RegExp('(?:^|[\\s"\'`\\\\/])pytest(?:\\.exe)?\\b(?!\\.(?:config\\.)?(?:ini|cfg|toml|json|js|cjs|mjs|ts|yml|yaml)\\b)|\\b' + PY_BIN_RE + '\\s+(?:-\\S+\\s+)*-m\\s+pytest\\b', 'i'),
  new RegExp('(?:^|[\\s"\'`\\\\/])unittest\\b|\\b' + PY_BIN_RE + '\\s+(?:-\\S+\\s+)*-m\\s+unittest\\b', 'i'),
  // npm/pnpm/yarn/bun [flags] [run] test|tst|t|check 统一交由下方线性预扫 isNpmTestRunnerCmd 判定
  /(?:^|[\s"'`\\/])vitest(?:\.cmd|\.exe)?\b(?!\.(?:config\.)?(?:ini|cfg|toml|json|js|cjs|mjs|ts|yml|yaml)\b)/i,
  /(?:^|[\s"'`\\/])jest(?:\.cmd|\.exe)?\b(?!\.(?:config\.)?(?:ini|cfg|toml|json|js|cjs|mjs|ts|yml|yaml)\b)/i,
  /\bnode(?:\.exe)?\s+(?:[^\n;&|]*\s)?--test\b/i,
  /(?:^|[\s"'`\\/])eslint(?:\.cmd|\.exe)?\b(?!\.(?:config\.)?(?:ini|cfg|toml|json|js|cjs|mjs|ts|yml|yaml)\b)/i,
];

/** npm/pnpm/yarn/bun 已知带独立参数值的标志(不含布尔标志,防 --silent/-s/-r 误吞 test) */
const NPM_SHORT_VALUE_FLAGS = new Set(['-C', '-w', '-F']);
const NPM_LONG_VALUE_FLAGS = new Set([
  '--prefix', '--dir', '--workspace', '--cwd', '--filter', '--config', '--registry',
  '--cache', '--userconfig', '--globalconfig', '--loglevel', '--tag', '--otp',
  '--shell', '--script-shell', '--location', '--scope', '--store-dir', '--virtual-store-dir',
  '--env-file', '--config-file',
]);

/** 线性时间判定 npm/pnpm/yarn/bun 带任意多前置标志后是否调用 [run] test|tst|t|check (消除 ReDoS) */
function isNpmTestRunnerCmd(seg, onlyCheck = false) {
  const s = String(seg || '');
  const targetRe = onlyCheck ? /^check$/i : /^(?:test|tst|t|check)$/i;
  const headRe = /\b(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?(?=\s)/gi;
  let m;
  while ((m = headRe.exec(s)) !== null) {
    let i = m.index + m[0].length;
    while (i < s.length) {
      while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
      if (i >= s.length || s[i] === ';' || s[i] === '&' || s[i] === '|') break;
      let tok = '';
      if (s[i] === '"' || s[i] === "'") {
        const q = s[i++];
        while (i < s.length && s[i] !== q) i++;
        if (i < s.length) i++;
        // 引号项仅可能是前置标志的参数值,跳过后继续看下一个 token
        continue;
      }
      while (i < s.length && !/[\s;&|]/.test(s[i])) tok += s[i++];
      if (!tok) break;
      if (tok === '--') break;
      if (tok.startsWith('-')) {
        // 仅已知带值标志且不含 = 时才吞掉下一个参数值; 其余布尔标志(--silent/-s/-r等)不吞后续子命令
        const takesVal = !tok.includes('=') && (tok.startsWith('--')
          ? NPM_LONG_VALUE_FLAGS.has(tok.toLowerCase())
          : NPM_SHORT_VALUE_FLAGS.has(tok));
        if (takesVal) {
          let j = i;
          while (j < s.length && (s[j] === ' ' || s[j] === '\t')) j++;
          if (j < s.length && s[j] !== '-' && s[j] !== ';' && s[j] !== '&' && s[j] !== '|') {
            if (s[j] === '"' || s[j] === "'") {
              const q = s[j++];
              while (j < s.length && s[j] !== q) j++;
              if (j < s.length) j++;
            } else {
              while (j < s.length && !/[\s;&|]/.test(s[j])) j++;
            }
            i = j;
          }
        }
        continue;
      }
      const low = tok.toLowerCase();
      if (low === 'run') {
        let j = i;
        while (j < s.length && (s[j] === ' ' || s[j] === '\t')) j++;
        let sub = '';
        while (j < s.length && !/[\s;&|]/.test(s[j])) sub += s[j++];
        if (targetRe.test(sub)) return true;
        break;
      }
      if (targetRe.test(low)) return true;
      break;
    }
  }
  return false;
}

/** 纯 git 版本控制/只读子命令段(不含命令替换时跳过测试与门禁规则,防 git add/diff/log 自锁) */
const SAFE_GIT_SUBCMD_RE = /^\s*(?:[^\s;&|]*[\\/])?git(?:\.exe)?\s+(?:(?:(?:-C|-c|--git-dir|--work-tree)(?:=(?:"[^"]*"|'[^']*'|\S+)|\s+(?:"[^"]*"|'[^']*'|\S+))|--no-pager|--paginate|-p|--bare|--literal-pathspecs|--no-optional-locks)\s+)*(?:add|commit|diff|log|show|status|restore|rm|mv|blame|checkout|reset|stage)\b/i;

/** 禁止非 diff 的物理备份与工作克隆(no-backup-copy,无任何逃生口) */
const BACKUP_WRITE_CMD_RE = /^\s*(?:[^\s;&|]*[\\/])?(?:Copy-Item|cpi|cp|Move-Item|mv|robocopy|xcopy|New-Item|ni|mkdir|md|Out-File|Set-Content|sc)\b/i;
const BACKUP_COPY_CMD_RE = /^\s*(?:[^\s;&|]*[\\/])?(?:Copy-Item|cpi|cp|robocopy|xcopy)\b/i;
const BACKUP_DEL_CMD_RE = /^\s*(?:[^\s;&|]*[\\/])?(?:Remove-Item|ri|rm|rmdir|rd|del|erase)\b/i;
// 移除裸词 orig 避免误伤 origin/original 等普通文件名(.orig 后缀仍由 BACKUP_EXT_RE 拦截)
const BACKUP_DIR_RE = /(?:^|[\\/\s"'])(?:before|backup|backups|bak|工作克隆)(?:[\\/\s"']|$)/i;
const BACKUP_EXT_RE = /(?:\.bak|\.backup|\.orig|\.old|_bak|-backup)(?:["'\s]|$)/i;
const SCRATCH_DIR_RE = /(?:^|[\\/\s"'`])dsh-scratch(?:[\\/\s"'`]|$)/i;
const RECURSIVE_COPY_FLAG_RE = /(?:^|\s)(?:-Recurse|-[a-zA-Z]*[rRa][a-zA-Z]*|\/E|\/MIR|\/S)(?=\s|$)/i;
const GIT_SHOW_BACKUP_RE = /^\s*(?:[^\s;&|]*[\\/])?git(?:\.exe)?\s+(?:(?:(?:-C|-c|--git-dir|--work-tree)(?:=(?:"[^"]*"|'[^']*'|\S+)|\s+(?:"[^"]*"|'[^']*'|\S+))|--no-pager)\s+)*show\b[^\n;&|]*>>?\s*(?:"[^"]*(?:before|backup|backups|bak|工作克隆|\.bak|\.backup|\.orig|\.old|_bak|-backup)[^"]*"|'[^']*(?:before|backup|backups|bak|工作克隆|\.bak|\.backup|\.orig|\.old|_bak|-backup)[^']*'|[^\s;&|]*(?:before|backup|backups|bak|工作克隆|\.bak|\.backup|\.orig|\.old|_bak|-backup)[^\s;&|]*)/i;
const GIT_CLONE_RE = /^\s*(?:[^\s;&|]*[\\/])?git(?:\.exe)?\s+(?:(?:(?:-C|-c|--git-dir|--work-tree)(?:=(?:"[^"]*"|'[^']*'|\S+)|\s+(?:"[^"]*"|'[^']*'|\S+))|--no-pager)\s+)*clone\b/i;
const REMOTE_CLONE_URL_RE = /(?:https?:\/\/|ssh:\/\/|git:\/\/|git@)/i;

// === 备份与对比判定 ===
function stripLeadingEnv(seg) {
  return String(seg || '').trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, '');
}

/** 判定递归拷贝命令的源路径是否全部位于 dsh-scratch 内 */
function isScratchOnlyRecursiveCopy(s) {
  const rest = s.replace(BACKUP_COPY_CMD_RE, '').trim();
  const tokens = (rest.match(/(?:"[^"]*"|'[^']*'|[^\s"']+)/g) || [])
    .map((t) => (/^"[^"]*"$|^'[^']*'$/.test(t) ? t.slice(1, -1) : t))
    .filter((t) => t && !/^(?:-[A-Za-z][A-Za-z0-9_-]*|\/[A-Za-z]{1,4}(?::\S+)?)$/.test(t));
  if (tokens.length < 2) return false;
  const sources = tokens.slice(0, -1);
  return sources.every((src) => SCRATCH_DIR_RE.test(src));
}

function isNoBackupCopy(seg, inThreeRepo) {
  const s = stripLeadingEnv(seg);
  if (!s) return false;
  // dsh-scratch 非 Git 临时目录本就不备份,不触发 no-backup-copy;仅对真实三仓 cwd 仍拦
  if (SCRATCH_DIR_RE.test(s) && !inThreeRepo) return false;
  if (GIT_CLONE_RE.test(s) && !REMOTE_CLONE_URL_RE.test(s)) return true;
  // GIT_SHOW_BACKUP_RE 先于 dsh-scratch 豁免,防止 git show 导出备份绕过
  if (GIT_SHOW_BACKUP_RE.test(s)) return true;
  const hasScratch = SCRATCH_DIR_RE.test(s);
  const copiesThreeRepo = THREE_REPO_ONLY_RE.test(s);
  const isRecursiveCopy = BACKUP_COPY_CMD_RE.test(s) && RECURSIVE_COPY_FLAG_RE.test(s);
  // 三仓内递归拷贝到 dsh-scratch 仅在源路径也在 dsh-scratch 内时豁免
  if (hasScratch && !copiesThreeRepo && !(inThreeRepo && isRecursiveCopy && !isScratchOnlyRecursiveCopy(s))) {
    return false;
  }
  const hasRedir = /(?:^|[^>])>>?\s*(?:"[^"]+"|'[^']+'|\S+)/.test(s);
  if (BACKUP_DEL_CMD_RE.test(s) && !hasRedir) return false;
  if (BACKUP_WRITE_CMD_RE.test(s) || hasRedir) {
    if (BACKUP_DIR_RE.test(s) || BACKUP_EXT_RE.test(s)) return true;
  }
  if (isRecursiveCopy) {
    if (copiesThreeRepo || (inThreeRepo && (!hasScratch || !isScratchOnlyRecursiveCopy(s))) || BACKUP_DIR_RE.test(s)) return true;
  }
  return false;
}

/** 禁止跨目录/无索引全量对比或逐文件对比(no-dumb-diff,无任何逃生口) */
const GIT_DIFF_NO_INDEX_RE = /^\s*(?:[^\s;&|]*[\\/])?git(?:\.exe)?\s+(?:(?:(?:-C|-c|--git-dir|--work-tree)(?:=(?:"[^"]*"|'[^']*'|\S+)|\s+(?:"[^"]*"|'[^']*'|\S+))|--no-pager|--paginate|-p|--bare|--literal-pathspecs|--no-optional-locks)\s+)*diff\b[^\n;&|]*\s--no-index\b/i;
const COMPARE_OBJ_RE = /^\s*Compare-Object\b/i;
const DIFF_RECURSIVE_RE = /^\s*(?:[^\s;&|]*[\\/])?diff(?:\.exe)?\s+(?:[^\n;&|]*\s)?(?:-[a-zA-Z]*r[a-zA-Z]*(?=\s|$)|--recursive\b)/i;
const FC_CMD_RE = /^\s*(?:[^\s;&|]*[\\/])?fc(?:\.exe)?\s+(?:\/[blucnw]|[^\n;&|]*\S+\s+\S+)/i;
const FC_EXE_RE = /^\s*(?:[^\s;&|]*[\\/])?fc\.exe\b/i;

function isDumbDiff(seg) {
  const s = stripLeadingEnv(seg);
  if (!s) return false;
  return GIT_DIFF_NO_INDEX_RE.test(s) || COMPARE_OBJ_RE.test(s) || DIFF_RECURSIVE_RE.test(s) || FC_CMD_RE.test(s) || FC_EXE_RE.test(s);
}

/** 远端CI手动触发与CI状态轮询等待命令(允许只读 gh run list/view 与 GET /actions/runs;严拦 workflow run/dispatches/repository_dispatch/run watch 及 -R 等中间参数绕过) */
const GH_FLAGS_PART = '(?:\\s+(?:(?:-R|--repo|--hostname)(?:=(?:"[^"]*"|\'[^\']*\'|\\S+)|\\s+(?:"[^"]*"|\'[^\']*\'|[^\\s;&|]+))|-[a-zA-Z]+|--[a-zA-Z0-9-]+(?:=(?:"[^"]*"|\'[^\']*\'|\\S+))?))*';
const CI_DISPATCH_RE = [
  new RegExp('(?:^|[\\s"\'`\\\\/])gh(?:\\.exe)?' + GH_FLAGS_PART + '\\s+workflow\\s+run\\b', 'i'),
  new RegExp('(?:^|[\\s"\'`\\\\/])gh(?:\\.exe)?' + GH_FLAGS_PART + '\\s+api\\b[^\\n;&|]*\\/actions\\/workflows\\/[^\\s"\'`;&|]+\\/dispatches\\b', 'i'),
  new RegExp('(?:^|[\\s"\'`\\\\/])gh(?:\\.exe)?' + GH_FLAGS_PART + '\\s+api\\b[^\\n;&|]*\\/repos\\/[^\\s"\'`;&|/]+\\/[^\\s"\'`;&|/]+\\/dispatches\\b', 'i'),
  new RegExp('(?:^|[\\s"\'`\\\\/])gh(?:\\.exe)?' + GH_FLAGS_PART + '\\s+run\\s+watch\\b', 'i'),
  new RegExp('(?:^|[\\s"\'`\\\\/])gh(?:\\.exe)?' + GH_FLAGS_PART + '\\s+run\\s+list\\b[^\\n;&|]*\\s--watch\\b', 'i'),
  new RegExp('(?:^|[\\s"\'`\\\\/])gh(?:\\.exe)?' + GH_FLAGS_PART + '\\s+run\\s+view\\b[^\\n;&|]*\\s(?:--watch|-w)\\b', 'i'),
];

/** 重门禁命中正则:命中总门禁/plugin-lint/textlint/包管理器check即归重门禁 */
const HEAVY_GATE_RE = [
  /(?:^|[\s"'`\\/])(?:_gates[\\/])?run-gates\.(?:mjs|py)\b/i,
  /(?:^|[\s"'`\\/])run-all-gates\.py\b/i,
  /(?:^|[\s"'`\\/])plugin-lint\.mjs\b/i,
  /(?:^|[\s"'`\\/])textlint\.mjs\b/i,
  // 包管理器 [run] check 改由线性预扫 isNpmTestRunnerCmd(seg, true) 判定,消除嵌套量词 ReDoS 与 flag 误判
];

/** 放行白名单:严格零本地检查,仅保留 gen-persona.mjs --write */
const WHITELIST_RE = [
  /^\s*(?:"[^"]*node(?:\.exe)?"|'[^']*node(?:\.exe)?'|(?:[^\s;&|]*[\\/])?node(?:\.exe)?)\s+(?:"[^"]*gen-persona\.mjs"|'[^']*gen-persona\.mjs'|[^\s;&|]*gen-persona\.mjs)\s+--write\s*$/i,
];

/** 女仆子格特征:命中preset/name/role关键词或isSubagent标志 */
const SUBAGENT_NAME_RE = /^(?:assistant|subagent|worker[-_]?\d+|maid[-_]?\d+)$|(?:^|[\s:/_-])(?:subagent|maid[-_]?\d+|worker[-_]?\d+)(?:$|[\s:/_-])|女仆助理|女仆\d+|支援\d+/i;

// === 审批票据与状态 ===
const subagentCounts = new Map();
const askApprovedAt = new Map();
const consumedByRoot = new Map();
const autonomousSessions = new Map();
const ASK_APPROVAL_TTL_MS = 10 * 60 * 1000;
const AUTONOMOUS_TTL_MS = 4 * 60 * 60 * 1000;

function validSid(sid) {
  const s = String(sid || '').trim();
  return s && s !== 'global' ? s : '';
}

/** 登记放手直通会话态(大人明确授权无人值守后本轮任务内可绕过非硬锁门禁弹窗) */
export function markAutonomous(sid, meta = {}, now = Date.now()) {
  const s = validSid(sid);
  if (!s) return false;
  autonomousSessions.set(s, { ts: now, note: String(meta?.note || '').slice(0, 120) });
  trimMap(autonomousSessions, 256);
  return true;
}

/** 查询会话是否处于有效放手直通态 */
export function isAutonomous(sid, now = Date.now()) {
  const s = validSid(sid);
  if (!s) return false;
  const rec = autonomousSessions.get(s);
  if (!rec) return false;
  if ((now - rec.ts) > AUTONOMOUS_TTL_MS) {
    autonomousSessions.delete(s);
    return false;
  }
  return true;
}

/** 清除指定会话放手直通态(切回只读或任务结束时调用) */
export function clearAutonomous(sid) {
  const s = validSid(sid);
  if (!s) return false;
  return autonomousSessions.delete(s);
}

const AUTONOMOUS_ALLOWED_SCOPES = new Set(['gate', 'team', 'period', 'blocking', 'hash']);
const NO_GATE_FALLBACK_SCOPES = new Set(['team', 'gate', 'irreversible', 'archive', 'evidence']);

function findTicketKey(sid, scope = 'gate', now = Date.now()) {
  const s = validSid(sid);
  if (!s) return '';
  const sc = String(scope || 'gate');
  const candidates = !NO_GATE_FALLBACK_SCOPES.has(sc) ? [s + '|' + sc, s + '|gate'] : [s + '|' + sc];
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
  const sc = String(scope || 'gate');
  if (sc === 'autonomous') return markAutonomous(s, {}, now);
  askApprovedAt.set(s + '|' + sc, now);
  trimMap(askApprovedAt, 256);
  return true;
}

export function hasRecentAsk(sid, scope = 'gate', now = Date.now()) {
  const sc = String(scope || 'gate');
  return Boolean(findTicketKey(sid, sc, now)) || (AUTONOMOUS_ALLOWED_SCOPES.has(sc) && isAutonomous(sid, now));
}

/** 一次性消费提问同意票(返详单:区分新核销与同root复用,并保留实际命中的scope防gate宽票降级) */
export function consumeAskApprovedDetail(sid, scope = 'gate', now = Date.now(), rootCallId = '') {
  const s = validSid(sid);
  const sc = String(scope || 'gate');
  const rid = String(rootCallId || '').trim();
  const rootKey = (s && rid) ? (rid + '|' + s + '|' + sc) : '';
  if (rootKey) {
    const prevTs = consumedByRoot.get(rootKey);
    if (typeof prevTs === 'number' && (now - prevTs) <= ASK_APPROVAL_TTL_MS) {
      return { ok: true, consumedScope: '', reused: true };
    }
  }
  const key = findTicketKey(sid, scope, now);
  if (!key) {
    // 放手直通会话态: 仅白名单非高危票据直通(严禁绕过 irreversible/archive)
    if (AUTONOMOUS_ALLOWED_SCOPES.has(sc) && isAutonomous(s, now)) {
      return { ok: true, consumedScope: 'autonomous', reused: true };
    }
    return { ok: false, consumedScope: '', reused: false };
  }
  askApprovedAt.delete(key);
  const consumedScope = key.slice(s.length + 1) || sc;
  if (rootKey) {
    consumedByRoot.set(rootKey, now);
    trimMap(consumedByRoot, 256);
  }
  return { ok: true, consumedScope, reused: false };
}

/** 一次性消费提问同意票(用完即销;同一PTC rootCallId子树内幂等防外层run_code与内层pwsh双层抢票) */
export function consumeAskApproved(sid, scope = 'gate', now = Date.now(), rootCallId = '') {
  return consumeAskApprovedDetail(sid, scope, now, rootCallId).ok;
}

/** 统一消费并登记待退票明细(仅新核销时入账,避免各闸重复拼接 _consumedTickets 样板) */
export function consumeTicketForExec(exec, sid, scope = 'gate', rootCallId = '', now = Date.now(), refundRootId = rootCallId) {
  const res = consumeAskApprovedDetail(sid, scope, now, rootCallId);
  if (res.ok && !res.reused && Array.isArray(exec?._consumedTickets)) {
    exec._consumedTickets.push({ sid, scope: res.consumedScope, rootScope: String(scope || 'gate'), rootCallId: refundRootId });
  }
  return res.ok;
}

/** 串联时后闸拦截或下游异常退回已核销的一次回退票(按实际核销scope原样还原,并清理对应root复用键) */
export function refundAskApproved(sid, scope = 'gate', now = Date.now(), rootCallId = '', rootScope = '') {
  const s = validSid(sid);
  if (!s) return false;
  const sc = String(scope || 'gate');
  const rid = String(rootCallId || '').trim();
  if (rid) {
    consumedByRoot.delete(rid + '|' + s + '|' + sc);
    const rsc = String(rootScope || '').trim();
    if (rsc && rsc !== sc) consumedByRoot.delete(rid + '|' + s + '|' + rsc);
  }
  return markAskApproved(s, sc, now);
}

export function resetCounters() {
  subagentCounts.clear();
  askApprovedAt.clear();
  consumedByRoot.clear();
  autonomousSessions.clear();
}
export const clear = resetCounters;
export const reset = resetCounters;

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

// === 核心判定逻辑 ===
/** 委托 shared.extractRunCodeShellPayloads 还原 run_code/code 子进程与 tools.bash 虚拟命令段(支持反引号模板串) */
function extractChildProcSegments(code) {
  return extractRunCodeShellPayloads(code);
}

/** 放行对 test/*.cases.mjs 等测试脚本的只读查看(read/Get-Content/git grep/show 等),只拦真正执行测试的命令 */
const READONLY_VIEW_RE = /^\s*(?:[^\s;&|]*[\\/])?(?:read|Get-Content|gc|cat|type|more|head|tail|Get-ChildItem|gci|dir|ls|Select-String|sls|rg|grep|git(?:\.exe)?\s+(?:grep|show|ls-files|diff|log))\b/i;
const TEST_EXEC_CMD_RE = new RegExp('(?:^|[\\s;&|])(?:node(?:\\.exe)?|npm(?:\\.cmd)?|pnpm(?:\\.cmd)?|yarn(?:\\.cmd)?|bun(?:\\.exe)?|vitest(?:\\.cmd)?|jest(?:\\.cmd)?|pytest(?:\\.exe)?|' + PY_BIN_RE + '|bash(?:\\.exe)?|sh|pwsh(?:\\.exe)?|powershell(?:\\.exe)?|npx(?:\\.cmd)?|deno)\\b', 'i');
function isReadonlyTestView(seg) {
  const s = stripLeadingEnv(seg);
  return READONLY_VIEW_RE.test(s) && !TEST_EXEC_CMD_RE.test(s);
}

/** 只读云端内容:仅独立单条 gh api GET repos/<owner>/<repo>/contents/<path>,拒绝管道/重定向/命令链接/替换/写方法/模糊参数 */
const GH_CONTENTS_ENDPOINT_RE = /^\/?(?:repos|repositories)\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/contents\/[^\s?#\\]+(?:\?ref=[A-Za-z0-9_.~%\/-]+)?$/;
const GH_READ_HEADER_RE = /^(?:Accept|X-GitHub-Api-Version):\s*[A-Za-z0-9 .\/+=_-]+$/i;
function isReadonlyGhApiContentView(seg, rawContext) {
  const s = String(seg || '').trim();
  if (!s || s.length > 1200) return false;
  // 单行独立命令:拒绝管道/重定向/链接/通配/变量或命令替换等 shell 入口
  if (/[|\x26;<>$\x60(){}\r\n*]/.test(s)) return false;
  if (((s.match(/"/g) || []).length % 2) !== 0 || ((s.match(/'/g) || []).length % 2) !== 0) return false;
  const tokens = s.match(/"[^"]*"|'[^']*'|[^\s]+/g) || [];
  const unquote = (t) => {
    const x = String(t || '');
    return x.length >= 2 && ((x[0] === '"' && x[x.length - 1] === '"') || (x[0] === "'" && x[x.length - 1] === "'")) ? x.slice(1, -1) : x;
  };
  let k = 0;
  if (!/^(?:[^\s"']*[\\/])?gh(?:\.exe)?$/i.test(unquote(tokens[k++]))) return false;
  if (String(tokens[k++] || '').toLowerCase() !== 'api') return false;
  let endpoint = '';
  while (k < tokens.length) {
    const tok = unquote(tokens[k++]);
    const low = tok.toLowerCase();
    if (low === '-h' || low === '--header') {
      if (!GH_READ_HEADER_RE.test(unquote(tokens[k++] || ''))) return false;
    } else if (low.startsWith('--header=')) {
      if (!GH_READ_HEADER_RE.test(tok.slice(9))) return false;
    } else if (low === '-x' || low === '--method') {
      if (unquote(tokens[k++] || '').toUpperCase() !== 'GET') return false;
    } else if (low.startsWith('--method=')) {
      if (low.slice(9) !== 'get') return false;
    } else if (tok.startsWith('-')) {
      return false;
    } else {
      if (endpoint) return false;
      endpoint = tok;
    }
  }
  if (!endpoint || !GH_CONTENTS_ENDPOINT_RE.test(endpoint) || endpoint.includes('..') || /%2e%2e/i.test(endpoint)) return false;
  const raw = String(rawContext || '');
  let from = 0;
  let seen = 0;
  while (from <= raw.length) {
    const idx = raw.indexOf(s, from);
    if (idx < 0) break;
    seen += 1;
    let b = idx - 1;
    while (b >= 0 && /\s/.test(raw[b])) b -= 1;
    let a = idx + s.length;
    while (a < raw.length && /\s/.test(raw[a])) a += 1;
    const before = b >= 0 ? raw[b] : '';
    const after = a < raw.length ? raw[a] : '';
    const isBoundary = (c) => c === '' || c === '"' || c === "'" || c === '\x60';
    if (!isBoundary(before) || !isBoundary(after)) return false;
    from = idx + s.length;
  }
  return seen > 0;
}

/** 严格本地零检查总闸(支持 -X utf8 / --no-warnings 等中间参数; python -c / node -e 收窄为含编译/lint/测试语义,放行日常 json/zipfile/fs 脚本) */
const PY_FLAGS_PART = '(?:\\s+(?:-[XW]\\s+[^\\s;&|]+|-\\d+(?:\\.\\d+)?(?:-(?:32|64))?|-[A-Za-z0-9]+|--[a-zA-Z0-9-]+(?:=\\S+)?))*';
const NODE_FLAGS_PART = '(?:\\s+(?:--[a-zA-Z0-9-]+(?:=\\S+)?|-[a-zA-Z]+))*';
const LOCAL_CHECK_RE = [
  new RegExp('\\bnode(?:\\.exe)?' + NODE_FLAGS_PART + '\\s+(?:--check|-c)\\b', 'i'),
  new RegExp('\\b' + PY_BIN_RE + PY_FLAGS_PART + '\\s+-m\\s+(?:py_compile|compileall|ast|pytest|unittest|ruff|flake8|pylint|mypy|pyright)\\b', 'i'),
  /(?:^|[;&|(\s]|npx\s+|pnpm\s+(?:exec\s+)?|yarn\s+|bunx\s+)(?:eslint|tsc|ruff|flake8|pylint|mypy|pyright)(?:\.exe|\.cmd)?(?=$|\s)(?!\.(?:config|json|ya?ml|js|mjs|cjs|ts|toml|ini|cfg)\b)/i,
  /\bprettier\s+--check\b/i,
  /\bbiome\s+check\b/i,
];
const INLINE_CHECK_INTERP_RE = new RegExp('\\b(?:node' + NODE_FLAGS_PART + '\\s+(?:-[ep]|--eval|--print)|' + PY_BIN_RE + PY_FLAGS_PART + '\\s+-c)\\b', 'i');
const INLINE_CHECK_SEMANTICS_RE = /\b(?:py_compile|compileall|ast\.parse|eslint|tsc|typescript|unittest|pytest|ruff|flake8|pylint|mypy|pyright|prettier|biome|node:test|node:assert|assert\.(?:strictEqual|deepStrictEqual)|new\s+Function|vm\.Script|acorn|esprima|babel\.parse)\b|(?<!re\.)\bcompile\s*\([^)]*['"](?:exec|eval|single)['"]/i;
const NON_EXEC_FILEOP_LEAD_RE = /^\s*(?:rm|Remove-Item|ri|del|erase|mv|Move-Item|cp|Copy-Item|cat|Get-Content|gc|ls|dir|echo|Write-Output)\b/i;
function isLocalCheckSeg(seg, rawSeg = seg) {
  const s = String(seg || '');
  if (!NON_EXEC_FILEOP_LEAD_RE.test(s) && LOCAL_CHECK_RE.some((re) => re.test(s))) return true;
  const raw = String(rawSeg || s);
  if (INLINE_CHECK_INTERP_RE.test(raw) && INLINE_CHECK_SEMANTICS_RE.test(raw)) {
    // 排除纯字符串打印误伤, 如 node -e "console.log('eslint')"
    if (!/^\s*node(?:\.exe)?\s+(?:-e|--eval|-p|--print)\s+["']\s*console\.log\([^)]*\)\s*;?\s*["']\s*$/i.test(raw)) return true;
  }
  return false;
}

/** 纯判定(无副作用):返回null或{tool,matched,kind,noBypass,subagent,okToken,envOk,requireTicket,sid} */
export function decide(exec) {
  if (!exec || typeof exec !== 'object') return null;
  const tn = exec._tool;
  if (!SHELL_TOOLS.has(tn)) return null;
  const cmd = exec._cmd;
  if (!cmd) return null;
  const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
  const cwd = String(args.cwd || args.workdir || args.working_directory || exec?.cwd || exec?.workdir || '');
  const uncommented = stripDocHeredoc(stripComments(cmd));
  const scan = stripSafeQuoted(uncommented);
  const inThreeRepo = THREE_REPO_RE.test(uncommented) || THREE_REPO_RE.test(cwd);

  let kind = '';
  let matched = '';
  const isCode = tn === 'run_code' || tn === 'code';
  const segs = isCode
    ? [...commandSegments(stripSafeQuoted(stripCodeLiterals(uncommented))), ...extractChildProcSegments(uncommented)]
    : commandSegments(scan);
  const rawSegs = isCode ? segs : commandSegments(uncommented);
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    const rawSeg = rawSegs[i] ?? seg;
    if (isWhitelisted(seg)) continue;
    const isSafeGit = !/\$\(|`/.test(seg) && SAFE_GIT_SUBCMD_RE.test(stripLeadingEnv(seg));
    if (!isSafeGit) {
      const isReadonly = isReadonlyTestView(seg);
      const isReadonlyTestSource = isReadonly || isReadonlyGhApiContentView(seg, uncommented);
      if (!isReadonly && CI_DISPATCH_RE.some((re) => re.test(seg))) {
        kind = 'ci-dispatch';
        matched = seg.replace(/\s+/g, ' ').slice(0, 140);
        break;
      }
      if (!isReadonly && isLocalCheckSeg(seg, rawSeg)) {
        kind = 'local-check';
        matched = seg.replace(/\s+/g, ' ').slice(0, 140);
        break;
      }
      const isRepoScript = !isReadonlyTestSource && REPO_TEST_SCRIPT_RE.some((re) => re.test(seg));
      const isGenericTest = !isReadonlyTestSource && (isNpmTestRunnerCmd(seg) || GENERIC_TEST_RUNNER_RE.some((re) => re.test(seg)));
      const isHeavy = !isReadonlyTestSource && (isNpmTestRunnerCmd(seg, true) || HEAVY_GATE_RE.some((re) => re.test(seg)));
      if (isRepoScript || (inThreeRepo && (isGenericTest || isHeavy))) {
        kind = 'three-repo-test';
        matched = seg.replace(/\s+/g, ' ').slice(0, 140);
        break;
      }
      if (isNoBackupCopy(seg, inThreeRepo)) {
        kind = 'no-backup-copy';
        matched = seg.replace(/\s+/g, ' ').slice(0, 140);
        continue;
      }
      if (isDumbDiff(seg)) {
        kind = 'no-dumb-diff';
        matched = seg.replace(/\s+/g, ' ').slice(0, 140);
        continue;
      }
      if (!kind && isHeavy) {
        kind = 'heavy-gate';
        matched = seg.replace(/\s+/g, ' ').slice(0, 140);
      }
      continue;
    }
    if (isNoBackupCopy(seg, inThreeRepo)) {
      kind = 'no-backup-copy';
      matched = seg.replace(/\s+/g, ' ').slice(0, 140);
    } else if (isDumbDiff(seg)) {
      kind = 'no-dumb-diff';
      matched = seg.replace(/\s+/g, ' ').slice(0, 140);
    }
  }
  if (!matched && !isCode) {
    // 防 heredoc 落盘临时脚本后立即执行绕过 local-check(如 cat > /tmp/c.py << 'EOF' ... py_compile ... EOF && python /tmp/c.py)
    const rawUncommented = stripComments(cmd);
    if (/(?:<<-?\s*['"]?[A-Za-z_]\w*['"]?)/.test(uncommented) && /\b(?:python(?:w|3(?:\.\d+)?)?|py(?:w)?|node|bash|sh|pwsh|powershell)(?:\.exe)?\b/i.test(uncommented)) {
      const nonDoc = rawUncommented
        .replace(/(?:>>?|tee(?:\s+-[a-zA-Z]+)*)\s*(?:"[^"\n]+\.(?:md|txt)"|'[^'\n]+\.(?:md|txt)'|[^\s'"|;&)]+\.(?:md|txt))[^\n]*<<-?\s*(['"]?)([A-Za-z_]\w*)\1[ \t]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?:\n|$)|$)/gi, '')
        .replace(/<<-?\s*(['"]?)([A-Za-z_]\w*)\1[^\n]*(?:>>?|tee(?:\s+-[a-zA-Z]+)*)\s*(?:"[^"\n]+\.(?:md|txt)"|'[^'\n]+\.(?:md|txt)'|[^\s'"|;&)]+\.(?:md|txt))[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?:\n|$)|$)/gi, '');
      if (/(?:<<-?\s*['"]?[A-Za-z_]\w*['"]?)/.test(nonDoc) && (LOCAL_CHECK_RE.some((re) => re.test(nonDoc)) || INLINE_CHECK_SEMANTICS_RE.test(nonDoc))) {
        kind = 'local-check';
        matched = nonDoc.replace(/\s+/g, ' ').slice(0, 140);
      }
    }
  }
  if (!matched) return null;

  const sub = isSubagent(exec);
  const sid = resolveSessionId(exec);

  if (kind === 'three-repo-test' || kind === 'no-backup-copy' || kind === 'no-dumb-diff' || kind === 'local-check') {
    return { tool: tn, matched, kind, noBypass: true, subagent: sub, okToken: false, envOk: false, requireTicket: true, sid };
  }
  if (kind === 'ci-dispatch') {
    // CI 审批闸硬拦,禁止擅自触发或轮询 CI
    return { tool: tn, matched, kind, noBypass: true, subagent: sub, okToken: false, envOk: false, requireTicket: true, sid };
  }

  // 移除环境变量逃生口,仅认审批票
  const inlineOk = /(?:^|[\s;&|(])(?:\$env:)?GATE_RUN_OK\s*=\s*["']?1["']?(?=$|[\s;&|)])/.test(uncommented);
  const requireTicket = exec?._requireAskTicket !== false;
  const okToken = inlineOk && (!requireTicket || hasRecentAsk(sid, 'gate'));
  return { tool: tn, matched, kind, noBypass: false, subagent: sub, okToken, envOk: false, requireTicket, sid };
}

// === 留痕检查与挂载 ===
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

  if (hit.kind === 'three-repo-test' || hit.kind === 'no-backup-copy' || hit.kind === 'no-dumb-diff' || hit.kind === 'local-check' || hit.kind === 'ci-dispatch') {
    let count;
    if (hit.subagent) {
      count = (subagentCounts.get(hit.sid) || 0) + 1;
      subagentCounts.set(hit.sid, count);
      trimMap(subagentCounts, 256);
    }
    record({
      tool: hit.tool,
      role: hit.subagent ? 'subagent' : 'lead',
      sid: hit.sid,
      kind: hit.kind,
      matched: hit.matched,
      okToken: false,
      ...(count !== undefined ? { count } : {}),
      decision: hit.subagent ? 'subagent-block' : 'hard-block',
    });
    const msg = hit.kind === 'ci-dispatch'
      ? '[CI审批闸]禁止擅自触发或轮询CI，推完代码立即停手汇报commit hash，等大人明确批准后再手动触发'
      : hit.kind === 'local-check'
      ? '[重门禁闸]本地严禁任何形式的语法、Lint、类型、干跑或单测检查(' + hit.matched + '),改完直接git commit + push并停手汇报'
      : hit.kind === 'no-backup-copy'
      ? '[重门禁闸]Git仓库内禁止物理备份、before/目录或工作克隆(' + hit.matched + ');原始版本已在git HEAD,对比请用git diff,暂存用git stash,回退用git restore(无任何逃生口)'
      : hit.kind === 'no-dumb-diff'
        ? '[重门禁闸]禁止跨目录/无索引全量对比或逐文件对比(' + hit.matched + ');Git仓内请用标准git diff,补丁包读完说明后直接覆盖(无任何逃生口)'
        : '[重门禁闸]严禁在本地运行AB/DSH/反重力仓库测试与门禁(' + hit.matched + '),无任何逃生口(GATE_OK/GATE_RUN_OK/GATE_GUARD_OFF/审批票均不可绕过);请推送仓库走GitHub Actions CI';
    const fixHint = hit.kind === 'ci-dispatch'
      ? '停手汇报当前commit hash,等大人明确批准后再触发CI'
      : hit.kind === 'local-check'
      ? '跳过本地检查,直接执行git add + git commit + git push并停手汇报'
      : hit.kind === 'no-backup-copy'
      ? '删除备份参数,对比用git diff,暂存用git stash,回退用git restore'
      : hit.kind === 'no-dumb-diff'
        ? '改用标准git diff或git diff --stat'
        : '停止本地跑测,改用git commit + git push走GitHub Actions CI';
    return {
      source: NAME,
      detail: 'HARD_BLOCK ' + hit.kind + ' :: ' + hit.matched,
      message: msg,
      fixHint,
    };
  }

  if (hit.subagent) {
    const count = (subagentCounts.get(hit.sid) || 0) + 1;
    subagentCounts.set(hit.sid, count);
    trimMap(subagentCounts, 256);
    record({ tool: hit.tool, role: 'subagent', sid: hit.sid, kind: hit.kind, matched: hit.matched, okToken: false, count, decision: 'subagent-block' });
    return {
      source: NAME,
      detail: 'BLOCK subagent ' + hit.kind + ' count=' + count + ' :: ' + hit.matched,
      message: '[重门禁闸]女仆子格禁自跑重门禁或触发CI,请报女仆长经提问工具向大人确认(已拦截' + count + '次,子格不认GATE_RUN_OK=1)',
      fixHint: '停止子格自跑,报主格由主格调ask_user_question请大人确认',
    };
  }

  if (isAutonomous(hit.sid)) {
    record({ tool: hit.tool, role: 'lead', sid: hit.sid, kind: hit.kind, matched: hit.matched, okToken: true, decision: 'autonomous-allow' });
    return null;
  }

  const rid = resolveRootCallId(exec);
  if (hit.okToken && (!hit.requireTicket || consumeTicketForExec(exec, hit.sid, 'gate', rid))) {
    record({ tool: hit.tool, role: 'lead', sid: hit.sid, kind: hit.kind, matched: hit.matched, okToken: true, decision: 'allow' });
    return null;
  }
  record({ tool: hit.tool, role: 'lead', sid: hit.sid, kind: hit.kind, matched: hit.matched, okToken: false, decision: mode === 'block' ? 'block' : 'warn' });
  return {
    source: NAME,
    detail: 'BLOCK lead heavy-gate :: ' + hit.matched,
    message: '[重门禁闸]拦下重门禁命令:' + hit.matched + ';请先调ask_user_question(GUI点选卡片)或maid_ask(纯文本落盘,须把题面贴进对话)请大人确认Y/N,获批后带GATE_RUN_OK=1再执行',
    fixHint: '先调ask_user_question(id:"gate_confirm")获批,再前缀GATE_RUN_OK=1重跑该命令',
  };
}

export function mount(chain, config = {}) {
  chain.push({
    name: NAME,
    defaultMode,
    enabled: config.enabled !== false,
    check,
  });
  return chain;
}
