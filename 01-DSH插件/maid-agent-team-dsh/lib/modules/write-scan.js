/**
 * 做什么:write-scan.js —— 写盘分类识别(纯函数只判不拦,仅服务于待命只读锁与助理轻分层,不再承担 F3 写盘拦截;依据 事项总账/方案/写盘识别规则.md)
 * 入口:classifyWrite(tool, args) → { verdict: 'write'|'suspect'|'read', hits: string[] }、_rules
 * 判据:node --check；rm/mkdir/fs.write 判 write,ls/echo "rm" 判 read,脚本执行(含 script_path)判 suspect；红＝node --check 失败或导出契约不符
 * 变更:2026-11-28(Gemini 4 Neon) 补 bash/pwsh_local/terminal_send 与 ops_*；2026-12-12(Gemini 4 Neon) 工具名取末段,补 maid_git/git.exe/node -e/heredoc 与 fs/promises 写规则
 *      2026-12-14 codeHits 先剥 JS 注释/静态字面量(保留模板插值)并移交纯 file-tool 判定给 call-gate；2026-12-17(Gemini 4 Neon) 补 execFile/spawn 数组参数与回调版 fs 规则
 *      2026-12-24 按方案 B 退役 F3 写盘闸,本模块仅保留供待命只读锁(standby=true)与助理轻分层(isAssistantAgent)调用
 * ⚠ 踩过:(暂无)
 */

