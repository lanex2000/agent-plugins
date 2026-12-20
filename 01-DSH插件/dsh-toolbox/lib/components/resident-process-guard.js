/**
 * 做什么:components/resident-process-guard.js —— 常驻子进程硬闸:禁止从工具层以 Start-Process/saps/start/cmd start/nohup/setsid/Start-Job/Start-ThreadJob 挂宿主子进程
 * 入口:NAME、defaultMode、check、mount
 * 判据:node --check;RESIDENT_PROC_OK=1 可逃生,Get-Process/tasklist 只读查询不误杀,末尾拼接# tasklist/; Get-Process 不可绕过
 * 变更:2026-12-12[Neon小姐] 自 lib/guards/index.js 拆出
 * 2026-12-12: 开头限SHELL_TOOLS;先stripComments+stripSafeQuoted+commandSegments按段判定;移除全局Get-Process/tasklist绕过;补saps/start/Start-ThreadJob
 * ⚠ 踩过:宿主关闭会连带杀掉工具层子进程,常驻进程必须经 explorer 脱壳或计划任务拉起
 */
import { SHELL_TOOLS, commandSegments, stripComments, stripSafeQuoted } from "./shared.js";

export const NAME = "resident-process";
export const defaultMode = "block";

const RESIDENT_LAUNCH_PATTERNS = [
  [/\b(?:Start-Process|saps)\b/i, "Start-Process/saps"],
  [/\bcmd(?:\.exe)?\s+\/{1,2}[ck]\s+start\b/i, "cmd start"],
  [/(?:^\s*(?:call\s+)?|(?:\$\(|`)\s*)start(?=\s|$)/i, "start"],
  [/\b(?:nohup|setsid|Start-Job|Start-ThreadJob)\b/i, "nohup/setsid/Start-Job/Start-ThreadJob"],
];

export function check(exec) {
  // 2026-12-20: write/edit 的 .md/.txt 文档正文不过 shell 模式闸, 防误杀正文里的进程字样
  const fp = String(exec?.arguments?.file_path ?? exec?.arguments?.path ?? exec?.arguments?.Path ?? '');
  if ((exec._tool === 'write' || exec._tool === 'edit' || exec._tool === 'apply_patch') && /\.(?:md|txt)$/i.test(fp)) return null;
  if (!SHELL_TOOLS.has(exec._tool)) return null;
  const cmd0 = exec._cmd;
  if (!cmd0) return null;
  const clean = stripSafeQuoted(stripComments(cmd0));
  for (const seg of commandSegments(clean)) {
    const hit = RESIDENT_LAUNCH_PATTERNS.find((pair) => pair[0].test(seg));
    if (hit) {
      return {
        source: NAME,
        detail: "BLOCK_RESIDENT " + hit[1] + " cmd=" + seg.replace(/\s+/g, " ").slice(0, 120),
        message: "[工序闸·拦] 这种方式起的进程会挂成宿主子进程(" + hit[1] + "),宿主关闭即被连带杀掉,DSH 重启即蒸发;改用 explorer 脱壳或登录计划任务注册,确需放行置 RESIDENT_PROC_OK=1",
        fixHint: "改用 explorer.exe 脱壳拉起或 schtasks 注册登录任务,确需放行时置环境变量 RESIDENT_PROC_OK=1",
      };
    }
  }
  return null;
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
