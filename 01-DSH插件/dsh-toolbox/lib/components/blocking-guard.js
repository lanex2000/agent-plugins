/**
 * 做什么:components/blocking-guard.js —— 长等待闸:禁前台干睡(>=3s或单独成句>=1s)、sleep>=60s、长定时器、死循环等待及cmd /k与pwsh编码载荷,豁免后台作业(run_in_background:true),须经提问工具一次性审批放行
 * 入口:NAME、defaultMode、decide、check、mount
 * 判据:node --check;node test/guards.cases.mjs全PASS;红=该拦未拦、无票绕过或后台作业误拦
 * 变更:2026-11-25建(实测长sleep与循环下载卡死会话)
 * 2026-12-12(Gemini 4 Neon): 改为一次性提问票;补多参sleep求和、无/t timeout、cat -Wait与Python while True+sleep
 * 2026-12-14(Gemini 4 Neon): for里做下载改为解析for循环体后再判定;深度扫描跳过引号字面量防截断漏拦
 * 2026-12-16(Gemini 4 Neon): 抽出extractLoopBodies,封堵for/while/forEach循环内同步子进程并收紧timeout<=30000字面量正则(兼容方括号属性调用)
 * 2026-12-17(Gemini 4 Neon): check()补传resolveRootCallId保证PTC同根调用幂等
 * 2026-12-20(Gemini 4 Neon): 禁前台干睡(>=3s或单独成句>=1s,含run_code内setTimeout>=3s,放行GNU timeout <n> <cmd>);拦cmd /k与pwsh -EncodedCommand;豁免run_in_background:true与localhost/127.0.0.1循环探活
 * ⚠ 踩过:wait-agent-guard曾对sleep>1s一刀切导致互锁,现前台干睡统一由本闸管控(>=3s或单独成句>=1s),定时长等待阈值>=60s
 */
import { resolveRootCallId } from '../../../_shared/core/obs-writer.mjs';
import { resolveSessionId } from '../../../_shared/core/session-id.mjs';
import * as gateGuard from './gate-guard.js';
import { COMMAND_TOOLS, SHELL_TOOLS, commandSegments, stripCodeLiterals, stripComments, stripSafeQuoted } from './shared.js';

// === 常量与时长换算 ===
export const NAME = 'blocking-guard';
export const defaultMode = 'block';

const SHELL_ONLY = new Set([...COMMAND_TOOLS, 'ops_run_background']);
const LIMIT_MS = 60000;
const LIMIT_S = 60;
const SHORT_POLL_MS = 500;

/** 时长换算:数字加单位(s/m/h/d/ms)换毫秒,无单位按秒 */
function msOf(num, unit) {
  const n = Number(num);
  if (!Number.isFinite(n)) return 0;
  const u = String(unit || '').toLowerCase();
  if (u === 'd') return n * 86400000;
  if (u === 'h') return n * 3600000;
  if (u === 'm') return n * 60000;
  if (u === 'ms') return n;
  return n * 1000;
}