// === 写入特征规则 ===
const SHELL = [
  ['redirect', /(?<![=\-])>{1,2}\s*[^\s&|>]/],
  ['amp-redirect', /&>>?\s*\S/],
  ['heredoc', /(?<!<)<<(?!<)-?\s*(?:''|""|[A-Za-z_]\w*)/],
  // verb 支持大小写不敏感、PowerShell 写盘别名 ri/ni/sc 与 [IO.File]::Write*
  ['verb', /(?:^|[;&|\r\n])\s*(?:[A-Za-z_]\w*=\S+\s+)*(?:sudo\s+)?(rm|del|erase|rmdir|rd|mv|move|cp|copy|xcopy|robocopy|mkdir|touch|tee|truncate|ln|chmod|chown|attrib|icacls|unzip|ri|ni|sc(?:\.exe)?(?!\s+(?:query|queryex|qc|qdescription|qsidtype|qfailure|qtriggerinfo|enumdepend|getdisplayname|getkeyname)\b))\b/i],
  ['tar-extract', /(?:^|[;&|\r\n])\s*(?:[A-Za-z_]\w*=\S+\s+)*(?:sudo\s+)?tar(?:\.exe)?\b[^\n;&|]*\s-x/],
  ['sed-inplace', /\bsed\b[^\n;&|]*\s-i\b/],
  ['perl-inplace', /\bperl\b[^\n;&|]*\s-i\b/],
  ['find-delete', /\bfind\b[^\n;&|]*\s-delete\b/],
  ['ps-write', /\b(Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item|Set-Item|Set-ItemProperty|Clear-Content|Expand-Archive)\b/i],
  ['ps-rest-write', /\b(?:Invoke-RestMethod|Invoke-WebRequest)\b(?=[^\n;&|]*(?:\s-Method\s+(?:Put|Post|Patch|Delete)\b|\s-Body\b))/i],
  ['gh-write', /\bgh\s+(?:api\b(?=[^\n;&|]*(?:\s(?:-X|--method)(?:=|\s+)(?:PUT|POST|PATCH|DELETE)\b|\s(?:-f|-F|--field|--raw-field|--input)\b))|(?:issue|pr|release)\s+create\b)/i],
  ['curl-write', /\bcurl(?:\.exe)?\b(?=[^\n;&|]*(?:\s(?:-X|--request)(?:=|\s+)(?:PUT|POST|PATCH|DELETE)\b|\s(?:-d|--data(?:-[a-z]+)?|-F|--form)\b))/i],
  ['dotnet-io-write', /\[(?:System\.)?IO\.File\]::(?:Write\w*|Append\w*|Delete|Move|Copy|Create)\b/i],
  // 跳过 -C/-c/--git-dir/--work-tree(含空格形式)等全局选项; 只读 git fetch(无 -f/--force)、tag -l 与 stash list 不算写
  ['git-write', /\bgit(?:\.exe)?\b(?:\s+(?:-[Cc]\s+\S+|--git-dir(?:=|\s+)\S+|--work-tree(?:=|\s+)\S+|--no-pager|--paginate|--bare))*\s+(?:add|commit|rm|mv|restore|reset|clean|apply|merge|rebase|cherry-pick|revert|push|pull|fetch(?=[^\n;&|]*\s(?:-f|--force)\b)|clone|init|switch|checkout|gc|prune|update-ref|branch\s+(?:-[dD]|--delete)|stash(?!\s+(?:list|show)\b)|tag(?!\s+(?:-l|--list)\b))\b/i],
  ['git-output', /\bgit(?:\.exe)?\b[^\n;&|]*\s(?:--output(?:=|\s+)|-o\s+)\S/i],
  ['dd-write', /\bdd\s+if=/],
];
const CODE = [
  ['fs-write', /\b(writeFileSync|writeFile|writeSync|appendFileSync|appendFile|createWriteStream|mkdirSync|rmSync|unlinkSync|renameSync|copyFileSync|cpSync|rmdirSync|truncateSync|chmodSync|chownSync|symlinkSync|linkSync)\b/],
  ['fs-cb-write', /\bfs\.(?:rm|rmdir|unlink|rename|mkdir|copyFile|cp|truncate|chmod|chown|symlink|link|write)\s*\(/],
  ['fs-promise-write', /\b(?:fs\.promises|fsp)\.(writeFile|appendFile|mkdir|rm|rmdir|unlink|rename|copyFile|cp|truncate|chmod|chown|symlink|link|open)\s*\(/],
  ['fs-promises-fn', /['"](?:node:)?fs\/promises['"][\s\S]{0,2000}?\b(?:writeFile|appendFile|mkdir|rm|rmdir|unlink|rename|copyFile|cp|truncate|chmod|chown|symlink|link|open)\b/],
  ['open-write', /\bopenSync\s*\([^)]*['"][wa]/],
  ['python-write', /\b(open\s*\([^)]*['"][wax]|write_text|write_bytes|json\.dump|pickle\.dump|shutil\.(copy|move|rmtree)|os\.(remove|unlink|rename|mkdir|makedirs|rmdir|system)|subprocess\.(?:run|Popen|call|check_call|check_output)\s*\(|sqlite3\.connect\s*\((?![^)]*mode=ro))|\.commit\s*\(|\.unlink\s*\(/],
  ['db-write', /\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+TABLE|DROP\s+TABLE|ALTER\s+TABLE)\b/i],
  ['sqlite-api', /\b\w+\.(run|exec)\s*\(\s*['"]\s*(INSERT|UPDATE|DELETE|CREATE|DROP|ALTER)/i],
  // 覆盖 ops_write_file/ops_edit_file/ops_remove/apply_patch; tools.pwsh/bash 由 CMD_FIELD 拆壳后按实际命令判写,不无条件拦只读命令
  ['tools-write', /\btools\.(write|edit|ops_write_file|ops_edit_file|ops_replace|ops_remove|ops_batch|apply_patch)\s*\(/],
  ['tools-terminal', /\btools\.(terminal_send|terminal_open)\s*\(/],
  ['tools-terminal-bracket', /\btools\[['"](terminal_send|terminal_open)['"]\]\s*\(/],
  ['tools-write-bracket', /\btools\[['"](write|edit|ops_write_file|ops_edit_file|ops_replace|ops_remove|ops_batch|apply_patch)['"]\]\s*\(/],
];
const TOOL_SHELL_CALL = /\btools(?:\.(pwsh|pwsh_local|bash|ops_bash|ops_run_background|shell|cmd|run_command|exec)|\[['"](pwsh|pwsh_local|bash|ops_bash|ops_run_background|shell|cmd|run_command|exec)['"]\])\s*\(/g;
const EXEC_CALL = /\b(execSync|exec|spawnSync|spawn|execFile|execFileSync)\s*\(\s*(['"`])((?:\\.|(?!\2)[\s\S]){0,2000})\2/g;
const EXEC_ARRAY_CALL = /\b(?:spawnSync|spawn|execFile|execFileSync)\s*\(\s*(['"`])([^'"`\r\n]{1,200})\1\s*,\s*\[([\s\S]{0,2000}?)\]/g;
// 忽略 2>$null/2>Nul 等空设备重定向误报(大小写不敏感且限词尾边界)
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

// === Shell命令解析 ===
function stripQuotes(s) {
  return String(s).replace(/'(?:[^'\\]|\\.)*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""');
}

/** 取子解释器-c/-e后面那段真文本(最多3层):shell类返回命令,node/python/py类返回代码 */
function wrapperParts(text, depth = 0) {
  const s = String(text ?? '');
  if (depth > 3) return [];
  const out = [];
  // 覆盖 powershell/pwsh/py 与 -X utf8 等前置选项解析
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
  // 引号先剥再判命令位; 带子解释器时把 -c/-e 后的内容一并扫描
  //   shell 类按命令行扫, node/python 类按代码扫(引号里的 'w' 是代码语法, 剥了就看不出写盘)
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

/** 剥离JS注释与字符串/正则字面量:bare去掉注释和静态字面量内容(查标识符类规则),noComments只去注释(查依赖引号内文本的规则与exec参数字符串);模板字面量只剥静态段,插值表达式保留进bare */
// === 代码噪声剥离 ===
function stripJsCodeNoise(code) {
  const src = String(code ?? '');
  const n = src.length;
  const BT = String.fromCharCode(96);
  const prevSig = (s) => { let j = s.length - 1; while (j >= 0 && /\s/.test(s[j])) j -= 1; return j >= 0 ? s[j] : ''; };
  const regexAllowed = (s) => {
    const p = prevSig(s);
    if (!p) return true;
    if ('(,=:[!&|?{};+*-%^~<>'.includes(p)) return true;
    const m = /([A-Za-z_$][\w$]*)\s*$/.exec(s);
    return Boolean(m && /^(?:return|case|throw|typeof|instanceof|in|of|delete|void|new|await|yield|else|do)$/.test(m[1]));
  };
  function scanCode(from, stopOnBrace) {
    let bare = '';
    let noComments = '';
    let braceDepth = 0;
    let i = from;
    while (i < n) {
      const ch = src[i];
      const next = src[i + 1];
      if (stopOnBrace && ch === '}' && braceDepth === 0) return { bare, noComments, next: i + 1 };
      if (stopOnBrace) {
        if (ch === '{') braceDepth += 1;
        else if (ch === '}') braceDepth -= 1;
      }
      if (ch === '/' && next === '/') {
        i += 2;
        while (i < n && src[i] !== '\n') i += 1;
        bare += ' '; noComments += ' ';
        continue;
      }
      if (ch === '/' && next === '*') {
        i += 2;
        while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] === '\n') { bare += '\n'; noComments += '\n'; } i += 1; }
        i += 2;
        bare += ' '; noComments += ' ';
        continue;
      }
      if (ch === '"' || ch === "'") {
        const q = ch; let j = i + 1;
        while (j < n) {
          if (src[j] === '\\') { j += 2; continue; }
          if (src[j] === q) { j += 1; break; }
          if (src[j] === '\n') break;
          j += 1;
        }
        noComments += src.slice(i, j);
        bare += q + q;
        i = j;
        continue;
      }
      if (ch === BT) {
        // 模板字面量扫描出未转义插值起点, 用递归花括号深度吸收可执行表达式(支持嵌套 {}、引号与嵌套模板), 只剥纯静态段
        let j = i + 1;
        let raw = BT;
        let bareTpl = BT + BT;
        while (j < n) {
          let k = j;
          while (k < n) {
            if (src[k] === '\\') { k += 2; continue; }
            if (src[k] === BT || (src[k] === '$' && src[k + 1] === '{')) break;
            k += 1;
          }
          raw += src.slice(j, k);
          if (k >= n) { j = n; break; }
          if (src[k] === BT) { raw += BT; j = k + 1; break; }
          raw += '$' + '{';
          const inner = scanCode(k + 2, true);
          raw += inner.noComments + '}';
          bareTpl += ' ' + inner.bare + ' ';
          j = inner.next;
        }
        noComments += raw;
        bare += bareTpl;
        i = j;
        continue;
      }
      if (ch === '/' && regexAllowed(noComments)) {
        let j = i + 1, inClass = false;
        while (j < n) {
          const c = src[j];
          if (c === '\\') { j += 2; continue; }
          if (c === '[') inClass = true;
          else if (c === ']') inClass = false;
          else if (c === '/' && !inClass) { j += 1; break; }
          else if (c === '\n') break;
          j += 1;
        }
        while (j < n && /[a-z]/i.test(src[j])) j += 1;
        noComments += src.slice(i, j);
        bare += ' ';
        i = j;
        continue;
      }
      bare += ch; noComments += ch; i += 1;
    }
    return { bare, noComments, next: i };
  }
  return scanCode(0, false);
}

/** 依赖引号内文本的规则(模式串/import说明符/SQL/括号取属性名)对去注释文本判;其余标识符类规则对剥净文本判 */
const STRING_DEPENDENT = new Set(['fs-promises-fn', 'open-write', 'python-write', 'db-write', 'sqlite-api', 'tools-write-bracket', 'tools-terminal-bracket']);

function decodeJsEscapes(s) {
  return String(s ?? '').replace(/\\([nrt'"`\\])/g, (_, c) => (c === 'n' ? '\n' : c === 'r' ? '\r' : c === 't' ? '\t' : c));
}

/** 扫描平衡括号/引号,返回闭合位置(不含越界) */
function scanBalancedEnd(src, start, openCh, closeCh) {
  let depth = 0;
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      i += 1;
      while (i < src.length) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === q) break;
        i += 1;
      }
      continue;
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 从 tools.(pwsh|bash|ops_bash|...)(...) 提取顶层对象参数字段,避免字符串内逗号/花括号截断 */
function extractToolShellFields(noComments) {
  const fields = [];
  for (const m of noComments.matchAll(TOOL_SHELL_CALL)) {
    const openParen = m.index + m[0].length - 1;
    const closeParen = scanBalancedEnd(noComments, openParen, '(', ')');
    const inner = (closeParen > openParen ? noComments.slice(openParen + 1, closeParen) : noComments.slice(openParen + 1)).trim();
    if (!inner) continue;
    if (inner[0] !== '{') {
      // 直接传变量或非对象参数(如 tools.bash(cmd))无法静态判定,按动态命令处理
      fields.push({ key: 'command', expr: inner });
      continue;
    }
    const closeBrace = scanBalancedEnd(inner, 0, '{', '}');
    const objBody = closeBrace > 0 ? inner.slice(1, closeBrace) : inner.slice(1);
    // 按顶层逗号拆出属性(跳过嵌套引号/括号/花括号)
    const props = [];
    let segStart = 0;
    let dParen = 0, dBrace = 0, dBrack = 0;
    for (let i = 0; i < objBody.length; i += 1) {
      const ch = objBody[i];
      if (ch === "'" || ch === '"' || ch === '`') {
        const q = ch; i += 1;
        while (i < objBody.length) {
          if (objBody[i] === '\\') { i += 2; continue; }
          if (objBody[i] === q) break;
          i += 1;
        }
        continue;
      }
      if (ch === '(') dParen += 1;
      else if (ch === ')') dParen = Math.max(0, dParen - 1);
      else if (ch === '{') dBrace += 1;
      else if (ch === '}') dBrace = Math.max(0, dBrace - 1);
      else if (ch === '[') dBrack += 1;
      else if (ch === ']') dBrack = Math.max(0, dBrack - 1);
      else if (ch === ',' && dParen === 0 && dBrace === 0 && dBrack === 0) {
        props.push(objBody.slice(segStart, i));
        segStart = i + 1;
      }
    }
    props.push(objBody.slice(segStart));
    for (const rawProp of props) {
      const p = rawProp.trim();
      if (!p) continue;
      const pm = /^(?:['"])?(command|cmd|script|script_path)(?:['"])?\s*:\s*([\s\S]+)$/.exec(p);
      if (pm) fields.push({ key: pm[1], expr: pm[2].trim() });
      else if (/^(?:command|cmd|script|script_path)$/.test(p)) fields.push({ key: p, expr: p });
    }
  }
  return fields;
}

/** 剥离 JS 字符串字面量外层引号(含拼接段),区分静态字面量与动态表达式 */
function unwrapCmdExpr(expr) {
  const s = String(expr ?? '').trim();
  const singleLit = /^(['"])((?:\\.|(?!\1)[\s\S])*)\1$/.exec(s);
  if (singleLit) {
    return { text: decodeJsEscapes(singleLit[2]), dynamic: false };
  }
  const tplLit = /^`((?:\\.|[^`])*)`$/.exec(s);
  if (tplLit) {
    const hasInterp = /(?:^|[^\\])\$\{/.test(tplLit[1]);
    return { text: decodeJsEscapes(tplLit[1]), dynamic: hasInterp };
  }
  // 检查是否为纯字面量拼接('a' + 'b')还是混入动态变量('rm -rf ' + p / cmd)
  const parts = [];
  const litRe = /(['"`])((?:\\.|(?!\1)[\s\S])*)\1/g;
  let hasInterp = false;
  for (const sm of s.matchAll(litRe)) {
    if (sm[1] === '`' && /(?:^|[^\\])\$\{/.test(sm[2])) hasInterp = true;
    parts.push(decodeJsEscapes(sm[2]));
  }
  const remainder = s.replace(litRe, '').replace(/[+\s()]/g, '');
  const dynamic = hasInterp || remainder.length > 0 || parts.length === 0;
  return { text: parts.join(' '), dynamic };
}

function codeScan(code) {
  const { bare, noComments } = stripJsCodeNoise(code);
  const out = [];
  const suspect = [];
  for (const [name, re] of CODE) {
    const hay = STRING_DEPENDENT.has(name) ? noComments : bare;
    if (!re.test(hay)) continue;
    out.push(name);
  }
  for (const f of extractToolShellFields(noComments)) {
    if (f.key === 'script_path') {
      suspect.push('script_path');
      continue;
    }
    const { text, dynamic } = unwrapCmdExpr(f.expr);
    if (text && shellHits(text).length) {
      out.push('cmd-string');
    } else if (text && ENCODED_CMD.test(text)) {
      suspect.push('encoded-command');
    } else if (dynamic) {
      suspect.push('dynamic-cmd');
    }
  }
  for (const m of noComments.matchAll(EXEC_CALL)) {
    const before = noComments.slice(Math.max(0, m.index - 24), m.index);
    // 跳过正则字面量调用 /foo/.exec("...")
    if (/\/[gimsuyd]*\s*\.\s*$/.test(before)) continue;
    if (shellHits(decodeJsEscapes(m[3])).length) out.push('exec-string');
  }
  for (const m of noComments.matchAll(EXEC_ARRAY_CALL)) {
    const bin = m[2];
    const items = [];
    for (const sm of m[3].matchAll(/(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)) {
      items.push(decodeJsEscapes(sm[2]));
    }
    const joined = [bin, ...items.map((a) => (/\s/.test(a) ? '"' + a.replace(/"/g, '\\"') + '"' : a))].join(' ');
    if (shellHits(joined).length) out.push('exec-array');
  }
  return { write: [...new Set(out)], suspect: [...new Set(suspect)] };
}

// === 写入分类主入口 ===
export function classifyWrite(tool, rawArgs = {}) {
  const args = (rawArgs && typeof rawArgs === 'object') ? rawArgs : {};
  const tn = String(tool ?? '');
  // 工具名按 [:/.] 统一取末段再小写比对
  const shortTn = tn.split(/[:/.]/).pop().toLowerCase();
  if (shortTn === 'maid_git') {
    const act = String(args?.action ?? '').trim().toLowerCase();
    if (act === 'commit') return { verdict: 'write', hits: ['maid-git-commit'] };
    return { verdict: 'read', hits: [] };
  }
  if (SHELL_TOOLS.has(shortTn)) {
    // 读取 args.text 覆盖 terminal_send 写盘入口
    const cmd = String(args.command ?? args.cmd ?? args.script ?? args.text ?? '');
    // script_path 也是执行入口(ops_bash 支持)，无法静态判断写盘则按 suspect 处理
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
    const scanned = codeScan(code);
    if (scanned.write.length) return { verdict: 'write', hits: scanned.write };
    if (scanned.suspect.length) return { verdict: 'suspect', hits: scanned.suspect };
    if (opaqueScript(code)) return { verdict: 'suspect', hits: ['opaque-script'] };
    return { verdict: 'read', hits: [] };
  }
  // write/edit 等文件工具纳入识别面，拦截策略由 call-gate 的 file-tool 分支决定
  if (FILE_WRITE_TOOLS.has(shortTn)) return { verdict: 'write', hits: ['file-tool'] };
  return { verdict: 'read', hits: [] };
}

export const _rules = { SHELL, CODE };
