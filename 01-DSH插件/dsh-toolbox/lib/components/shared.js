/**
 * 做什么:components/shared.js —— 拦截链共用的工具名口径、路径提取、OK标志判定、命令提取、安全引号剥离与Map限容
 * 入口:COMMAND_TOOLS、SHELL_TOOLS、JOB_TOOLS、READ_TOOLS、WRITE_INVALIDATE_TOOLS、shortName、toolName、cmdText、splitKeepingDelims、commandSegments、resolveAnyPath、normPath、extractReadPaths、extractWritePaths、hasOkFlag、stripComments、stripSafeQuoted、trimMap、stripDocHeredoc
 * 判据:node --check本文件；各闸探针用例读数不变(名单逐值同旧实现)
 * 变更:2026-11-23 建:命令工具集与作业结果集原来在四件里各写一份，抽成单一真源
 * 2026-11-30(Gemini 4 Neon): 统一抽出toolName/cmdText/stripSafeQuoted/trimMap供各闸复用,消除工具名漏读、引号误拦与Map泄漏
 * 2026-12-02(Gemini 4 Neon): 修复Windows路径尾\"吞段绕过(DSH-P0-3),禁止echo剥离跨&&/||/|/;吞并后续命令,并抽出stripComments供等待闸复用
 * 2026-12-12(Gemini 4 Neon): 收口READ_TOOLS/WRITE_INVALIDATE_TOOLS/SHELL_TOOLS、extractReadPaths/extractWritePaths与hasOkFlag单一真源
 * ⚠ 踩过:名单只许加不许改语义——删错一个名字就是某类工具整片漏拦
 */

import { isAbsolute, resolve, win32 } from 'node:path';

/** 承载命令的工具(各闸公共底子；子集自行再加ops_run_background/run_code) */
// 2026-11-29:补run_command/shell/cmd/exec——宿主换工具名时整串护栏不会空
export const COMMAND_TOOLS = ['bash', 'pwsh', 'pwsh_local', 'ops_bash', 'terminal_send', 'run_command', 'shell', 'cmd', 'exec'];

/** 命令+后台+代码执行工具全集 */
export const SHELL_TOOLS = new Set([...COMMAND_TOOLS, 'ops_run_background', 'run_code', 'code']);

/** 取作业结果的工具(等待闸与轮询闸只看这两件) */
export const JOB_TOOLS = new Set(['job_output', 'ops_job_output']);

/** 读文件工具全集(read-cache/repeat-guard/guards共用单一真源) */
export const READ_TOOLS = new Set([
  'read',
  'read_file',
  'ops_read_file',
  'ops_read_files',
  'ops_inspect_local_file',
  'view_file',
]);

/** 写/改文件工具全集(含ops_batch与apply_patch,供写失效与连改统计共用) */
export const WRITE_INVALIDATE_TOOLS = new Set([
  'write',
  'write_file',
  'ops_write_file',
  'edit',
  'edit_file',
  'ops_edit_file',
  'ops_replace',
  'create_file',
  'save_file',
  'ops_batch',
  'apply_patch',
]);

/** 工具名取末段并小写(宿主可能带前缀) */
export function shortName(name) {
  const n = String(name || '').toLowerCase();
  return n.includes('/') ? n.split('/').pop() : n;
}

/** 统一取工具末段名:同时兼容exec.name与exec.tool.name(Gemini 4 Neon) */
export function toolName(exec) {
  return shortName(exec?.name ?? exec?.tool?.name ?? '');
}

/** 统一提取命令/脚本文本(Gemini 4 Neon) */
export function cmdText(args) {
  const a = args && typeof args === 'object' ? args : {};
  return String(a.command ?? a.cmd ?? a.code ?? a.script ?? a.text ?? '');
}

/** 判断双引号内的\"是否属于Windows路径尾反斜杠闭合(而非POSIX转义引号)(Gemini 4 Neon) */
function isWinPathClosingBackslash(s, i, _curQuoted) {
  if (s[i] !== '\\' || s[i + 1] !== '"') return false;
  // 2026-12-03(Gemini 4 Neon):\"后紧跟空白或命令分隔符(&&/||/|/;)且前段非偶数反斜杠时视作闭合引号,封堵echo "foo\" && rm -rf绕过
  let bs = 0;
  for (let k = i; k >= 0 && s[k] === '\\'; k -= 1) bs += 1;
  if (bs % 2 === 0) return false;
  return i + 2 >= s.length || /^(?:\s|&&|\|\||[|;\n])/.test(s.slice(i + 2));
}

