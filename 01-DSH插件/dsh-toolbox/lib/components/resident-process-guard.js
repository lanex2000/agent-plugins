/**
 * 做什么:components/resident-process-guard.js —— 常驻子进程硬闸:禁止从工具层以 Start-Process/saps/start/cmd start/nohup/setsid/Start-Job/sajb/Start-ThreadJob 挂宿主子进程
 * 入口:NAME、defaultMode、check、mount
 * 判据:node --check;node test/guards.cases.mjs 与 npm run check(Get-Process/tasklist 只读查询与 .md/.txt 文档写入放行,壳包装与混淆拉起硬拦)
 * 变更:2026-12-20(Gemini 4 Neon): 收敛现役实现——限SHELL_TOOLS并跳过write/edit/apply_patch的.md/.txt正文;剥cmd ^与PS词内反引号并递归展开壳包装器/iex载荷;经stripComments->stripSafeQuoted按段判定
 * ⚠ 踩过:宿主关闭会连带杀掉工具层子进程,常驻进程必须经 explorer 脱壳或计划任务拉起;末尾拼接 # tasklist 或 ; Get-Process 不可放行
 */
import { SHELL_TOOLS, commandSegments, stripComments, stripSafeQuoted } from "./shared.js";

export const NAME = "resident-process";
export const defaultMode = "block";

const RESIDENT_LAUNCH_PATTERNS = [
  [/(?:^\s*(?:(?:\$[A-Za-z_]\w*\s*=\s*)|(?:&\s*)|(?:\{\s*))*|(?:\$\(|`)\s*)(?:Start-Process|saps)\b/i, "Start-Process/saps"],
  [/\bcmd(?:\.exe)?\s+\/{1,2}[ck]\s+["']?start\b/i, "cmd start"],
  [/(?:^\s*(?:call\s+)?|(?:\$\(|`)\s*)start(?=\s|$)/i, "start"],
  [/(?:^\s*(?:(?:\$[A-Za-z_]\w*\s*=\s*)|(?:&\s*)|(?:\{\s*))*|(?:\$\(|`)\s*)(?:nohup|setsid|Start-Job|sajb|Start-ThreadJob)\b/i, "nohup/setsid/Start-Job/sajb/Start-ThreadJob"],
  // 2027-01-01: 封堵把常驻进程挂在 DSH 作业树上的其余入口(脚本宿主/COM/.NET/Python/Node/后台操作符 &)；保留 explorer 外壳与计划任务这类真脱离方式
  [/\b(?:wscript|cscript)(?:\.exe)?\b/i, "wscript/cscript"],
  [/\b(?:mshta|rundll32|regsvr32)(?:\.exe)?\b/i, "mshta/rundll32/regsvr32"],
  [/\bWScript\.(?:Shell|CreateObject)\b|\bShell\.Application\b|New-Object\s+(?:-ComObject\s+)?(?:WScript\.Shell|Shell\.Application)\b/i, "COM WScript.Shell/Shell.Application"],
  [/\b(?:System\.)?Diagnostics\.Process(?:StartInfo)?\b|Process\]::Start\s*\(/i, ".NET Process.Start"],
  [/\bsubprocess\.(?:Popen|call|run|check_call|check_output)\b|\bos\.(?:system|popen|spawn[lv]?[ep]?|startfile)\b/i, "Python 子进程"],
  [/\bchild_process\b/i, "Node 子进程"],
  [/(?<![>&])&\s*(?:[|;]|$)/, "PowerShell 后台操作符 &"],
];

// 剥 cmd ^ 与 PS 词内反引号,并递归展开壳包装器/iex 载荷
const SHELL_UNWRAP_RE = /^\s*(?:[^\s;&|]*[\\/])?(?:cmd|pwsh|powershell|bash|sh)(?:\.exe)?\s+(?:(?:-\S+|\/\S+)\s+)*?(?:-Command|-command|-c|\/c|\/k)\s+(?:"([\s\S]*)"|'([\s\S]*)'|(.+))$/i;
const IEX_UNWRAP_RE = /^\s*(?:&\s*)?(?:iex|Invoke-Expression)\s+(?:\(\s*)?(?:"([\s\S]*)"|'([\s\S]*)'|(.+))\)?$/i;
const MAX_UNWRAP_DEPTH = 6;

function deobfuscateShell(s) {
  return String(s || '')
    .replace(/\^([A-Za-z0-9_.\-\\/])/g, '$1')
    .replace(/(?<=[A-Za-z0-9_\-])[`](?=[A-Za-z0-9_\-])/g, '');
}

function scanCmd(cmd0, depth = 0) {
  if (depth > MAX_UNWRAP_DEPTH) return null;
  const deobf = deobfuscateShell(cmd0);
  const clean = stripSafeQuoted(stripComments(deobf));
  const rawSegs = commandSegments(deobf);
  const cleanSegs = commandSegments(clean);
  for (let i = 0; i < cleanSegs.length; i += 1) {
    const seg = cleanSegs[i];
    const rawSeg = rawSegs[i] ?? seg;
    const unwrapped = SHELL_UNWRAP_RE.exec(rawSeg) || IEX_UNWRAP_RE.exec(rawSeg);
    if (unwrapped && depth < MAX_UNWRAP_DEPTH) {
      let inner = unwrapped[1] ?? unwrapped[2] ?? unwrapped[3] ?? '';
      if (unwrapped[1] !== undefined) inner = inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      const innerHit = inner ? scanCmd(inner, depth + 1) : null;
      if (innerHit) return innerHit;
    }
    const hit = RESIDENT_LAUNCH_PATTERNS.find((pair) => pair[0].test(seg));
    if (hit) {
      return {
        source: NAME,
        detail: "BLOCK_RESIDENT " + hit[1] + " cmd=" + seg.replace(/\s+/g, " ").slice(0, 120),
        message: "[工序闸·拦] 这种方式起的进程会挂成宿主子进程(" + hit[1] + "),宿主关闭即被连带杀掉,DSH 重启即蒸发;改用 explorer 脱壳或登录计划任务注册",
        fixHint: "改用 explorer.exe 脱壳拉起或 schtasks 注册登录任务",
      };
    }
  }
  return null;
}

export function check(exec) {
  // write/edit/apply_patch 的 .md/.txt 文档正文不过 shell 模式闸,防误杀正文里的进程字样
  const fp = String(exec?.arguments?.file_path ?? exec?.arguments?.path ?? exec?.arguments?.Path ?? '');
  if ((exec._tool === 'write' || exec._tool === 'edit' || exec._tool === 'apply_patch') && /\.(?:md|txt)$/i.test(fp)) return null;
  if (!SHELL_TOOLS.has(exec._tool)) return null;
  const cmd0 = exec._cmd;
  if (!cmd0) return null;
  return scanCmd(cmd0, 0);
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
