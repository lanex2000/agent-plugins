/**
 * 做什么:write-scan.js —— 工序闸F3的写盘识别(只判不拦，调用方决定拦/警告)
 * 入口:classifyWrite(tool, args) → { verdict: 'write'|'suspect'|'read', hits: string[] }
 * 依据:事项总账/方案/写盘识别规则.md(2026-11-02，14 天calls日志实测)
 * 判据:node --check；rm/mkdir/fs.write判write，ls/echo "rm" 判read，脚本执行(含script_path)判suspect；红＝node --check失败或导出契约不符
 * 变更:2026-11-02 T76补头
 * 2026-11-28(Gemini 4 Neon): 补齐bash/pwsh_local/terminal_send与ops_*写盘工具识别(判据:node --check)
 * 2026-12-12(小Neon DSH-C): 工具名按[:/.]取末段；补maid_git(commit)、git.exe(/i)、node --eval/--print、heredoc与独立fs/promises写规则
 * 边界:不做IO、不改状态；规则只判文本
 * ⚠ 踩过:(暂无)
 */

const SHELL = [
  ['redirect', /(?<![=\-])>{1,2}\s*[^\s&|>]/],
  ['amp-redirect', /&>>?\s*\S/],
  ['heredoc', /(?<!<)<<(?!<)-?\s*(?:''|""|[A-Za-z_]\w*)/],
  // 2026-12-02(Gemini 4 Neon):verb补/i与PowerShell写盘别名ri/ni/sc,补[IO.File]::Write*
  ['verb', /(?:^|[;&|\r\n])\s*(?:[A-Za-z_]\w*=\S+\s+)*(?:sudo\s+)?(rm|del|erase|rmdir|rd|mv|move|cp|copy|xcopy|robocopy|mkdir|touch|tee|truncate|ln|chmod|chown|attrib|icacls|unzip|ri|ni|sc(?:\.exe)?(?!\s+(?:query|queryex|qc|qdescription|qsidtype|qfailure|qtriggerinfo|enumdepend|getdisplayname|getkeyname)\b))\b/i],
  ['tar-extract', /\btar\b[^\n]*\s-x/],
  ['sed-inplace', /\bsed\b[^\n]*\s-i\b/],
  ['ps-write', /\b(Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item|Set-ItemProperty|Clear-Content|Expand-Archive)\b/i],
  ['dotnet-io-write', /\[(?:System\.)?IO\.File\]::(?:Write\w*|Append\w*|Delete|Move|Copy|Create)\b/i],
  // 2026-11-30(修):跳过-C/-c/--git-dir这类全局选项;tag -l与stash list是只读,不算写;2026-12-12补git.exe与/i
  ['git-write', /\bgit(?:\.exe)?\b(?:\s+(?:-[Cc]\s+\S+|--git-dir=\S+|--work-tree=\S+|--no-pager|--paginate|--bare))*\s+(?:add|commit|rm|mv|restore|reset|clean|apply|merge|rebase|cherry-pick|revert|push|pull|fetch|clone|init|switch|checkout|gc|prune|stash(?!\s+(?:list|show)\b)|tag(?!\s+(?:-l|--list)\b))\b/i],
  ['dd-write', /\bdd\s+if=/],
];
const CODE = [
  ['fs-write', /\b(writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|mkdirSync|rmSync|unlinkSync|renameSync|copyFileSync|cpSync|rmdirSync|truncateSync|chmodSync|chownSync)\b/],
  ['fs-promise-write', /\b(?:fs\.promises|fsp)\.(writeFile|appendFile|mkdir|rm|rmdir|unlink|rename|copyFile|cp|truncate|chmod|chown|open)\s*\(/],
  ['fs-promises-fn', /['"](?:node:)?fs\/promises['"][\s\S]{0,2000}?\b(?:writeFile|appendFile|mkdir|rm|rmdir|unlink|rename|copyFile|cp|truncate|chmod|chown|open)\b/],
  ['open-write', /\bopenSync\s*\([^)]*['"][wa]/],
  ['python-write', /\b(open\s*\([^)]*['"][wax]|write_text|write_bytes|json\.dump|pickle\.dump|shutil\.(copy|move|rmtree)|os\.(remove|unlink|rename|mkdir|makedirs|rmdir))\b/],
  ['db-write', /\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+TABLE|DROP\s+TABLE|ALTER\s+TABLE)\b/i],
  ['sqlite-api', /\b\w+\.(run|exec)\s*\(\s*['"]\s*(INSERT|UPDATE|DELETE|CREATE|DROP|ALTER)/i],
  // 2026-12-02(Gemini 4 Neon):补ops_write_file/ops_edit_file/ops_remove/apply_patch
  ['tools-write', /\btools\.(write|edit|ops_write_file|ops_edit_file|ops_replace|ops_remove|ops_batch|apply_patch)\s*\(/],
  ['tools-terminal', /\btools\.(terminal_send|terminal_open)\s*\(/],
  ['tools-write-bracket', /\btools\[['"](write|edit|ops_write_file|ops_edit_file|ops_replace|ops_remove|ops_batch|apply_patch)['"]\]\s*\(/],
];
const CMD_FIELD = /\bcommand\s*:\s*([\s\S]{0,4000}?)(?=,\s*\w+\s*:|\}\s*\)|$)/g;
const EXEC_CALL = /\b(execSync|exec|spawnSync|spawn|execFile|execFileSync)\s*\(\s*(['"`])([\s\S]{0,2000}?)\2/g;
// 2026-12-02(Gemini 4 Neon):忽略2>$null/2>Nul重定向误报(大小写不敏感且限词尾边界)
const NULLISH = /(^|[\s;&|])([\d*]?)>>?\s*('?)(\/dev\/null|nul|\$null)\3(?=$|[\s;&|)])/gi;
const ENCODED_CMD = /\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]*?\s-(?:e|ec|enc|encodedcommand)\b/i;
const WRAPPER_SPECS = [
  { code: false, re: /\b(?:bash|sh|zsh)(?:\.exe)?(?:\s+-[A-Za-z]+)*\s+-[a-z]*c\s+("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi },
  { code: false, re: /\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]*?-(?:Command|c)\s+("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi },
  { code: false, re: /\bcmd(?:\.exe)?(?:\s+\/[a-zA-Z])*\s+\/c\s+("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi },
  { code: true, re: /\b(?:python3?|py)(?:\.exe)?(?:\s+(?:-[A-Za-z0-9]+(?:\s+[^\s"'-]\S*)?|--[A-Za-z0-9-]+(?:=\S+)?))*\s+-c\s+("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi },
  { code: true, re: /\bnode(?:\.exe)?(?:\s+(?:-[A-Za-z0-9]+|--[A-Za-z0-9-]+(?:=\S+)?))*\s+(?:-[ep]|--eval(?:=|\s+)|--print(?:=|\s+))\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi },
];
const SHELL_TOOLS = new Set(['ops_run_background', 'ops_bash', 'pwsh', 'pwsh_local', 'bash', 'terminal_send', 'cmd', 'run_command', 'shell', 'exec']);
const FILE_WRITE_TOOLS = new Set(['write', 'edit', 'write_file', 'edit_file', 'create_file', 'delete_file', 'remove_file', 'patch_file', 'ops_write_file', 'ops_edit_file', 'ops_replace', 'ops_remove', 'ops_batch', 'apply_patch']);

function stripQuotes(s) {
  return String(s).replace(/'(?:[^'\\]|\\.)*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""');
}

/** 取子解释器-c/-e后面那段真文本(最多3层):shell类返回命令,node/python/py类返回代码 */
function wrapperParts(text, depth = 0) {
  const s = String(text ?? '');
  if (depth > 3) return [];
  const out = [];
  // 2026-12-02(Gemini 4 Neon):补powershell/pwsh/py与-X utf8等前置选项解析
  for (const spec of WRAPPER_SPECS) {
    for (const m of s.matchAll(spec.re)) {
      const inner = String(m[1] || '').slice(1, -1);
      if (!inner) continue;
      out.push({ text: inner, code: spec.code });
      for (const deeper of wrapperParts(inner, depth + 1)) out.push(deeper);
    }
  }
  return out;
}

function shellHits(cmd) {
  const raw = String(cmd ?? '');
  const out = [];
  // 2026-11-30(修):引号先剥再判命令位;带子解释器时把-c/-e后面那段也扫一遍
  //   shell类按命令行扫,node/python类按代码扫(引号里的 'w' 是代码语法,剥了就看不出写盘)
  const parts = [{ text: raw, code: false }];
  for (const p of wrapperParts(raw)) parts.push(p);
  for (const part of parts) {
    const shellText = stripQuotes(part.text).replace(NULLISH, '$1');
    if (part.code) {
      for (const [name, re] of CODE) if (re.test(part.text)) out.push('inline:' + name);
      continue;
    }
    for (const [name, re] of SHELL) if (re.test(shellText)) out.push(name);
  }
  return [...new Set(out)];
}

function opaqueScript(text) {
  return /\b(bash|node|pwsh|powershell|python3?|py)(?:\.exe)?\b[^\n]{0,100}\.(sh|mjs|js|ps1|py)\b/i.test(String(text ?? ''));
}

function codeHits(code) {
  const out = [];
  for (const [name, re] of CODE) if (re.test(code)) out.push(name);
  for (const m of code.matchAll(CMD_FIELD)) if (shellHits(m[1]).length) out.push('cmd-string');
  for (const m of code.matchAll(EXEC_CALL)) if (shellHits(m[3]).length) out.push('exec-string');
  return [...new Set(out)];
}

export function classifyWrite(tool, args = {}) {
  const tn = String(tool ?? '');
  // 工具名按 [:/.] 统一取末段再小写比对
  const shortTn = tn.split(/[:/.]/).pop().toLowerCase();
  if (shortTn === 'maid_git') {
    const act = String(args?.action ?? '').trim().toLowerCase();
    if (act === 'commit') return { verdict: 'write', hits: ['maid-git-commit'] };
    return { verdict: 'read', hits: [] };
  }
  if (SHELL_TOOLS.has(shortTn)) {
    // 2026-12-01(Gemini 4 Neon):补读args.text，修复terminal_send写盘绕过F3写盘闸的P0漏洞
    const cmd = String(args.command ?? args.cmd ?? args.script ?? args.text ?? '');
    // 2026-11-24:script_path也是执行入口(ops_bash支持)——原来只读command/script ⇒ 跑脚本文件时判成read
    const byFile = String(args.script_path ?? '').trim();
    if (byFile) return { verdict: 'suspect', hits: ['script_path'] };
    const hits = shellHits(cmd);
    if (hits.length) return { verdict: 'write', hits };
    if (ENCODED_CMD.test(cmd)) return { verdict: 'suspect', hits: ['encoded-command'] };
    if (opaqueScript(cmd)) return { verdict: 'suspect', hits: ['opaque-script'] };
    return { verdict: 'read', hits: [] };
  }
  if (shortTn === 'run_code') {
    const code = String(args.code ?? '');
    const hits = codeHits(code);
    if (hits.length) return { verdict: 'write', hits };
    if (opaqueScript(code)) return { verdict: 'suspect', hits: ['opaque-script'] };
    return { verdict: 'read', hits: [] };
  }
  // 2026-11-26(D-1):write/edit也是写盘面——原来落到:read，F3整段看不见；只收进识别面，
  //   拦不拦由call-gate的file-tool分支决定(当前只报不拦,升block需大人点头)。
  if (FILE_WRITE_TOOLS.has(shortTn)) return { verdict: 'write', hits: ['file-tool'] };
  return { verdict: 'read', hits: [] };
}

export const _rules = { SHELL, CODE };