/** 按引号边界切分命令段并保留分隔符,供stripSafeQuoted与各闸按段精准切分(Gemini 4 Neon) */
export function splitKeepingDelims(s) {
  const tokens = [];
  let cur = '';
  let q = '';
  let qBuf = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (q) {
      cur += ch;
      qBuf += ch;
      if (ch === '\\' && q === '"' && i + 1 < s.length) {
        if (!isWinPathClosingBackslash(s, i, qBuf)) {
          i += 1;
          cur += s[i];
          qBuf += s[i];
        }
      } else if (ch === q) {
        q = '';
        qBuf = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      qBuf = ch;
      cur += ch;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '&' || ch === '|') {
      if (cur) { tokens.push({ type: 'seg', text: cur }); cur = ''; }
      let delim = ch;
      if ((ch === '&' || ch === '|') && s[i + 1] === ch) {
        delim += ch;
        i += 1;
      }
      tokens.push({ type: 'delim', text: delim });
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push({ type: 'seg', text: cur });
  return tokens;
}

/** 引号感知按命令段切分并返回去空段数组,供各护栏复用(Gemini 4 Neon) */
export function commandSegments(s) {
  return splitKeepingDelims(String(s || ''))
    .filter((t) => t.type === 'seg')
    .map((t) => t.text.trim())
    .filter(Boolean);
}

/** 跨平台路径消解:兼容Windows盘符路径与POSIX路径,消除..绕过(Gemini 4 Neon) */
export function resolveAnyPath(p, base = '') {
  const s = String(p || '');
  if (!s) return '';
  if (/^[A-Za-z]:[\\/]/.test(s)) return win32.resolve(s);
  if (base && /^[A-Za-z]:[\\/]/.test(base) && !isAbsolute(s)) return win32.resolve(base, s);
  return isAbsolute(s) ? resolve(s) : (base ? resolve(base, s) : resolve(s));
}

/** 路径消解并统一斜杠小写,供缓存与写失效键对齐 */
export function normPath(rawPath, base = '') {
  const resolved = resolveAnyPath(rawPath, base);
  return resolved ? resolved.replace(/\\/g, '/').toLowerCase() : '';
}

/** 提取读工具涉及的全部去重原始路径(兼容单文件与ops_read_files批量参数) */
export function extractReadPaths(input) {
  const a = input && typeof input === 'object'
    ? (input.arguments && typeof input.arguments === 'object' ? input.arguments : input)
    : {};
  const out = [];
  const add = (v) => {
    if (typeof v === 'string' && v.trim()) out.push(v.trim());
  };
  add(a.path ?? a.file_path ?? a.filePath ?? a.AbsolutePath ?? a.target_file);
  if (Array.isArray(a.files)) {
    for (const f of a.files) {
      if (typeof f === 'string') add(f);
      else if (f && typeof f === 'object') add(f.path ?? f.file_path ?? f.filePath ?? f.AbsolutePath ?? f.target_file);
    }
  }
  if (Array.isArray(a.paths)) {
    for (const p of a.paths) add(p);
  }
  return [...new Set(out)];
}

/** 提取写盘工具涉及的全部路径(覆盖单文件写入、ops_batch与apply_patch;normalize=false时保留resolve原大小写) */
export function extractWritePaths(exec, { normalize = true, tools = WRITE_INVALIDATE_TOOLS } = {}) {
  const name = exec?._tool || toolName(exec);
  if (!tools.has(name)) return [];
  const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
  const base = String(args.cwd || args.workdir || exec?.cwd || '');
  const out = [];
  const seen = new Set();
  const add = (raw) => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    const resolved = resolveAnyPath(raw.trim(), base);
    if (!resolved) return;
    const key = resolved.replace(/\\/g, '/').toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(normalize ? key : resolved);
  };
  add(args.file_path ?? args.filePath ?? args.path ?? args.target_file ?? '');
  if (name === 'ops_batch') {
    const ops = Array.isArray(args.operations) ? args.operations
      : (Array.isArray(args.ops) ? args.ops : (Array.isArray(args.edits) ? args.edits : []));
    for (const op of ops) {
      if (!op || typeof op !== 'object') continue;
      add(op.path ?? op.file_path ?? op.filePath ?? op.file ?? op.target_file ?? '');
    }
  } else if (name === 'apply_patch') {
    const raw = String(args.patch ?? args.input ?? args.diff ?? args.content ?? '');
    for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
      const m1 = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+?)\s*$/.exec(line);
      if (m1) { add(m1[1]); continue; }
      const m2 = /^\*\*\*\s+Move\s+to:\s*(.+?)\s*$/.exec(line);
      if (m2) { add(m2[1]); continue; }
      const m3 = /^\+\+\+\s+(?:b\/)?(.+?)(?:\t.*)?$/.exec(line);
      if (m3 && m3[1].trim() !== '/dev/null') add(m3[1]);
    }
  }
  return out;
}