/** 判while/for内等待是否属于<=500ms的短周期轮询 */
function isShortPollLoop(t) {
  const msHits = [...t.matchAll(/(?:setTimeout\s*\([^,]{0,120},\s*(\d+)\s*\)|-\s*(?:Milliseconds|ms)\s+(\d+))/gi)]
    .map((m) => Number(m[1] || m[2]));
  const secHits = [...t.matchAll(/(?:^|[\s;&|('".])(?:sleep|Start-Sleep(?:\s+-Seconds)?)\s*\(?\s*(0?\.\d+|\d+(?:\.\d+)?)\b/gi)]
    .map((m) => Number(m[1]) * 1000);
  const all = msHits.concat(secHits).filter((n) => Number.isFinite(n) && n > 0);
  return all.length > 0 && all.every((n) => n <= SHORT_POLL_MS);
}

/** 计算单条sleep/Start-Sleep语句总等待毫秒(支持GNU多参求和如sleep 30 30;兼容整段或纯参数串) */
function sleepSegmentMs(seg) {
  const cleaned = String(seg || '').replace(/^\s*(?:[^\s;&|]*[\\/])?(?:sleep|Start-Sleep)(?:\.exe)?\b/i, '');
  const isMsFlag = /-\s*(?:Milliseconds|ms)\b/i.test(cleaned);
  const tokens = cleaned.replace(/[()'"`]/g, ' ').trim().split(/\s+/).filter(Boolean);
  let totalMs = 0;
  for (const tok of tokens) {
    if (/^-/.test(tok)) continue;
    const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/i.exec(tok);
    if (!m) break;
    totalMs += msOf(m[1], m[2] || (isMsFlag ? 'ms' : 's'));
  }
  return totalMs;
}

// 仅匹配 Windows timeout(/t / /nobreak / 负数 / 后无子命令),放行 GNU timeout <n> <cmd>
const WIN_TIMEOUT_SOURCE = '(?:^|[\\s;&|(`"\'])timeout(?:\\.exe)?\\s+(?:(?:\\/[a-z]+\\s+)*\\/t\\s+(-?\\d+)|(?:\\/[a-z]+\\s+)+(-?\\d+)|(-1)(?=\\s|$|[;&|)])|(\\d+)(?=\\s*(?:$|[;&|)\\n])))';
const WIN_TIMEOUT_RE = new RegExp(WIN_TIMEOUT_SOURCE, 'gi');

/** 按已脱引号的命令段累加前台等待毫秒数(含多段sleep求和/Thread.Sleep/ping双向顺序/choice/Wait-Event/time.sleep/setTimeout;放行 GNU timeout <n> <cmd>) */
function foregroundSleepMs(clean) {
  let totalMs = 0;
  for (const seg of commandSegments(clean)) {
    let m;
    const sleepRe = /(?:^|[\s;&|('"])(?:sleep|Start-Sleep)(?:\.exe)?\b([^|;&\n]*)/gi;
    while ((m = sleepRe.exec(seg))) {
      totalMs += sleepSegmentMs(m[1] || '');
    }
    const pySleepRe = /\b(?:time|asyncio)\s*\.\s*sleep\s*\(\s*(\d+(?:\.\d+)?)\s*\)/gi;
    while ((m = pySleepRe.exec(seg))) {
      totalMs += Number(m[1]) * 1000;
    }
    totalMs += maxJsTimerDelayMs(seg);
    WIN_TIMEOUT_RE.lastIndex = 0;
    while ((m = WIN_TIMEOUT_RE.exec(seg))) {
      const sec = Number(m[1] ?? m[2] ?? m[3] ?? m[4]);
      totalMs += sec < 0 ? LIMIT_MS : sec * 1000;
    }
    const threadRe = /(?:^|[\s;&|(])\[(?:System\.)?Threading\.Thread\]::Sleep\(\s*(\d+)\s*\)/gi;
    while ((m = threadRe.exec(seg))) {
      totalMs += Number(m[1]);
    }
    const pingRe = /(?:^|[\s;&|(])ping(?:\.exe)?\b[^\n;&|]*(?:\s-n\s+(\d+)\b[^\n;&|]*(?:127\.0\.0\.1|localhost|::1)\b|(?:127\.0\.0\.1|localhost|::1)\b[^\n;&|]*\s-n\s+(\d+)\b)/gi;
    while ((m = pingRe.exec(seg))) {
      const n = Number(m[1] || m[2]);
      if (n >= 4) totalMs += (n - 1) * 1000;
    }
    const choiceRe = /(?:^|[\s;&|(])choice(?:\.exe)?\b[^\n;&|]*\s\/t\s+(\d+)\b/gi;
    while ((m = choiceRe.exec(seg))) {
      totalMs += Number(m[1]) * 1000;
    }
    const waitEventRe = /(?:^|[\s;&|(])Wait-Event\b[^\n;&|]*\s-Timeout\s+(\d+)\b/gi;
    while ((m = waitEventRe.exec(seg))) {
      totalMs += Number(m[1]) * 1000;
    }
  }
  return totalMs;
}

// === 循环体与同步子进程 ===
/** 跳过引号字面量(支持反斜杠转义;单双引号遇裸换行按未闭合截止,模板串可跨行),返回字面量之后的下标 */
function skipQuotedLiteral(s, i) {
  const q = s[i];
  let j = i + 1;
  while (j < s.length) {
    if (s[j] === '\\') { j += 2; continue; }
    if (s[j] === q) return j + 1;
    if ((q === '"' || q === "'") && s[j] === '\n') return j;
    j += 1;
  }
  return j;
}

/** 从开括号后的下标起扫描至配对闭括号之后(跳过引号字面量),返回 { end, closed } */
function findMatchingParenEnd(t, startIdx) {
  let i = startIdx;
  let depth = 1;
  while (i < t.length && depth > 0) {
    const c = t[i];
    if (c === '"' || c === "'" || c === '`') { i = skipQuotedLiteral(t, i); continue; }
    if (c === '(') depth += 1;
    else if (c === ')') depth -= 1;
    i += 1;
  }
  return { end: i, closed: depth === 0 };
}

/** 按顶层逗号拆分参数列表(跳过嵌套括号/花括号/方括号与引号字面量) */
function splitTopLevelArgs(s) {
  const args = [];
  let start = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (c === '"' || c === "'" || c === '`') { i = skipQuotedLiteral(s, i) - 1; continue; }
    if (c === '(') paren += 1;
    else if (c === ')') paren = Math.max(0, paren - 1);
    else if (c === '{') brace += 1;
    else if (c === '}') brace = Math.max(0, brace - 1);
    else if (c === '[') bracket += 1;
    else if (c === ']') bracket = Math.max(0, bracket - 1);
    else if (c === ',' && paren === 0 && brace === 0 && bracket === 0) {
      args.push(s.slice(start, i));
      start = i + 1;
    }
  }
  args.push(s.slice(start));
  return args;
}

/** 解析文本中所有 setTimeout/setInterval 的最大延时毫秒(支持长回调、多参、数字分隔符与尾随注释) */
function maxJsTimerDelayMs(text) {
  const re = /\bset(?:Timeout|Interval)\s*\(/g;
  let maxMs = 0;
  let m;
  while ((m = re.exec(text))) {
    const bodyStart = m.index + m[0].length;
    const matched = findMatchingParenEnd(text, bodyStart);
    const inner = matched.closed ? text.slice(bodyStart, matched.end - 1) : text.slice(bodyStart, bodyStart + 240);
    const args = splitTopLevelArgs(inner);
    if (args.length < 2) continue;
    const delayArg = args[1]
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '')
      .trim();
    const dm = /^(\d[\d_]*)$/.exec(delayArg);
    if (dm) maxMs = Math.max(maxMs, Number(dm[1].replace(/_/g, '')));
  }
  return maxMs;
}

/** 提取循环体(跳过引号字面量防字符串里的括号/花括号截断) */
function extractLoopBodies(t, re) {
  const bodies = [];
  let m;
  while ((m = re.exec(t))) {
    const { end, closed } = findMatchingParenEnd(t, m.index + m[0].length);
    if (!closed) continue;
    let j = end;
    while (j < t.length && /\s/.test(t[j])) j += 1;
    if (t[j] === '{') {
      let d = 0;
      let k = j;
      while (k < t.length) {
        const c = t[k];
        if (c === '"' || c === "'" || c === '`') { k = skipQuotedLiteral(t, k); continue; }
        if (c === '{') d += 1;
        else if (c === '}') { d -= 1; if (d === 0) { k += 1; break; } }
        k += 1;
      }
      bodies.push(t.slice(j, k));
    } else {
      let k = j;
      while (k < t.length && t[k] !== ';' && t[k] !== '\n') {
        if (t[k] === '"' || t[k] === "'" || t[k] === '`') { k = skipQuotedLiteral(t, k); continue; }
        k += 1;
      }
      bodies.push(t.slice(j, k));
    }
  }
  return bodies;
}

/** 提取 .forEach(...) 回调参数体(跳过引号字面量) */
function extractForEachBodies(t) {
  const re = /\.forEach\s*\(/g;
  const bodies = [];
  let m;
  while ((m = re.exec(t))) {
    const start = m.index + m[0].length;
    const { end, closed } = findMatchingParenEnd(t, start);
    bodies.push(t.slice(start, closed ? end - 1 : end));
  }
  return bodies;
}

function loopBodyHasLongWait(t) {
  for (const body of extractLoopBodies(t, /\b(?:while|for)\s*\(/g)) {
    if (/(await\s+new\s+Promise|setTimeout|setInterval|Start-Sleep|sleep)/i.test(body) && !isShortPollLoop(body)) {
      return true;
    }
  }
  return false;
}

const LOOPBACK_URL_RE = /https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|['"`\s)]|$)/i;
const EXTERNAL_URL_RE = /https?:\/\/(?!(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|['"`\s)]|$))/i;

function forLoopHasDownload(t) {
  for (const body of extractLoopBodies(t, /\bfor\s*\(/g)) {
    if (!/(https?\.(get|request)|curl\.exe|Invoke-WebRequest|Start-BitsTransfer)/i.test(body)) continue;
    // 放行纯本地回环端口探活(如 http://127.0.0.1:6185/ 健康检查),仍拦外部下载或落盘写入
    if (LOOPBACK_URL_RE.test(body) && !EXTERNAL_URL_RE.test(body) && !/(?:Start-BitsTransfer|DownloadFile|-OutFile\b)/i.test(body)) continue;
    return true;
  }
  return false;
}

/** run_code内同步子进程(spawnSync/execFileSync/execSync,含方括号属性调用)禁止在循环内串行调,且单次必须显式设置timeout<=30000字面量 */
const SYNC_PROC_MAX_MS = 30000;
const SYNC_PROC_NAMES = 'spawnSync|execFileSync|execSync';
const SYNC_PROC_CALL_SOURCE = '(?:\\b(?:' + SYNC_PROC_NAMES + ')|\\[\\s*[\'\"`](?:' + SYNC_PROC_NAMES + ')[\'\"`]\\s*\\])\\s*\\(';
const SYNC_PROC_TEST_RE = new RegExp(SYNC_PROC_CALL_SOURCE);
const SYNC_PROC_CALL_RE = new RegExp(SYNC_PROC_CALL_SOURCE, 'g');

function loopBodyHasSyncChildProcess(t) {
  const bodies = extractLoopBodies(t, /\b(?:while|for)\s*\(/g).concat(extractForEachBodies(t));
  for (const body of bodies) {
    if (SYNC_PROC_TEST_RE.test(body)) {
      return { why: '循环内串行调用同步子进程', syncProcLoop: true };
    }
  }
  return null;
}

function checkSyncChildProcessTimeout(t) {
  SYNC_PROC_CALL_RE.lastIndex = 0;
  let m;
  while ((m = SYNC_PROC_CALL_RE.exec(t))) {
    const start = m.index + m[0].length;
    const { end, closed } = findMatchingParenEnd(t, start);
    const argsText = t.slice(start, closed ? end - 1 : end);
    const tm = /\btimeout\s*:\s*(\d+)\s*(?=[,}])/.exec(argsText);
    const ms = tm ? Number(tm[1]) : NaN;
    if (!Number.isFinite(ms) || ms <= 0 || ms > SYNC_PROC_MAX_MS) {
      return {
        why: tm ? ('同步子进程timeout=' + ms + 'ms超限(>30000ms)') : '同步子进程未设置timeout或非字面量',
        syncProc: true,
      };
    }
  }
  return null;
}

// === 核心阻断判定 ===
function timedHit(t, isShell = true) {
  const sleepRe = /(?:(?:^|[\s;&|('"])(sleep|Start-Sleep)\b|\.\s*(sleep)\s*(?=\())([^|;&\n]*)/gi;
  let m;
  while ((m = sleepRe.exec(t))) {
    const totalMs = sleepSegmentMs(m[3] || '');
    if (totalMs >= LIMIT_MS) {
      const label = totalMs % 1000 === 0 ? (totalMs / 1000) + '秒' : totalMs + '毫秒';
      return { why: 'sleep ' + label };
    }
  }
  WIN_TIMEOUT_RE.lastIndex = 0;
  while ((m = WIN_TIMEOUT_RE.exec(t))) {
    const sec = Number(m[1] ?? m[2] ?? m[3] ?? m[4]);
    if (sec < 0 || sec >= LIMIT_S) return { why: 'timeout ' + sec + '秒' };
  }
  if (/(?:^|[;&|\n]\s*)(?:Get-Content|gc|cat|type)\b[^\n;&|]*\s-Wait\b/i.test(t)) {
    return { why: 'Get-Content/cat -Wait持续阻塞' };
  }
  if (/(?:^|[;&|\n]\s*)tail\b[^\n;&|]*(?:\s-[a-zA-Z]*[fF]\b|\s--follow(?:=\S+)?\b)/i.test(t)) {
    return { why: 'tail持续追踪阻塞' };
  }
  if (isShell && /(?:^|[;&|\n]\s*)wait\b/i.test(t)) {
    return { why: '裸wait阻塞等待' };
  }
  const maxTimerMs = maxJsTimerDelayMs(t);
  if (maxTimerMs >= LIMIT_MS) return { why: '定时器 ' + maxTimerMs + '毫秒' };
  if (isShell && /(?:^|[\s;&|])while\s+(?:true\b|:|\[\s*1\s*\]|\(\s*\$true\s*\))/i.test(t) && !isShortPollLoop(t)) {
    return { why: 'while true死循环等待' };
  }
  if (/\bwhile\s+True\s*:/i.test(t) && /(?:time\.|asyncio\.)?sleep\s*\(/i.test(t) && !isShortPollLoop(t)) {
    return { why: 'Python while True循环带等待' };
  }
  if (loopBodyHasLongWait(t)) {
    return { why: '循环里带长等待' };
  }
  if (forLoopHasDownload(t)) return { why: 'for里做下载' };
  return null;
}

function findHit(exec) {
  if (!exec || typeof exec !== 'object') return null;
  const name = exec._tool;
  if (!SHELL_TOOLS.has(name)) return null;
  // 后台作业(run_in_background:true)本就非阻塞,豁免长等待闸,防按规走后台反被硬拦
  const a = exec && exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
  if (a.run_in_background === true || a.runInBackground === true || a.background === true) return null;
  const text = exec._cmd;
  if (!text) return null;
  const clean = stripSafeQuoted(stripComments(text));
  // 拦 cmd /k 交互壳(会挂死前台)与 pwsh -EncodedCommand 编码载荷
  if (/(?:^|[\s;&|(])(?:"(?:[^"\n]*[\\/])?cmd(?:\.exe)?"|'(?:[^'\n]*[\\/])?cmd(?:\.exe)?'|(?:[^\s;&|("']*[\\/])?cmd(?:\.exe)?)\s+(?:\/\S+\s+)*\/k(?=\s|$)/i.test(clean)) {
    return { reason: 'cmd /k 交互壳会挂死前台执行,请改用 cmd /c', sample: text.replace(/\s+/g, ' ').slice(0, 90) };
  }
  if (/(?:^|[\s;&|(])(?:"(?:[^"\n]*[\\/])?(?:pwsh|powershell)(?:\.exe)?"|'(?:[^'\n]*[\\/])?(?:pwsh|powershell)(?:\.exe)?'|(?:[^\s;&|("']*[\\/])?(?:pwsh|powershell)(?:\.exe)?)\s+(?:[^\n;&|]*\s)?-(?:e|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)\b/i.test(clean)) {
    return { reason: 'PowerShell -EncodedCommand 编码载荷不可审计且易绕闸,请改为明文命令', sample: text.replace(/\s+/g, ' ').slice(0, 90) };
  }
  // 无条件禁前台干睡(先过 stripComments+stripSafeQuoted 防误杀 commit/echo 文案; >=3s 或 >=1s单独成句硬拦)
  if (name !== 'run_code' && name !== 'code') {
    const waitMs = foregroundSleepMs(clean);
    if (waitMs > 0) {
      const alone = commandSegments(clean).length <= 1;
      if (waitMs >= 3000 || (alone && waitMs >= 1000)) {
        return { reason: '前台等待禁止(>=3s或单独成句), 禁止原地干睡等CI或后台结果', pollWait: true, sample: text.replace(/\s+/g, ' ').slice(0, 90) };
      }
    }
  }
  if (name === 'run_code' || name === 'code') {
    // run_code 内直写 setTimeout/setInterval(>=3s,含数字分隔符如 8_000)同样属于前台干睡;先剥离字符串字面量防误杀后台脚本串
    const codeOnly = stripCodeLiterals(clean);
    const rcTimerMs = maxJsTimerDelayMs(codeOnly);
    if (rcTimerMs >= 3000) {
      return { reason: '前台等待禁止(run_code内setTimeout>=3s), 禁止原地干睡等CI或后台结果', pollWait: true, sample: text.replace(/\s+/g, ' ').slice(0, 90) };
    }
    const loopSyncHit = loopBodyHasSyncChildProcess(clean);
    if (loopSyncHit) return { reason: loopSyncHit.why, syncProcLoop: true, sample: text.replace(/\s+/g, ' ').slice(0, 90) };
    const syncHit = checkSyncChildProcessTimeout(clean);
    if (syncHit) return { reason: syncHit.why, syncProc: true, sample: text.replace(/\s+/g, ' ').slice(0, 90) };
  }
  const hit = timedHit(clean, SHELL_ONLY.has(name));
  return hit ? { reason: hit.why, sample: text.replace(/\s+/g, ' ').slice(0, 90) } : null;
}

// === 对外检查与挂载 ===
export function decide(exec) {
  const hit = findHit(exec);
  if (!hit) return null;
  if (gateGuard.hasRecentAsk(resolveSessionId(exec), 'blocking')) return null;
  return hit;
}

export function check(exec) {
  const hit = findHit(exec);
  if (!hit) return null;
  const sid = resolveSessionId(exec);
  const rid = resolveRootCallId(exec);
  if (gateGuard.consumeTicketForExec(exec, sid, 'blocking', rid)) return null;
  return {
    source: NAME,
    detail: 'BLOCK wait ' + hit.reason + ' :: ' + hit.sample,
    message: hit.syncProcLoop
      ? '[长等待闸]禁止在循环内串行反复调同步子进程（易叠加超时卡死），请改在单个脚本内批量处理/复用连接，或改用异步并发'
      : (hit.syncProc
        ? '[长等待闸]run_code 内同步子进程必须显式设置 timeout <= 30000（如 { timeout: 15000 }），严禁无限阻塞干等，或改用 tools.pwsh'
        : '[长等待闸]拦下:' + hit.reason + ';长任务走宿主后台作业(pwsh 带 run_in_background:true 或 terminal_send run_in_background),确需同步等请先调ask_user_question(GUI点选)或maid_ask(纯文本落盘贴正文)获批后一次性放行(自填BLOCKING_OK=1无效)'),
  };
}

export function mount(chain, config = {}) {
  chain.push({
    name: NAME,
    defaultMode,
    enabled: config.enabled !== false && process.env.BLOCKING_GUARD_OFF !== '1',
    check,
  });
  return chain;
}
