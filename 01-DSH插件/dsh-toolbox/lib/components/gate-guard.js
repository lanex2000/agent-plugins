/**
 * 做什么:components/gate-guard.js —— 重门禁硬闸与一次性提问审批票据库:禁绝AB/DSH/反重力本地测试与门禁(无逃生口)、CI手动触发须真审批票、重门禁主格审批核销并写jsonl留痕
 * 入口:NAME、defaultMode、SUBAGENT_BLOCK_LIMIT、markAskApproved、hasRecentAsk、consumeAskApproved、isSubagent、isWhitelisted、decide、check、mount、logDir、resetCounters、getSubagentCount
 * 判据:node --check;node test/gate-guard.cases.mjs末行CASES PASS;红=三仓本地测试漏拦/可绕过、CI无票放行、白名单误杀、子格逃生、裸填暗号放行或未留痕
 * 变更:2026-12-03(Gemini 4 Neon): 新建DSH重Gate硬闸
 * 2026-12-12: 票据缺失真实sid fail-closed;gate票一次性消费;isWhitelisted拒命令替换;_requireAskTicket默认true;移除子格超限fail-open;补yarn/bun
 * 2026-12-16: 彻底禁止AB/DSH/反重力三仓本地测试与门禁(无任何逃生口,忽略GATE_OK/GATE_RUN_OK/GATE_GUARD_OFF/审批票);新增no-backup-copy禁物理备份与工作克隆(无逃生口);新增gh workflow run/dispatches真审批票拦截;白名单保留node --check、python -m py_compile与gen-persona --write
 * 2026-12-17(Gemini 4 Neon): v10 P0-4——run_code接入extractRunCodeShellPayloads(支持反引号模板串)与stripCodeLiterals防文档字面量误拦;no-backup-copy豁免dsh-scratch/临时缓存并去除orig裸词误伤
 * ⚠ 踩过:主人开着完全权限时绝不可依赖宿主弹窗,必须由本闸在工具层硬拦并强制经提问工具确认
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bjTimestamp, dayStamp, resolveRootCallId } from '../../../_shared/core/obs-writer.mjs';
import { resolveSessionId } from '../../../_shared/core/session-id.mjs';
import { SHELL_TOOLS, commandSegments, extractRunCodeShellPayloads, stripCodeLiterals, stripComments, stripDocHeredoc, stripSafeQuoted, trimMap } from './shared.js';

export const NAME = 'gate-guard';
export const defaultMode = 'block';
export const SUBAGENT_BLOCK_LIMIT = 999;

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
  // 2026-12-17(Gemini 4 Neon): 补齐 AB 冒烟与自检脚本零绕过硬拦
  /(?:^|[\s"'`\\/])ab-smoke\.py\b/i,
  /(?:^|[\s"'`\\/])ab-cli\.py\b[^\n;&|]*\bselftest\b/i,
];

/** 通用测试/检查/lint运行器(命中三仓路径、cwd或dsh-scratch时硬拦且无逃生口) */
const GENERIC_TEST_RUNNER_RE = [
  /(?:^|[\s"'`\\/])pytest(?:\.exe)?\b(?!\.(?:config\.)?(?:ini|cfg|toml|json|js|cjs|mjs|ts|yml|yaml)\b)|\b(?:python(?:3)?|py)(?:\.exe)?\s+(?:-\S+\s+)*-m\s+pytest\b/i,
  /(?:^|[\s"'`\\/])unittest\b|\b(?:python(?:3)?|py)(?:\.exe)?\s+(?:-\S+\s+)*-m\s+unittest\b/i,
  /\b(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?(?:\s+--?[a-zA-Z0-9_-]+(?:=(?:"[^"]*"|'[^']*'|\S+)|\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+))?)*\s+(?:run\s+)?(?:test|tst|t|check)\b/i,
  /(?:^|[\s"'`\\/])vitest(?:\.cmd|\.exe)?\b(?!\.(?:config\.)?(?:ini|cfg|toml|json|js|cjs|mjs|ts|yml|yaml)\b)/i,
  /(?:^|[\s"'`\\/])jest(?:\.cmd|\.exe)?\b(?!\.(?:config\.)?(?:ini|cfg|toml|json|js|cjs|mjs|ts|yml|yaml)\b)/i,
  /\bnode(?:\.exe)?\s+(?:[^\n;&|]*\s)?--test\b/i,
  /(?:^|[\s"'`\\/])eslint(?:\.cmd|\.exe)?\b(?!\.(?:config\.)?(?:ini|cfg|toml|json|js|cjs|mjs|ts|yml|yaml)\b)/i,
];

/** 纯 git 版本控制/只读子命令段(不含命令替换时跳过测试与门禁规则,防 git add/diff/log 自锁) */
const SAFE_GIT_SUBCMD_RE = /^\s*(?:[^\s;&|]*[\\/])?git(?:\.exe)?\s+(?:(?:(?:-C|-c|--git-dir|--work-tree)(?:=(?:"[^"]*"|'[^']*'|\S+)|\s+(?:"[^"]*"|'[^']*'|\S+))|--no-pager|--paginate|-p|--bare|--literal-pathspecs|--no-optional-locks)\s+)*(?:add|diff|log|show|status|restore|rm|mv|blame|checkout|reset|stage)\b/i;

/** 禁止非 diff 的物理备份与工作克隆(no-backup-copy,无任何逃生口) */
const BACKUP_WRITE_CMD_RE = /^\s*(?:[^\s;&|]*[\\/])?(?:Copy-Item|cpi|cp|Move-Item|mv|robocopy|xcopy|New-Item|ni|mkdir|md|Out-File|Set-Content|sc)\b/i;
const BACKUP_COPY_CMD_RE = /^\s*(?:[^\s;&|]*[\\/])?(?:Copy-Item|cpi|cp|robocopy|xcopy)\b/i;
const BACKUP_DEL_CMD_RE = /^\s*(?:[^\s;&|]*[\\/])?(?:Remove-Item|ri|rm|rmdir|rd|del|erase)\b/i;
// 2026-12-17(Gemini 4 Neon): 移除裸词 orig 避免误伤 origin/original 等普通文件名(.orig 后缀仍由 BACKUP_EXT_RE 拦截)
const BACKUP_DIR_RE = /(?:^|[\\/\s"'])(?:before|backup|backups|bak|工作克隆)(?:[\\/\s"']|$)/i;
const BACKUP_EXT_RE = /(?:\.bak|\.backup|\.orig|\.old|_bak|-backup)(?:["'\s]|$)/i;
const SCRATCH_DIR_RE = /(?:^|[\\/\s"'`])dsh-scratch(?:[\\/\s"'`]|$)/i;
const RECURSIVE_COPY_FLAG_RE = /(?:^|\s)(?:-Recurse|-[a-zA-Z]*[rRa][a-zA-Z]*|\/E|\/MIR|\/S)(?=\s|$)/i;
const GIT_SHOW_BACKUP_RE = /^\s*(?:[^\s;&|]*[\\/])?git(?:\.exe)?\s+(?:(?:(?:-C|-c|--git-dir|--work-tree)(?:=(?:"[^"]*"|'[^']*'|\S+)|\s+(?:"[^"]*"|'[^']*'|\S+))|--no-pager)\s+)*show\b[^\n;&|]*>>?\s*(?:"[^"]*(?:before|backup|backups|bak|工作克隆|\.bak|\.backup|\.orig|\.old|_bak|-backup)[^"]*"|'[^']*(?:before|backup|backups|bak|工作克隆|\.bak|\.backup|\.orig|\.old|_bak|-backup)[^']*'|[^\s;&|]*(?:before|backup|backups|bak|工作克隆|\.bak|\.backup|\.orig|\.old|_bak|-backup)[^\s;&|]*)/i;
const GIT_CLONE_RE = /^\s*(?:[^\s;&|]*[\\/])?git(?:\.exe)?\s+(?:(?:(?:-C|-c|--git-dir|--work-tree)(?:=(?:"[^"]*"|'[^']*'|\S+)|\s+(?:"[^"]*"|'[^']*'|\S+))|--no-pager)\s+)*clone\b/i;
const REMOTE_CLONE_URL_RE = /(?:https?:\/\/|ssh:\/\/|git:\/\/|git@)/i;

function stripLeadingEnv(seg) {
  return String(seg || '').trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, '');
}

/** 2026-12-17(Gemini 4 Neon): 判定递归拷贝命令的源路径是否全部位于 dsh-scratch 内 */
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
  // 2026-12-20: dsh-scratch 非 Git 临时目录本就不备份, 不触发 no-backup-copy; 仅对真实三仓 cwd 仍拦
  if (SCRATCH_DIR_RE.test(s) && !inThreeRepo) return false;
  if (GIT_CLONE_RE.test(s) && !REMOTE_CLONE_URL_RE.test(s)) return true;
  // 2026-12-17(Gemini 4 Neon): GIT_SHOW_BACKUP_RE 先于 dsh-scratch 豁免,防止 git show 导出备份绕过
  if (GIT_SHOW_BACKUP_RE.test(s)) return true;
  const hasScratch = SCRATCH_DIR_RE.test(s);
  const copiesThreeRepo = THREE_REPO_ONLY_RE.test(s);
  const isRecursiveCopy = BACKUP_COPY_CMD_RE.test(s) && RECURSIVE_COPY_FLAG_RE.test(s);
  // 2026-12-17(Gemini 4 Neon): 三仓内递归拷贝到 dsh-scratch 仅在源路径也在 dsh-scratch 内时豁免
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

/** 远端CI手动触发命令(禁止GATE_OK/GATE_RUN_OK绕过,必须持真实审批票一次性核销) */
const CI_DISPATCH_RE = [
  /(?:^|[\s"'`\\/])gh(?:\.exe)?\s+workflow\s+run\b/i,
  /(?:^|[\s"'`\\/])gh(?:\.exe)?\s+api\b[^\n;&|]*\/actions\/workflows\/[^\s"'`;&|]+\/dispatches\b/i,
];

/** 重门禁命中正则:命中总门禁/plugin-lint/textlint/包管理器check即归重门禁 */
const HEAVY_GATE_RE = [
  /(?:^|[\s"'`\\/])(?:_gates[\\/])?run-gates\.(?:mjs|py)\b/i,
  /(?:^|[\s"'`\\/])run-all-gates\.py\b/i,
  /(?:^|[\s"'`\\/])plugin-lint\.mjs\b/i,
  /(?:^|[\s"'`\\/])textlint\.mjs\b/i,
  /\b(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?(?:\s+--\S+(?:\s+\S+)?)*\s+(?:run\s+)?check\b/i,
];

/** 放行白名单:单文件node --check、python -m py_compile、gen-persona.mjs --write */
const WHITELIST_RE = [
  /^\s*(?:[^\s;&|]*[\\/])?node(?:\.exe)?\s+--check\s+(?:"[^"]+"|'[^']+'|\S+)\s*$/i,
  /^\s*(?:[^\s;&|]*[\\/])?(?:python(?:3)?|py)(?:\.exe)?(?:\s+-(?:X\s+utf8|u|B|E|I|O|s|3))*\s+-m\s+py_compile\s+(?:"[^"]+"|'[^']+'|\S+)\s*$/i,
  /^\s*(?:[^\s;&|]*[\\/])?node(?:\.exe)?\s+(?:"[^"]*gen-persona\.mjs"|'[^']*gen-persona\.mjs'|[^\s;&|]*gen-persona\.mjs)\s+--write\s*$/i,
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

/** 2026-12-17(Gemini 4 Neon): 委托 shared.extractRunCodeShellPayloads 还原 run_code/code 子进程与 tools.bash 虚拟命令段(支持反引号模板串) */
function extractChildProcSegments(code) {
  return extractRunCodeShellPayloads(code);
}

/** 2026-12-20: 放行对 test/*.cases.mjs 等测试脚本的只读查看(read/Get-Content/git grep/Select-String), 只拦真正执行测试的命令 */
// 2026-12-20: 修双反斜杠 bug(git(?:\\.exe)?\\s+ 匹配不到 git grep)
const READONLY_VIEW_RE = /^\s*(?:[^\s;&|]*[\\/])?(?:read|Get-Content|gc|cat|type|more|head|tail|Get-ChildItem|gci|dir|ls|Select-String|sls|rg|grep|git(?:\.exe)?\s+(?:grep|show|ls-files|diff|log))\b/i;
const TEST_EXEC_CMD_RE = /(?:^|[\s;&|])(?:node(?:\.exe)?|npm(?:\.cmd)?|pnpm(?:\.cmd)?|yarn(?:\.cmd)?|bun(?:\.exe)?|vitest(?:\.cmd)?|jest(?:\.cmd)?|pytest(?:\.exe)?|python(?:3)?(?:\.exe)?|py(?:\.exe)?|bash(?:\.exe)?|sh|pwsh(?:\.exe)?|powershell(?:\.exe)?|npx(?:\.cmd)?|deno)\b/i;
function isReadonlyTestView(seg) {
  const s = stripLeadingEnv(seg);
  return READONLY_VIEW_RE.test(s) && !TEST_EXEC_CMD_RE.test(s);
}

/** 2026-12-20: gemini7 本地零检查总闸 + CI 审批闸 */
const LOCAL_CHECK_RE = [
  /\bnode(?:\.exe)?\s+(?:--check|-c)\b/i,
  /\bpython(?:3)?(?:\.exe)?\s+-m\s+(?:py_compile|compileall|ast)\b/i,
  /\b(?:eslint|tsc|ruff|flake8|pylint|mypy|pyright)\b/i,
  /\bprettier\s+--check\b/i,
  /\bbiome\s+check\b/i,
];
function isLocalCheckSeg(seg) {
  if (LOCAL_CHECK_RE.some((re) => re.test(seg))) return true;
  if (/\b(?:node|python(?:3)?|py)(?:\.exe)?\s+(?:-[ep]|--eval|--print)\b/i.test(seg) && /import|require|compile/.test(seg)) return true;
  if (/\bgh(?:\.exe)?\s+workflow\s+run\b|\/dispatches\b/i.test(seg)) return true;
  return false;
}

/** 纯判定(无副作用):返回null或{tool,matched,kind,noBypass,subagent,okToken,envOk,requireTicket,sid} */
export function decide(exec) {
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
  const segs = (tn === 'run_code' || tn === 'code')
    ? [...commandSegments(stripSafeQuoted(stripCodeLiterals(uncommented))), ...extractChildProcSegments(uncommented)]
    : commandSegments(scan);
  for (const seg of segs) {
    if (isWhitelisted(seg)) continue;
    const isSafeGit = !/\$\(|`/.test(seg) && SAFE_GIT_SUBCMD_RE.test(stripLeadingEnv(seg));
    if (!isSafeGit) {
      if (isLocalCheckSeg(seg)) {
        kind = 'local-check';
        matched = seg.replace(/\s+/g, ' ').slice(0, 140);
        break;
      }
      const isReadonly = isReadonlyTestView(seg);
      const isRepoScript = !isReadonly && REPO_TEST_SCRIPT_RE.some((re) => re.test(seg));
      const isGenericTest = !isReadonly && GENERIC_TEST_RUNNER_RE.some((re) => re.test(seg));
      const isHeavy = !isReadonly && HEAVY_GATE_RE.some((re) => re.test(seg));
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
      if (kind !== 'no-backup-copy' && kind !== 'no-dumb-diff' && kind !== 'ci-dispatch' && CI_DISPATCH_RE.some((re) => re.test(seg))) {
        kind = 'ci-dispatch';
        matched = seg.replace(/\s+/g, ' ').slice(0, 140);
      } else if (!kind && isHeavy) {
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
  if (!matched) return null;

  const sub = isSubagent(exec);
  const sid = resolveSessionId(exec);

  if (kind === 'three-repo-test' || kind === 'no-backup-copy' || kind === 'no-dumb-diff' || kind === 'local-check') {
    return { tool: tn, matched, kind, noBypass: true, subagent: sub, okToken: false, envOk: false, requireTicket: true, sid };
  }
  if (kind === 'ci-dispatch') {
    // 2026-12-20: gemini7 CI 审批闸, 禁止擅自触发 CI
    return { tool: tn, matched, kind, noBypass: true, subagent: sub, okToken: false, envOk: false, requireTicket: true, sid };
  }

  // 2026-12-20: P2-0.1 去掉环境变量逃生口, 只认审批票
  const envOk = false;
  const inlineOk = /(?:^|[\s;&|(])(?:\$env:)?GATE_RUN_OK\s*=\s*["']?1["']?(?=$|[\s;&|)])/.test(uncommented);
  const requireTicket = exec?._requireAskTicket !== false;
  const okToken = envOk || (inlineOk && (!requireTicket || hasRecentAsk(sid, 'gate')));
  return { tool: tn, matched, kind, noBypass: false, subagent: sub, okToken, envOk, requireTicket, sid };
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
      ? '[CI审批闸] 禁止擅自触发 CI，推完代码立即停手汇报 commit hash，等大人明确批准后再手动触发'
      : hit.kind === 'local-check'
      ? '[重门禁闸] 本地严禁任何形式的语法、Lint、类型、干跑或单测检查(' + hit.matched + '),改完直接 git commit + push 并停手汇报。'
      : hit.kind === 'no-backup-copy'
      ? '[重门禁闸]Git 仓库内禁止物理备份、before/ 目录或工作克隆(' + hit.matched + ');原始版本已在 git HEAD,对比请用 git diff,暂存用 git stash,回退用 git restore(无任何逃生口)'
      : hit.kind === 'no-dumb-diff'
        ? '[重门禁闸]禁止跨目录/无索引全量对比或逐文件对比(' + hit.matched + ');Git 仓内请用标准 git diff,补丁包读完说明后直接覆盖(无任何逃生口)'
        : '[重门禁闸]严禁在本地运行 AB/DSH/反重力 仓库测试与门禁(' + hit.matched + '),无任何逃生口(GATE_OK/GATE_RUN_OK/GATE_GUARD_OFF/审批票均不可绕过);请推送仓库走 GitHub Actions CI';
    return {
      source: NAME,
      detail: 'HARD_BLOCK ' + hit.kind + ' :: ' + hit.matched,
      message: msg,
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
    };
  }

  if (hit.kind === 'ci-dispatch') {
    if (consumeAskApproved(hit.sid, 'gate', Date.now(), resolveRootCallId(exec))) {
      record({ tool: hit.tool, role: 'lead', sid: hit.sid, kind: hit.kind, matched: hit.matched, okToken: true, decision: 'allow' });
      return null;
    }
    record({ tool: hit.tool, role: 'lead', sid: hit.sid, kind: hit.kind, matched: hit.matched, okToken: false, decision: mode === 'block' ? 'block' : 'warn' });
    return {
      source: NAME,
      detail: 'BLOCK lead ci-dispatch :: ' + hit.matched,
      message: '[重门禁闸]拦下CI手动触发命令:' + hit.matched + ';不得以GATE_OK=1/GATE_RUN_OK=1绕过,请先调ask_user_question或maid_ask请大人确认Y/N,持真实审批票后再执行',
    };
  }

  if (hit.okToken && (hit.envOk || !hit.requireTicket || consumeAskApproved(hit.sid, 'gate', Date.now(), resolveRootCallId(exec)))) {
    record({ tool: hit.tool, role: 'lead', sid: hit.sid, kind: hit.kind, matched: hit.matched, okToken: true, decision: 'allow' });
    return null;
  }
  record({ tool: hit.tool, role: 'lead', sid: hit.sid, kind: hit.kind, matched: hit.matched, okToken: false, decision: mode === 'block' ? 'block' : 'warn' });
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
    enabled: config.enabled !== false,
    check,
  });
  return chain;
}