/** 统一豁免标志判定:先stripComments防注释绕过,同时兼容env、参数true/1/'1'与命令内显式赋值 */
export function hasOkFlag(flag, execOrArgs, { text, requireReason = false } = {}) {
  if (!flag) return false;
  if (process.env[flag] === '1') return true;
  const isExec = execOrArgs && typeof execOrArgs === 'object' && execOrArgs.arguments && typeof execOrArgs.arguments === 'object';
  const args = isExec ? execOrArgs.arguments : (execOrArgs && typeof execOrArgs === 'object' ? execOrArgs : {});
  const lower = flag.toLowerCase();
  const rawVal = args[flag] !== undefined ? args[flag] : args[lower];
  if (rawVal !== undefined && rawVal !== null) {
    if (requireReason) {
      if (typeof rawVal === 'string' && rawVal.trim().length > 0) return true;
    } else if (rawVal === true || rawVal === 1 || String(rawVal).trim() === '1') {
      return true;
    }
  }
  let src = text;
  if (src === undefined) {
    const baseCmd = isExec && execOrArgs._normalized ? execOrArgs._cmd : cmdText(args);
    const note = String(args.note ?? args.reason ?? args.hint ?? '');
    src = note ? (baseCmd ? baseCmd + '\n' + note : note) : baseCmd;
  }
  if (!src) return false;
  const clean = stripComments(String(src));
  const re = requireReason
    ? new RegExp('\\b' + flag + '\\s*=\\s*\\S+')
    : new RegExp('\\b' + flag + '\\s*=\\s*["\']?(?:1|true)["\']?(?![\\w])', 'i');
  return re.test(clean);
}

/** 引号感知剥注释:仅剥引号外的C块注释、PowerShell <#...#>、//(可选)与#注释(Gemini 4 Neon) */
export function stripComments(s, { slash = true } = {}) {
  const src = String(s || '');
  let out = '';
  let q = '';
  let qBuf = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (q) {
      out += ch;
      qBuf += ch;
      if (ch === '\\' && q === '"' && i + 1 < src.length) {
        if (!isWinPathClosingBackslash(src, i, qBuf)) {
          i += 1;
          out += src[i];
          qBuf += src[i];
        }
      } else if (ch === q) {
        q = '';
        qBuf = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      qBuf = ch;
      out += ch;
      continue;
    }
    if (slash && ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end >= 0) {
        out += ' ';
        i = end + 1;
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '<' && src[i + 1] === '#') {
      const end = src.indexOf('#>', i + 2);
      if (end >= 0) {
        out += ' ';
        i = end + 1;
        continue;
      }
      out += ch;
      continue;
    }
    if (slash && ch === '/' && src[i + 1] === '/' && (i === 0 || src[i - 1] !== ':')) {
      const nl = src.indexOf('\n', i + 2);
      if (nl < 0) break;
      i = nl - 1;
      continue;
    }
    if (ch === '#' && (i === 0 || /[\s;]/.test(src[i - 1]))) {
      const nl = src.indexOf('\n', i + 1);
      if (nl < 0) break;
      i = nl - 1;
      continue;
    }
    out += ch;
  }
  return out;
}

// 2026-12-01(Gemini 4 Neon): POSIX单引号内反斜杠为字面量改用'[^']*',PIPE_TO_SHELL补env/iex/Invoke-Expression/eval/xargs
const GIT_MSG_CMD = /^\s*(?:[^\s;&|]*[\\/])?git(?:\.exe)?\s+(?:(?:(?:-C|-c|--git-dir|--work-tree)(?:=|\s+)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s]+)|--no-pager|--paginate|-p|--bare|--literal-pathspecs)\s+)*(?:commit|tag|merge|revert|notes)\b/i;

