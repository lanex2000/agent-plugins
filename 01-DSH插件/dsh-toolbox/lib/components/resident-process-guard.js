/**
 * 做什么:components/resident-process-guard.js —— 常驻子进程硬闸:禁止从工具层以 Start-Process/cmd start/nohup/setsid/Start-Job 挂宿主子进程
 * 入口:NAME、defaultMode、check、mount
 * 判据:node --check;RESIDENT_PROC_OK=1 可逃生,Get-Process/tasklist 只读查询不误杀
 * 变更:2026-12-12[Neon小姐] 自 lib/guards/index.js 拆出为独立闸组件并按 {NAME, defaultMode, check, mount} 契约并入 buildChain
 * 2026-12-12: 拦截附带单行可执行 fixHint(无全角句号)
 * ⚠ 踩过:宿主关闭会连带杀掉工具层子进程,常驻进程必须经 explorer 脱壳或计划任务拉起
 */
export const NAME = "resident-process";
export const defaultMode = "block";

const RESIDENT_LAUNCH_PATTERNS = [
  [/\bStart-Process\b/i, "Start-Process"],
  [/\bcmd(?:\.exe)?\s+\/{1,2}[ck]\s+start\b/i, "cmd start"],
  [/\bnohup\b|\bsetsid\b|\bStart-Job\b/i, "nohup/setsid/Start-Job"],
];

export function check(exec) {
  if (process.env.RESIDENT_PROC_OK === "1") return null;
  const cmd0 = exec._cmd;
  if (!cmd0) return null;
  const hit = RESIDENT_LAUNCH_PATTERNS.find((pair) => pair[0].test(cmd0));
  if (!hit || /\bGet-Process\b|\btasklist\b/i.test(cmd0)) return null;
  return {
    source: NAME,
    detail: "BLOCK_RESIDENT " + hit[1] + " cmd=" + cmd0.replace(/\s+/g, " ").slice(0, 120),
    message: "[工序闸·拦] 这种方式起的进程会挂成宿主子进程(" + hit[1] + "),宿主关闭即被连带杀掉,DSH 重启即蒸发;改用 explorer 脱壳或登录计划任务注册,确需放行置 RESIDENT_PROC_OK=1",
    fixHint: "改用 explorer.exe 脱壳拉起或 schtasks 注册登录任务,确需放行时置环境变量 RESIDENT_PROC_OK=1",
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
