/**
 * 做什么:components/blocking-guard.js —— 长等待闸:放行sleep 1~15s等短等(如端口就绪),拦sleep>=60s、长定时器与死循环等待
 * 入口:decide、check、mount、NAME
 * 判据:node --check;node test/guards.cases.mjs全PASS;红=该拦未拦或该放未放
 * 变更:2026-11-25建(实测长sleep与循环下载卡死会话);同日补毫秒单位
 * 2026-11-28(Gemini 4 Neon): 允许while内<=500ms短周期轮询以解开与wait-agent-guard互锁(判据:guards.cases.mjs)
 * 2026-11-30(Gemini 4 Neon): sleepRe左边界补点号覆盖Python time/asyncio.sleep,先剥块与行注释再判BLOCKING_OK=1
 * 2026-12-01(Gemini 4 Neon): 第二阶段收口——与wait-agent-guard统一60s阈值(放行sleep 1~15s等短等),支持入口归一化字段
 * 2026-12-02(Gemini 4 Neon): 先经stripSafeQuoted与stripComments防误拦提交文案与echo,补拦while true/timeout /t 120/Get-Content -Wait/tail --follow(DSH-P1-3)
 * 2026-12-03(Gemini 4 Neon): 迁入原wait-agent-guard的tail -f/-F与裸wait规则,shell阻塞等待统一收口本闸
 * ⚠ 踩过:wait-agent-guard曾对sleep>1s一刀切导致与本闸互锁,现两闸统一>=60s口径
 */
import { COMMAND_TOOLS, cmdText, stripComments, stripSafeQuoted, toolName } from './shared.js';

export const NAME = 'blocking-guard';

const SHELL_ONLY = new Set([...COMMAND_TOOLS, 'ops_run_background']);
const SHELL_TOOLS = new Set([...SHELL_ONLY, 'run_code', 'code']);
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

function timedHit(t, isShell = true) {
  // 2026-12-01(Gemini 4 Neon): 点号前缀仅匹配方法调用.sleep(...),避免app.sleep.120.log等文件名误拦
  const sleepRe = /(?:(?:^|[\s;&|('"])(sleep|Start-Sleep)\b|\.\s*(sleep)\s*(?=\())([^|;&\n]*)/gi;
  let m;
  while ((m = sleepRe.exec(t))) {
    const seg = m[3] || '';
    const num = Number((seg.match(/\d+(?:\.\d+)?/) || ['0'])[0]);
    if (/-\s*(Milliseconds|ms)\b/i.test(seg)) {
      if (num >= LIMIT_MS) return { why: 'sleep ' + num + '毫秒' };
      continue;
    }
    // 2026-11-30(修):2m/1h/1d这类后缀原来按秒算,sleep 2m被当2秒放行
    const um = /(\d+(?:\.\d+)?)\s*(d|h|m)\b/i.exec(seg);
    if (um) {
      if (msOf(um[1], um[2]) >= LIMIT_MS) return { why: 'sleep ' + um[1] + um[2] };
      continue;
    }
    if (num >= LIMIT_S) return { why: 'sleep ' + num + '秒' };
  }
  // 2026-12-02(Gemini 4 Neon): 补拦Windows timeout /t >=60或/t -1永久等待
  const winTimeoutRe = /(?:^|[\s;&|(`"'])timeout(?:\.exe)?\s+(?:\/[a-z]+\s+)*\/t\s+(-?\d+)/gi;
  while ((m = winTimeoutRe.exec(t))) {
    const sec = Number(m[1]);
    if (sec < 0 || sec >= LIMIT_S) return { why: 'timeout /t ' + sec + '秒' };
  }
  // 2026-12-02(Gemini 4 Neon): 补拦Get-Content -Wait与tail --follow阻塞追踪
  if (/(?:^|[;&|\n]\s*)(?:Get-Content|gc)\b[^\n;&|]*\s-Wait\b/i.test(t)) {
    return { why: 'Get-Content -Wait持续阻塞' };
  }
  // 2026-12-03(Gemini 4 Neon):合入tail -f/-F与裸wait阻塞检测,与wait-agent-guard解耦去重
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
  // 2026-12-02(Gemini 4 Neon):while true规则仅作用于shell工具,不再误拦Python run_code的while True:...break
  if (isShell && /(?:^|[\s;&|])while\s+(?:true\b|:|\[\s*1\s*\]|\(\s*\$true\s*\))/i.test(t) && !isShortPollLoop(t)) {
    return { why: 'while true死循环等待' };
  }
  // 2026-11-30(修):for(;;)这种死循环也要认,原来只认while
  if (/\b(?:while|for)\s*\(/.test(t) && /(await\s+new\s+Promise|setTimeout|setInterval|Start-Sleep|sleep)/i.test(t) && !isShortPollLoop(t)) {
    return { why: '循环里带长等待' };
  }
  if (/\bfor\s*\(/.test(t) && /(https?\.(get|request)|curl\.exe|Invoke-WebRequest|Start-BitsTransfer)/i.test(t)) return { why: 'for里做下载' };
  return null;
}

export function decide(exec) {
  // 2026-12-01(Gemini 4 Neon): 优先复用入口归一化字段,同时兼容独立单测直传raw exec
  const name = exec?._tool || toolName(exec);
  if (!SHELL_TOOLS.has(name)) return null;
  const text = exec?._normalized ? exec._cmd : cmdText(exec?.arguments);
  if (!text) return null;
  // 2026-12-02(Gemini 4 Neon): 先剥注释与安全引号再判豁免口令与阻塞模式,防注释绕过与文案误拦
  const clean = stripSafeQuoted(stripComments(text));
  if (/BLOCKING_OK\s*=\s*1/.test(clean) || process.env.BLOCKING_OK === '1') return null;
  const hit = timedHit(clean, SHELL_ONLY.has(name));
  return hit ? { reason: hit.why, sample: text.replace(/\s+/g, ' ').slice(0, 90) } : null;
}

export function check(exec) {
  const hit = decide(exec);
  if (!hit) return null;
  return {
    source: NAME,
    detail: 'BLOCK wait ' + hit.reason + ' :: ' + hit.sample,
    message: '[长等待闸]拦下:' + hit.reason + ';长任务改走ops_run_background后台跑,起作业后立即返回,禁止拆成多段sleep或循环等待;确需同步等就加BLOCKING_OK=1',
  };
}

export function mount(chain, config = {}) {
  chain.push({
    name: NAME,
    enabled: config.enabled !== false && process.env.BLOCKING_GUARD_OFF !== '1',
    check,
  });
  return chain;
}
