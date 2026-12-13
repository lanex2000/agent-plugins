/**
 * 做什么:components/blocking-guard.js —— 长等待闸:放行sleep 1~15s等短等,拦sleep>=60s、长定时器与死循环等待,须经提问工具一次性审批放行
 * 入口:NAME、defaultMode、decide、check、mount
 * 判据:node --check;node test/guards.cases.mjs全PASS;红=该拦未拦、裸填BLOCKING_OK=1绕过或该放未放
 * 变更:2026-11-25建(实测长sleep与循环下载卡死会话)
 * 2026-12-12: 移除自填BLOCKING_OK=1改为一次性提问票;补多参sleep求和、无/t timeout、cat -Wait与Python while True+sleep
 * ⚠ 踩过:wait-agent-guard曾对sleep>1s一刀切导致与本闸互锁,现两闸统一>=60s口径
 */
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
  const tokens = seg.replace(/[()]/g, ' ').trim().split(/\s+/).filter(Boolean);
  let totalMs = 0;
  for (const tok of tokens) {
    if (/^-/.test(tok)) continue;
    const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/i.exec(tok);
    if (!m) break;
    totalMs += msOf(m[1], m[2] || (isMsFlag ? 'ms' : 's'));
  }
  return totalMs;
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
  if (/\b(?:while|for)\s*\(/.test(t) && /(await\s+new\s+Promise|setTimeout|setInterval|Start-Sleep|sleep)/i.test(t) && !isShortPollLoop(t)) {
    return { why: '循环里带长等待' };
  }
  if (/\bfor\s*\(/.test(t) && /(https?\.(get|request)|curl\.exe|Invoke-WebRequest|Start-BitsTransfer)/i.test(t)) return { why: 'for里做下载' };
  return null;
}

function findHit(exec) {
  const name = exec._tool;
  if (!SHELL_TOOLS.has(name)) return null;
  const text = exec._cmd;
  if (!text) return null;
  const clean = stripSafeQuoted(stripComments(text));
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
  if (gateGuard.consumeAskApproved(resolveSessionId(exec), 'blocking')) return null;
  return {
    source: NAME,
    detail: 'BLOCK wait ' + hit.reason + ' :: ' + hit.sample,
    message: '[长等待闸]拦下:' + hit.reason + ';长任务走宿主后台作业(pwsh 带 run_in_background:true 或 terminal_send run_in_background),确需同步等请先调ask_user_question(GUI点选)或maid_ask(纯文本落盘贴正文)获批后一次性放行(自填BLOCKING_OK=1无效)',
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
