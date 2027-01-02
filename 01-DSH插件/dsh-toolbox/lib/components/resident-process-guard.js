/**
 * 做什么:components/resident-process-guard.js —— 常驻子进程硬闸:禁止工具层以各类本机启动器把常驻进程挂在宿主Job下
 * 入口:NAME、defaultMode、check、mount
 * 判据:node --check;node test/guards.cases.mjs 与 npm run check(Get-Process/tasklist 只读查询与 .md/.txt 文档写入放行,壳包装与混淆拉起硬拦)
 * 变更:2026-12-20(Gemini 4 Neon): 收敛现役实现——限SHELL_TOOLS并跳过write/edit/apply_patch的.md/.txt正文;剥cmd ^与PS词内反引号并递归展开壳包装器/iex载荷;经stripComments->stripSafeQuoted按段判定
 * 变更:2027-01-01: run_code/code改扫真实代码与共享提取载荷；Node导入只认真实语法；工具别名/解构静态还原后再查，动态别名真正拦截
 * ⚠ 踩过:宿主关闭会连带杀掉工具层子进程,常驻进程拉起:双端互重启只调 E:\Dev\Tools\peer_restart.py <ab|dsh|agy>，禁 WMI/wscript/VBS/手写 kill 组合;末尾拼接 # tasklist 或 ; Get-Process 不可放行
 */
import { SHELL_TOOLS, commandSegments, extractRunCodeShellPayloads, stripCodeLiterals, stripComments, stripSafeQuoted } from "./shared.js";

export const NAME = "resident-process";
export const defaultMode = "block";