/** 仅在单个echo段内按Windows路径感知规则剥安全引号,禁止跨&&/||/|/;吞并后续命令(Gemini 4 Neon) */
function stripEchoQuotesInSeg(seg, keepQuoted) {
  let out = '';
  let i = 0;
  while (i < seg.length) {
    const ch = seg[i];
    if (ch !== '"' && ch !== "'") {
      out += ch;
      i += 1;
      continue;
    }
    const q = ch;
    let j = i + 1;
    let buf = q;
    let closed = false;
    while (j < seg.length) {
      const c = seg[j];
      buf += c;
      if (c === '\\' && q === '"' && j + 1 < seg.length) {
        if (!isWinPathClosingBackslash(seg, j, buf)) {
          j += 1;
          buf += seg[j];
        }
      } else if (c === q) {
        closed = true;
        j += 1;
        break;
      }
      j += 1;
    }
    // 未闭合或引号内含命令分隔符一律保留原文,防止吞并后续命令
    if (!closed || keepQuoted(buf) || /(?:&&|\|\||[|;\n])/.test(buf)) {
      out += buf;
    } else {
      out += '""';
    }
    i = j;
  }
  return out;
}

/** 仅按段剥离git commit/tag/merge/revert/notes的-m/--message与非管道给壳的echo安全引号(Gemini 4 Neon) */
export function stripSafeQuoted(cmd) {
  const s = String(cmd ?? '');
  if (!s) return '';
  const keepQuoted = (q) => q.startsWith('"') && /\$\(|`/.test(q);
  const tokens = splitKeepingDelims(s);
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].type !== 'seg') continue;
    let seg = tokens[i].text;
    if (GIT_MSG_CMD.test(seg)) {
      seg = seg.replace(
        /(?:-[a-zA-Z]*m|--message)(?:=|\s*)("(?:[^"\\]|\\.)*"|'[^']*')/gi,
        (m, q) => (keepQuoted(q) ? m : m.slice(0, m.length - q.length) + '""'),
      );
    } else if (/^\s*echo\s+/i.test(seg)) {
      // 2026-12-01(Gemini 4 Neon): echo只要接管道(|)一律保留引号原文,彻底堵住| cat | sh、| env FOO=1 sh等多级转发绕过
      const nextDelim = tokens[i + 1]?.type === 'delim' ? tokens[i + 1].text : '';
      if (nextDelim !== '|') {
        seg = stripEchoQuotesInSeg(seg, keepQuoted);
      }
    }
    tokens[i].text = seg;
  }
  return tokens.map((t) => t.text).join('');
}

/** 限制Map容量防内存泄漏:超出max时淘汰最早插入的键(Gemini 4 Neon) */
export function trimMap(map, max = 256) {
  if (!(map instanceof Map) || max < 1 || map.size <= max) return;
  const drop = map.size - max;
  let i = 0;
  for (const k of map.keys()) {
    if (i >= drop) break;
    map.delete(k);
    i += 1;
  }
}

/** 2026-12-03(Gemini 4 Neon): 剥离写入 .md/.txt 的 shell heredoc 与 run_code 写盘文本字面量，避免文档引用命令/SQL误触重门禁或不可逆闸 */
export function stripDocHeredoc(src) {
  let s = String(src ?? '');
  if (s.includes('<<')) {
    const lines = s.replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let delim = null;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (delim !== null) {
        if (line.trim() === delim) {
          delim = null;
          out.push(line);
        } else {
          out.push('');
        }
        continue;
      }
      out.push(line);
      const hm = line.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/);
      if (hm && /(?:>|>>|\btee\b)\s*['"]?[^\s'"]+\.(?:md|txt)\b/i.test(line)) {
        delim = hm[1];
      }
    }
    s = out.join('\n');
  }
  // run_code 写 .md/.txt 的字符串参数剥离 (JS writeFileSync/writeFile, Python write_text/write)
  s = s.replace(
    /(\b(?:writeFileSync|writeFile|appendFileSync)\s*\(\s*['"`][^'"`]+\.(?:md|txt)['"`]\s*,\s*)(?:`(?:[^`\\]|\\.)*`|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi,
    '$1""'
  );
  s = s.replace(
    /(\bPath\s*\(\s*['"][^'"]+\.(?:md|txt)['"]\s*\)\s*\.write_text\s*\(\s*)(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi,
    '$1""'
  );
  return s;
}
