/**
 * 做什么:components/resident-process-guard.js —— 常驻子进程硬闸:禁止工具层以各类本机启动器把常驻进程挂在宿主Job下
 * 入口:NAME、defaultMode、check、mount
 * 判据:node --check;node test/guards.cases.mjs 与 npm run check(Get-Process/tasklist 只读查询与 .md/.txt 文档写入放行,壳包装与混淆拉起硬拦)
 * 变更:2026-12-20(Gemini 4 Neon): 收敛现役实现——限SHELL_TOOLS并跳过write/edit/apply_patch的.md/.txt正文;剥cmd ^与PS词内反引号并递归展开壳包装器/iex载荷;经stripComments->stripSafeQuoted按段判定
 * ⚠ 踩过:宿主关闭会连带杀掉工具层子进程,常驻进程必须经 explorer 脱壳或计划任务拉起;末尾拼接 # tasklist 或 ; Get-Process 不可放行
 */
import { SHELL_TOOLS, commandSegments, stripComments, stripSafeQuoted } from "./shared.js";

export const NAME = "resident-process";
export const defaultMode = "block";

const RESIDENT_LAUNCH_PATTERNS = [
  [/(?:^\s*(?:(?:\$[A-Za-z_]\w*\s*=\s*)|(?:&\s*)|(?:\{\s*))*|(?:\$\(|\x60)\s*)(?:[^\s;\x26|]*[\\/])?(?:Start-Process|saps)\b/i, "PowerShell 启动器"],
  [/\bcmd(?:\.exe)?\s+\/{1,2}[ck]\s+["']?start\b/i, "cmd start"],
  [/(?:^\s*(?:call\s+)?|(?:\$\(|`)\s*)start(?=\s|$)/i, "start"],
  [/(?:^\s*(?:(?:\$[A-Za-z_]\w*\s*=\s*)|(?:&\s*)|(?:\{\s*))*|(?:\$\(|`)\s*)(?:nohup|setsid|Start-Job|sajb|Start-ThreadJob)\b/i, "nohup/setsid/Start-Job/sajb/Start-ThreadJob"],
  // 2027-01-01: 只认命令位的启动器，只读查询与文档字样不拦；保留 explorer 外壳、计划任务与 WMI 这类宿主外拉起方式
  [/(?:^\s*(?:(?:\$[A-Za-z_]\w*\s*=\s*)|(?:&\s*)|(?:\{\s*))*|(?:\$\(|\x60)\s*)(?:[^\s;&|]*[\\/])?(?:WScript|CScript)(?:\.exe)?(?=\s|$)/i, "脚本宿主"],
  [/(?:^\s*(?:(?:\$[A-Za-z_]\w*\s*=\s*)|(?:&\s*)|(?:\{\s*))*|(?:\$\(|\x60)\s*)(?:[^\s;&|]*[\\/])?(?:mshta|rundll32|regsvr32)(?:\.exe)?(?=\s|$)/i, "脚本宿主代理"],
  [/\bWScript\.Shell\b|\bWScript\.CreateObject\b|\bShell\.Application\b|New-Object\s+(?:-ComObject\s+)?(?:WScript\.Shell|Shell\.Application)\b/i, "COM 脚本宿主启动"],
  [/\[(?:System\.)?Diagnostics\.Process\]::Start\s*\(|Diagnostics\.ProcessStartInfo\b|New-Object\s+(?:-TypeName\s+)?(?:System\.)?Diagnostics\.Process\b/i, ".NET 进程启动"],
  [/\bsubprocess\.(?:Popen|call|run|check_call|check_output)\b|\bos\.(?:system|popen|spawn[lv]?[ep]?|startfile)\b/i, "Python 子进程"],
  [/\[(?:System\.)?Diagnostics\.Process\]\s*::\s*(?:new|Start)\s*\(|\[Process\]\s*::\s*(?:new|Start)\s*\(/i, ".NET 进程对象启动"],
];

// PowerShell 7 后台操作符 & 会被 commandSegments 当分隔符吃掉，必须在切分前对去注释去引号文本判定(排除 && 与 >&1 重定向)
const BACKGROUND_OP_RE = /(?<![>&])&(?=\s*(?:[|;)]|\r?\n|$))/;
// Node 只在真实模块导入语境拦，避免 git log -S child_process 之类只读查询误杀
const NODE_IMPORT_RE = /(?:require\s*\(\s*["'](?:node:)?child_process["']\s*\)|from\s+["'](?:node:)?child_process["']|import\s*\(\s*["'](?:node:)?child_process["']\s*\))/i;

// 剥 cmd ^ 与 PS 词内反引号,并递归展开壳包装器/iex 载荷
const SHELL_UNWRAP_RE = /^\s*(?:[^\s;&|]*[\\/])?(?:cmd|pwsh|powershell|bash|sh)(?:\.exe)?\s+(?:(?:-\S+|\/\S+)\s+)*?(?:-Command|-command|-c|\/c|\/k)\s+(?:"([\s\S]*)"|'([\s\S]*)'|(.+))$/i;
const IEX_UNWRAP_RE = /^\s*(?:&\s*)?(?:iex|Invoke-Expression)\s+(?:\(\s*)?(?:"([\s\S]*)"|'([\s\S]*)'|(.+))\)?$/i;
const MAX_UNWRAP_DEPTH = 6;

function deobfuscateShell(s) {
  return String(s || '')
    .replace(/\^([A-Za-z0-9_.\-\\/])/g, '$1')
    .replace(/(?<=[A-Za-z0-9_\-])[\x60](?=[A-Za-z0-9_\-])/g, '');
}

// PowerShell 的 -EncodedCommand/-e 载荷先解码再递归过一遍，防 base64 绕过
const ENCODED_PS_RE = /^\s*(?:[^\s;\x26|]*[\\/])?(?:powershell|pwsh)(?:\.exe)?\s+(?:(?:-\S+|\/\S+)\s+)*?-(?:EncodedCommand|Encoded|enc|ec|e)\s+([A-Za-z0-9+/]{16,}={0,2})\s*$/i;
// 内联 Python 代码会被引号剥除，这里对原始段补查明确的子进程拉起调用
const INLINE_SPAWN_RE = new RegExp("\\b(?:python(?:3|w)?|py)(?:\\.exe)?\\b[^\\n]*?(?:subprocess\\s*\\.|Popen\\s*\\(|os\\s*\\.\\s*(?:system|popen|spawn|startfile)|ctypes|windll|CreateProcess\\w*|WinExec|ShellExecute\\w*)", "i");

// 动态代码与其它 JS 运行时的拉起入口(只对原始段查，避免引号内代码被剥掉)
const RAW_DOTNET_SPAWN_RE = /(?:Add-Type[\s\S]*Process\.Start\s*\(|FromBase64String[\s\S]*(?:Invoke-Expression|iex)\b|(?:Invoke-Expression|iex)\b[\s\S]*FromBase64String)/i;
const JS_RUNTIME_SPAWN_RE = /\b(?:Bun\.spawn|Deno\.Command|Deno\.run)\b/i;

function blocked(label, sample) {
  return {
    source: NAME,
    detail: "BLOCK_RESIDENT " + label + " cmd=" + String(sample || '').replace(/\s+/g, " ").slice(0, 120),
    message: "[工序闸·拦] 这种方式起的进程会挂成宿主子进程(" + label + "),宿主关闭即被连带杀掉,DSH 重启即蒸发;改用 explorer 外壳、登录计划任务或 WMI Win32_Process.Create 等宿主外方式",
    fixHint: "改用 explorer.exe 脱壳拉起、schtasks 注册登录任务，或 Invoke-CimMethod Win32_Process Create / New-ScheduledTask 等宿主外方式",
  };
}

function scanCmd(cmd0, depth = 0) {
  if (depth > MAX_UNWRAP_DEPTH) return null;
  const deobf = deobfuscateShell(cmd0);
  const clean = stripSafeQuoted(stripComments(deobf));
  const encMatch = ENCODED_PS_RE.exec(String(deobf).trim());
  if (encMatch) {
    let decoded = '';
    try { decoded = Buffer.from(encMatch[1], "base64").toString("utf16le"); } catch { decoded = ''; }
    if (decoded) {
      const encHit = scanCmd(decoded, depth + 1);
      if (encHit) return encHit;
    }
  }
  if (BACKGROUND_OP_RE.test(clean)) return blocked("PowerShell 后台操作符&", clean);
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
    if (RAW_DOTNET_SPAWN_RE.test(rawSeg)) return blocked("动态代码拉起进程", rawSeg);
    if (JS_RUNTIME_SPAWN_RE.test(rawSeg)) return blocked("JS运行时拉起子进程", rawSeg);
    if (INLINE_SPAWN_RE.test(rawSeg)) return blocked("内联脚本拉起子进程", rawSeg);
    if (NODE_IMPORT_RE.test(rawSeg)) return blocked("Node 子进程", rawSeg);
    const hit = RESIDENT_LAUNCH_PATTERNS.find((pair) => pair[0].test(seg));
    if (hit) return blocked(hit[1], seg);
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
