/**
 * 做什么:components/blocking-guard.js —— 长等待闸:放行sleep 1~15s等短等,拦sleep>=60s、长定时器与死循环等待,须经提问工具一次性审批放行
 * 入口:NAME、defaultMode、decide、check、mount
 * 判据:node --check;node test/guards.cases.mjs全PASS;红=该拦未拦、裸填BLOCKING_OK=1绕过或该放未放
 * 变更:2026-11-25建(实测长sleep与循环下载卡死会话)
 * 2026-12-12: 移除自填BLOCKING_OK=1改为一次性提问票;补多参sleep求和、无/t timeout、cat -Wait与Python while True+sleep
 * 变更:2026-12-14: 修P1-9——for里做下载改为解析for循环体后只判循环体内是否含下载调用,无关片段不再同现即误判
 * 变更:2026-12-14(终审返工): 括号/花括号深度扫描跳过引号字面量(含转义与模板串),循环体内字符串带}不再截断漏拦
 * 变更:2026-12-16: 抽出extractLoopBodies,封堵for/while/forEach循环内串行调用spawnSync/execFileSync/execSync,收紧timeout字面量正则防60*1000绕过,并兼容方括号属性调用
 * ⚠ 踩过:wait-agent-guard曾对sleep>1s一刀切导致与本闸互锁,现两闸统一>=60s口径
 */
import { resolveRootCallId } from '../../../_shared/core/obs-writer.mjs';
import { resolveSessionId } from '../../../_shared/core/session-id.mjs';
import * as gateGuard from './gate-guard.js';
import { COMMAND_TOOLS, SHELL_TOOLS, stripComments, stripSafeQuoted } from './shared.js';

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

