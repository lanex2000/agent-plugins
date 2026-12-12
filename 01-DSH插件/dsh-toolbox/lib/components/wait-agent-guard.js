/**
 * 做什么:components/wait-agent-guard.js —— 等待闸:专注禁wait_agent与阻塞job_output(shell长等待与tail/wait已统一收口blocking-guard)
 * 入口:check、mount、NAME、presetOf
 * 判据:node --check;node test/guards.cases.mjs全PASS;红=该拦没拦或该放被拦
 * 变更:2026-11-01 大人令新建(BMPT第一条「禁wait_agent」的机器化)
 * 2026-11-07 修参数口径:宿主job_output声明wait/timeout_ms,两种写法都放行
 * 2026-12-03(Gemini 4 Neon): 减法去重——删除与blocking-guard重复的shell阻塞检测(sleep/timeout/Get-Content -Wait/tail/wait),仅保留wait_agent与阻塞job_output
 * 2026-12-12: wait_ms>0纳入blocking判定;waitMs0严格仅认数值0或非空字符串'0'
 * ⚠ 踩过:run_code内部调用不经tools/execute,这里只能拦模型直接发起的调用
 */
import { JOB_TOOLS } from './shared.js';

export const NAME = 'wait-agent-guard';
const TOOL = 'wait_agent';

export function presetOf(exec) {
  const h = exec?.agent?.session?.header;
  return h && typeof h.agentPreset === 'string' ? h.agentPreset : '';
}

export function check(exec, _config = {}) {
  const short = exec._tool;
  const args = exec.arguments;

  if (short === TOOL) {
    return {
      source: NAME,
      detail: 'BLOCK wait_agent preset=' + (presetOf(exec) || '?'),
      message: '[等待闸]禁wait_agent;对方回话就是消息,状态变了会通知,别等',
    };
  }

  if (JOB_TOOLS.has(short)) {
    const rawWaitMs = args.wait_ms;
    const waitMs0 = rawWaitMs === 0 || (typeof rawWaitMs === 'string' && rawWaitMs.trim() === '0');
    const waitFalse = args.wait === false;
    const blocking = args.wait === true || Number(rawWaitMs) > 0 || Number(args.timeout_ms) > 0;
    const immediate = waitMs0 || waitFalse;
    if (blocking || !immediate) {
      return {
        source: NAME,
        detail: 'BLOCK ' + short + ' wait=' + String(args.wait) + ' ms=' + String(rawWaitMs) + ' timeout=' + String(args.timeout_ms),
        message: '[等待闸]取结果只能立即返回:传wait:false(ops件传wait_ms:0),别开等待',
      };
    }
    return null;
  }

  return null;
}

export function mount(chain, config = {}) {
  chain.push({
    name: NAME,
    enabled: config.enabled !== false && process.env.WAIT_AGENT_GUARD_OFF !== '1',
    check: (exec) => check(exec, config),
  });
  return chain;
}