const RESIDENT_LAUNCH_PATTERNS = [
  [/(?:^\s*(?:(?:\$[A-Za-z_]\w*\s*=\s*)|(?:&\s*)|(?:\{\s*))*|(?:\$\(|\x60)\s*)(?:[^\s;\x26|]*[\\/])?(?:Start-Process|saps)\b/i, "PowerShell启动器"],
  [/\bcmd(?:\.exe)?\s+\/{1,2}[ck]\s+["']?start\b/i, "cmd start"],
  [/(?:^\s*(?:call\s+)?|(?:\$\(|`)\s*)start(?=\s|$)/i, "start"],
  [/(?:^\s*(?:(?:\$[A-Za-z_]\w*\s*=\s*)|(?:&\s*)|(?:\{\s*))*|(?:\$\(|`)\s*)(?:nohup|setsid|Start-Job|sajb|Start-ThreadJob)\b/i, "nohup/setsid/Start-Job/sajb/Start-ThreadJob"],
  // 2027-01-01: 只认命令位的启动器，只读查询与文档字样不拦；双端互重启只调 E:\Dev\Tools\peer_restart.py <ab|dsh|agy>，禁 WMI/wscript/VBS/手写 kill 组合
  [/(?:^\s*(?:(?:\$[A-Za-z_]\w*\s*=\s*)|(?:&\s*)|(?:\{\s*))*|(?:\$\(|\x60)\s*)(?:[^\s;&|]*[\\/])?(?:WScript|CScript)(?:\.exe)?(?=\s|$)/i, "脚本宿主"],
  [/(?:^\s*(?:(?:\$[A-Za-z_]\w*\s*=\s*)|(?:&\s*)|(?:\{\s*))*|(?:\$\(|\x60)\s*)(?:[^\s;&|]*[\\/])?(?:mshta|rundll32|regsvr32)(?:\.exe)?(?=\s|$)/i, "脚本宿主代理"],
  [/\bWScript\.Shell\b|\bWScript\.CreateObject\b|\bShell\.Application\b|New-Object\s+(?:-ComObject\s+)?(?:WScript\.Shell|Shell\.Application)\b/i, "COM脚本宿主启动"],
  [/\[(?:System\.)?Diagnostics\.Process\]::Start\s*\(|Diagnostics\.ProcessStartInfo\b|New-Object\s+(?:-TypeName\s+)?(?:System\.)?Diagnostics\.Process\b/i, ".NET进程启动"],
  [/\bsubprocess\.(?:Popen|call|run|check_call|check_output)\b|\bos\.(?:system|popen|spawn[lv]?[ep]?|startfile)\b/i, "Python子进程"],
  [/\[(?:System\.)?Diagnostics\.Process\]\s*::\s*(?:new|Start)\s*\(|\[Process\]\s*::\s*(?:new|Start)\s*\(/i, ".NET进程对象启动"],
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
    message: "[工序闸·拦]这种方式起的进程会挂成宿主子进程(" + label + "),宿主关闭即被连带杀掉,DSH重启即蒸发;双端互重启只调 E:\\Dev\\Tools\\peer_restart.py <ab|dsh|agy>，禁 WMI/wscript/VBS/手写 kill 组合",
    fixHint: "双端互重启只调 E:\\Dev\\Tools\\peer_restart.py <ab|dsh|agy>，禁 WMI/wscript/VBS/手写 kill 组合",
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
  if (BACKGROUND_OP_RE.test(clean)) return blocked("PowerShell后台操作符&", clean);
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
    if (NODE_IMPORT_RE.test(rawSeg)) return blocked("Node子进程", rawSeg);
    const hit = RESIDENT_LAUNCH_PATTERNS.find((pair) => pair[0].test(seg));
    if (hit) return blocked(hit[1], seg);
  }
  return null;
}

// run_code/code含报告字面量：只扫去注释/字面量后的真实代码，并静态还原简单工具别名后取共享提取器认定的载荷；
// 实际写非.md/.txt、补丁或未知写sink整段旧扫；无法静态解析且确有调用的动态别名直接拦；虚拟脚本继续旧扫。
const RUN_CODE_TOOLS_CALL_RE = /\btools\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/g;
const RUN_CODE_WRITE_WORD_RE = /write|edit|patch|batch|save|append|replace|create|update|delete|remove|rename/i;
const RUN_CODE_DOC_WRITE_METHODS = new Set(["write", "edit", "replace", "ops_write", "ops_edit", "write_file", "ops_write_file", "edit_file", "ops_edit_file", "ops_replace"]);
const RUN_CODE_DOC_WRITE_CALL_RE = /\btools\s*\.\s*(?:write|edit|replace|ops_write|ops_edit|write_file|ops_write_file|edit_file|ops_edit_file|ops_replace)\s*\(/gi;
const RUN_CODE_LEGACY_WRITE_RE = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream)\s*\(/i;
const RUN_CODE_TOOLS_DESTRUCT_RE = /\b(?:const|let|var)\s*\{([^}\r\n]*)\}\s*=\s*tools\b/g;
const RUN_CODE_TOOLS_ASSIGN_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*tools\s*(?:(?:\.)\s*([A-Za-z_$][\w$]*)|(\[[^\]\r\n]*\]))?\s*(?=[;,\r\n]|$)/g;
const RUN_CODE_IDENT_RE = /^[A-Za-z_$][\w$]*$/;
const RUN_CODE_TARGET_RE = /(?:file_path|filePath|target_file|path)\s*:\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|`([^`\r\n]*)`)/i;
const RUN_CODE_DOC_TARGET_RE = /\.(?:md|txt)\s*$/i;
const NODE_IMPORT_MARK = "__real_node_import__";

function escapeRegExpText(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectToolsAliases(codeOnly) {
  const named = new Map();
  const whole = new Set();
  let unknown = false;
  for (const m of codeOnly.matchAll(RUN_CODE_TOOLS_DESTRUCT_RE)) {
    for (const rawPart of String(m[1] || '').split(',')) {
      const part = rawPart.trim();
      if (!part) continue;
      if (part.startsWith('...')) { unknown = true; continue; }
      const bits = part.split('=')[0].trim().split(':').map((x) => x.trim());
      const prop = bits[0] || '';
      const local = (bits[1] || bits[0] || '').trim();
      if (!RUN_CODE_IDENT_RE.test(prop) || !RUN_CODE_IDENT_RE.test(local)) { unknown = true; continue; }
      named.set(local, prop);
    }
  }
  for (const m of codeOnly.matchAll(RUN_CODE_TOOLS_ASSIGN_RE)) {
    const local = m[1];
    if (m[2]) named.set(local, m[2]);
    else if (m[3] !== undefined) named.set(local, null);
    else whole.add(local);
  }
  return { named, whole, unknown };
}

function materializeToolsAliases(code, state) {
  let out = code;
  let rewritten = 0;
  let needBlock = Boolean(state.unknown);
  out = out.replace(/\btools\s*(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)\s*(?:\?\.)?\s*\(/g, "tools.$1(");
  if (/\btools\s*(?:\?\.)?\s*\[/.test(out)) needBlock = true;
  for (const [local, method] of state.named) {
    const callRe = new RegExp("(?<![\\w$.])" + escapeRegExpText(local) + "\\s*(?:\\?\\.)?\\s*\\(", "g");
    if (!method) {
      if (callRe.test(out)) needBlock = true;
      continue;
    }
    out = out.replace(callRe, () => {
      rewritten += 1;
      return "tools." + method + "(";
    });
  }
  for (const local of state.whole) {
    const dotRe = new RegExp("(?<![\\w$.])" + escapeRegExpText(local) + "\\s*(?:\\?\\.|\\.)\\s*([A-Za-z_$][\\w$]*)\\s*(?:\\?\\.)?\\s*\\(", "g");
    out = out.replace(dotRe, (all, method) => {
      rewritten += 1;
      if (SHELL_TOOLS.has(String(method).toLowerCase())) return "tools." + method + "(";
      needBlock = true;
      return all;
    });
    const restRe = new RegExp("(?<![\\w$.])" + escapeRegExpText(local) + "\\s*\\??\\.?\\s*\\[", "g");
    if (restRe.test(out)) needBlock = true;
  }
  return { code: out, rewritten, needBlock };
}

function hasNonDocWrite(code, codeOnly) {
  if (RUN_CODE_LEGACY_WRITE_RE.test(codeOnly)) return true;
  let hasDocCandidate = false;
  for (const m of codeOnly.matchAll(RUN_CODE_TOOLS_CALL_RE)) {
    const method = String(m[1] || '');
    if (!RUN_CODE_WRITE_WORD_RE.test(method)) continue;
    if (!RUN_CODE_DOC_WRITE_METHODS.has(method.toLowerCase())) return true;
    hasDocCandidate = true;
  }
  if (!hasDocCandidate) return false;
  for (const m of code.matchAll(RUN_CODE_DOC_WRITE_CALL_RE)) {
    const after = code.slice(m.index + m[0].length, m.index + m[0].length + 1200);
    const target = after.match(RUN_CODE_TARGET_RE);
    const targetPath = target ? (target[1] ?? target[2] ?? target[3] ?? '') : '';
    if (!target || !RUN_CODE_DOC_TARGET_RE.test(targetPath)) return true;
  }
  return false;
}

function hasRealNodeImport(cleaned) {
  const marked = cleaned.replace(new RegExp(NODE_IMPORT_RE.source, "gi"), NODE_IMPORT_MARK);
  return stripCodeLiterals(marked).includes(NODE_IMPORT_MARK);
}

function scanRunCode(code) {
  const cleaned = stripComments(String(code || ''));
  if (!cleaned) return null;
  const codeOnly = stripSafeQuoted(stripCodeLiterals(cleaned));
  const materialized = materializeToolsAliases(cleaned, collectToolsAliases(codeOnly));
  if (materialized.needBlock) return blocked("无法静态解析的工具别名调用", codeOnly);
  const scanCode = materialized.code;
  const scanCodeOnly = stripSafeQuoted(stripCodeLiterals(scanCode));
  if (hasNonDocWrite(scanCode, scanCodeOnly)) {
    if (materialized.rewritten > 0) return blocked("工具别名写入非文档或未知写调用", scanCodeOnly);
    return scanCmd(code, 0);
  }
  if (hasRealNodeImport(cleaned)) return blocked("Node子进程", cleaned);
  for (const payload of extractRunCodeShellPayloads(scanCode)) {
    const hit = scanCmd(payload, 0);
    if (hit) return hit;
  }
  return scanCmd(scanCodeOnly, 0);
}

export function check(exec) {
  // write/edit/apply_patch 的 .md/.txt 文档正文不过 shell 模式闸,防误杀正文里的进程字样
  const fp = String(exec?.arguments?.file_path ?? exec?.arguments?.path ?? exec?.arguments?.Path ?? '');
  if ((exec._tool === 'write' || exec._tool === 'edit' || exec._tool === 'apply_patch') && /\.(?:md|txt)$/i.test(fp)) return null;
  if (!SHELL_TOOLS.has(exec._tool)) return null;
  const cmd0 = exec._cmd;
  if (!cmd0) return null;
  if ((exec._tool === 'run_code' || exec._tool === 'code') && !exec._virtualScript) return scanRunCode(cmd0);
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