/** 计算单条sleep/Start-Sleep语句总等待毫秒(支持GNU多参求和如sleep 30 30) */
function sleepSegmentMs(seg) {
  const isMsFlag = /-\s*(?:Milliseconds|ms)\b/i.test(seg);
  const tokens = seg.replace(/[()'"`]/g, ' ').trim().split(/\s+/).filter(Boolean);
  let totalMs = 0;
  for (const tok of tokens) {
    if (/^-/.test(tok)) continue;
    const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/i.exec(tok);
    if (!m) break;
    totalMs += msOf(m[1], m[2] || (isMsFlag ? 'ms' : 's'));
  }
  return totalMs;
}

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

/** 2026-12-16: 共享循环体提取(跳过引号字面量防字符串里的括号/花括号截断) */
function extractLoopBodies(t, re) {
  const bodies = [];
  let m;
  while ((m = re.exec(t))) {
    let i = m.index + m[0].length;
    let depth = 1;
    while (i < t.length && depth > 0) {
      const c = t[i];
      if (c === '"' || c === "'" || c === '`') { i = skipQuotedLiteral(t, i); continue; }
      if (c === '(') depth += 1;
      else if (c === ')') depth -= 1;
      i += 1;
    }
    if (depth !== 0) continue;
    let j = i;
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
    let i = m.index + m[0].length;
    let depth = 1;
    while (i < t.length && depth > 0) {
      const c = t[i];
      if (c === '"' || c === "'" || c === '`') { i = skipQuotedLiteral(t, i); continue; }
      if (c === '(') depth += 1;
      else if (c === ')') depth -= 1;
      i += 1;
    }
    bodies.push(t.slice(m.index + m[0].length, depth === 0 ? i - 1 : i));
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

function forLoopHasDownload(t) {
  for (const body of extractLoopBodies(t, /\bfor\s*\(/g)) {
    if (/(https?\.(get|request)|curl\.exe|Invoke-WebRequest|Start-BitsTransfer)/i.test(body)) return true;
  }
  return false;
}

/** 2026-12-16: run_code内同步子进程(spawnSync/execFileSync/execSync,含方括号属性调用)禁止在循环内串行调,且单次必须显式设置timeout<=30000字面量 */
const SYNC_PROC_MAX_MS = 30000;
const SYNC_PROC_NAMES = 'spawnSync|execFileSync|execSync';
const SYNC_PROC_CALL_SOURCE = '(?:\\b(?:' + SYNC_PROC_NAMES + ')|\\[\\s*[\'\"`](?:' + SYNC_PROC_NAMES + ')[\'\"`]\\s*\\])\\s*\\(';
const SYNC_PROC_TEST_RE = new RegExp(SYNC_PROC_CALL_SOURCE);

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
  const re = new RegExp(SYNC_PROC_CALL_SOURCE, 'g');
  let m;
  while ((m = re.exec(t))) {
    let i = m.index + m[0].length;
    let depth = 1;
    while (i < t.length && depth > 0) {
      const c = t[i];
      if (c === '"' || c === "'" || c === '`') { i = skipQuotedLiteral(t, i); continue; }
      if (c === '(') depth += 1;
      else if (c === ')') depth -= 1;
      i += 1;
    }
    const argsText = t.slice(m.index + m[0].length, depth === 0 ? i - 1 : i);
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
  // 覆盖Windows timeout /t 120、timeout 120、timeout /nobreak 120、timeout -1
  const winTimeoutRe = /(?:^|[\s;&|(`"'])timeout(?:\.exe)?\s+(?:\/[a-z]+\s+)*(?:\/t\s+)?(-?\d+)(?=\s|$|[;&|)])/gi;
  while ((m = winTimeoutRe.exec(t))) {
    const sec = Number(m[1]);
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
  const timerRe = /\bset(Timeout|Interval)\s*\([^,]{0,120},\s*(\d{3,})\s*\)/g;
  while ((m = timerRe.exec(t))) {
    if (Number(m[2]) >= LIMIT_MS) return { why: '定时器 ' + m[2] + '毫秒' };
  }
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
  const name = exec._tool;
  if (!SHELL_TOOLS.has(name)) return null;
  // 2026-12-20: P2-2.3 后台作业(run_in_background:true)本就非阻塞, 豁免长等待闸, 防按规走后台反被硬拦
  const a = exec && exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
  if (a.run_in_background === true || a.runInBackground === true || a.background === true) return null;
  const text = exec._cmd;
  if (!text) return null;
  // 2026-12-20: 无条件硬拦前台(非后台) Start-Sleep/timeout /t/sleep/[Threading.Thread]::Sleep(>=3s 或单独成句), 等 CI 改走 run_in_background
  if (name !== 'run_code') {
    const sleepSeg = /\b(?:Start-Sleep|timeout(?:\.exe)?\s+\/[a-z]+\s*\/t|timeout(?:\s+\/[a-z]+)*\s+\d+|sleep\s+\d+|\[Threading\.Thread\]::Sleep\(\s*\d+\s*\))\b/i.test(text);
    if (sleepSeg) {
      const waitMs = sleepSegmentMs(text);
      const alone = !/[;&|]\s*\S/.test(text.trim());
      if (waitMs >= 3000 || alone) {
        return { reason: '前台等待禁止(>=3s或单独成句), 请用 run_in_background:true 跑 gh run watch', pollWait: true, sample: text.replace(/\s+/g, ' ').slice(0, 90) };
      }
    }
  }
  const clean = stripSafeQuoted(stripComments(text));
  if (name === 'run_code' || name === 'code') {
    const loopSyncHit = loopBodyHasSyncChildProcess(clean);
    if (loopSyncHit) return { reason: loopSyncHit.why, syncProcLoop: true, sample: text.replace(/\s+/g, ' ').slice(0, 90) };
    const syncHit = checkSyncChildProcessTimeout(clean);
    if (syncHit) return { reason: syncHit.why, syncProc: true, sample: text.replace(/\s+/g, ' ').slice(0, 90) };
  }
  const hit = timedHit(clean, SHELL_ONLY.has(name));
  return hit ? { reason: hit.why, sample: text.replace(/\s+/g, ' ').slice(0, 90) } : null;
}

export function decide(exec) {
  if (process.env.BLOCKING_OK === '1') return null;
  const hit = findHit(exec);
  if (!hit) return null;
  if (gateGuard.hasRecentAsk(resolveSessionId(exec), 'blocking')) return null;
  return hit;
}

export function check(exec) {
  if (process.env.BLOCKING_OK === '1') return null;
  const hit = findHit(exec);
  if (!hit) return null;
  // 2026-12-17(Gemini 4 Neon): v10 P1——补传 resolveRootCallId(exec) 保证 PTC 同根调用幂等
  if (gateGuard.consumeAskApproved(resolveSessionId(exec), 'blocking', Date.now(), resolveRootCallId(exec))) return null;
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
