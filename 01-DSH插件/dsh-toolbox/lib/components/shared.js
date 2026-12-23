/**
 * 做什么:components/shared.js —— 拦截链共用的工具名口径、路径提取、OK标志判定、命令提取、安全引号剥离与Map限容
 * 入口:COMMAND_TOOLS、SHELL_TOOLS、JOB_TOOLS、READ_TOOLS、WRITE_INVALIDATE_TOOLS、REMOVE_TOOLS、shortName、toolName、cmdText、splitKeepingDelims、commandSegments、resolveAnyPath、normPath、extractReadPaths、extractWritePaths、hasOkFlag、stripComments、stripSafeQuoted、trimMap、stripDocHeredoc、stripCodeLiterals、extractRunCodeShellPayloads
 * 判据:node --check 本文件;各闸探针用例读数不变(名单逐值同旧实现)
 * 变更:2026-12-17(Gemini 4 Neon): 收口 COMMAND_TOOLS/SHELL_TOOLS/JOB_TOOLS/READ_TOOLS/WRITE_INVALIDATE_TOOLS/REMOVE_TOOLS 与 toolName/cmdText/stripSafeQuoted/trimMap/extractReadPaths/extractWritePaths/hasOkFlag 单一真源;修复 Windows 路径尾 \" 吞段与 echo 跨段吞并;重写 stripDocHeredoc(未闭合 fail-closed);新增 extractRunCodeShellPayloads 与 stripCodeLiterals 提取真实 shell 载荷并跳过文档字面量
 * ⚠ 踩过:名单只许加不许改语义——删错一个名字就是某类工具整片漏拦
 */

import { tmpdir } from 'node:os';
import { isAbsolute, resolve, win32 } from 'node:path';

// === 工具名集合真源 ===
/** 承载命令的工具(各闸公共底子；子集自行再加ops_run_background/run_code) */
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

/** 删文件工具全集(宿主remove/delete_file/ops_delete_file与旧ops_remove;repo-guard/delete-guard/ptc-monitor共用) */
export const REMOVE_TOOLS = new Set(['remove', 'delete_file', 'ops_delete_file', 'ops_remove']);

// === 名称与命令切分 ===
/** 工具名取末段并小写(宿主可能带前缀) */
export function shortName(name) {
  const n = String(name || '').toLowerCase();
  return n.includes('/') ? n.split('/').pop() : n;
}

/** 统一取工具末段名:同时兼容 exec.name 与 exec.tool.name */
export function toolName(exec) {
  return shortName(exec?.name ?? exec?.tool?.name ?? '');
}

/** 统一提取命令/脚本文本 */
export function cmdText(args) {
  const a = args && typeof args === 'object' ? args : {};
  return String(a.command ?? a.cmd ?? a.code ?? a.script ?? a.text ?? '');
}

/** 判断双引号内的 \" 是否属于 Windows 路径尾反斜杠闭合(而非 POSIX 转义引号) */
export function isWinPathClosingBackslash(s, i, _curQuoted) {
  if (s[i] !== '\\' || s[i + 1] !== '"') return false;
  let bs = 0;
  for (let k = i; k >= 0 && s[k] === '\\'; k -= 1) bs += 1;
  if (bs % 2 === 0) return false;
  return i + 2 >= s.length || /^(?:\s|&&|\|\||[|;\n])/.test(s.slice(i + 2));
}

/** 按引号边界切分命令段并保留分隔符,供stripSafeQuoted与各闸按段精准切分 */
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

/** 引号感知按命令段切分并返回去空段数组,供各护栏复用 */
export function commandSegments(s) {
  return splitKeepingDelims(String(s || ''))
    .filter((t) => t.type === 'seg')
    .map((t) => t.text.trim())
    .filter(Boolean);
}

// === 路径提取与规范化 ===
/** 展开 Windows/PowerShell 临时目录环境变量 (%TEMP%/%TMP%/$env:TEMP/$env:TMP) */
function expandTempEnv(s) {
  if (!/%(?:TEMP|TMP)%|\$env:(?:TEMP|TMP)\b/i.test(s)) return s;
  const tmpVal = process.env.TEMP || process.env.TMP || tmpdir();
  if (!tmpVal) return s;
  const expanded = s.replace(/%(?:TEMP|TMP)%|\$env:(?:TEMP|TMP)\b/gi, tmpVal);
  return /^[A-Za-z]:[\\/]/.test(tmpVal) ? expanded : expanded.replace(/\\/g, '/');
}

/** 跨平台路径消解:兼容Windows盘符路径与POSIX路径,消除..绕过 */
export function resolveAnyPath(p, base = '') {
  const s = expandTempEnv(String(p || ''));
  if (!s) return '';
  const b = expandTempEnv(String(base || ''));
  if (/^[A-Za-z]:[\\/]/.test(s)) return win32.resolve(s);
  if (b && /^[A-Za-z]:[\\/]/.test(b) && !isAbsolute(s)) return win32.resolve(b, s);
  return isAbsolute(s) ? resolve(s) : (b ? resolve(b, s) : resolve(s));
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
      add(op.to ?? op.dest ?? op.destination ?? op.target ?? op.new_path ?? op.newPath ?? '');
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

// === 标志与注释净化 ===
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

/** 引号感知剥注释:仅剥引号外的C块注释、PowerShell <#...#>、//(可选)与#注释 */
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

const GIT_MSG_CMD = /^\s*(?:[^\s;&|]*[\\/])?git(?:\.exe)?\s+(?:(?:(?:-C|-c|--git-dir|--work-tree)(?:=|\s+)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s]+)|--no-pager|--paginate|-p|--bare|--literal-pathspecs)\s+)*(?:commit|tag|merge|revert|notes)\b/i;

/** 仅在单个echo段内按Windows路径感知规则剥安全引号,禁止跨&&/||/|/;吞并后续命令 */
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
    if (!closed || keepQuoted(buf) || /(?:&&|\|\||[|;\n])/.test(buf)) {
      out += buf;
    } else {
      out += '""';
    }
    i = j;
  }
  return out;
}

/** 仅按段剥离git commit/tag/merge/revert/notes的-m/--message与非管道给壳的echo安全引号 */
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
      const nextDelim = tokens[i + 1]?.type === 'delim' ? tokens[i + 1].text : '';
      if (nextDelim !== '|') {
        seg = stripEchoQuotesInSeg(seg, keepQuoted);
      }
    }
    tokens[i].text = seg;
  }
  return tokens.map((t) => t.text).join('');
}

/** 限制Map容量防内存泄漏:超出max时淘汰最早插入的键 */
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

// === heredoc 与代码字面量 ===
/** 扫描单行引号外区域,识别真实写入.md/.txt的heredoc定界符(忽略注释与引号内字面量) */
function parseDocHeredocDelim(line) {
  const clean = stripComments(line, { slash: false });
  if (!clean.includes('<<')) return null;
  let delim = null;
  let hasDocTarget = false;
  let q = '';
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (q) {
      if (ch === '\\' && q === '"' && i + 1 < clean.length) { i += 1; continue; }
      if (ch === q) q = '';
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    if (!delim && ch === '<' && clean[i + 1] === '<' && clean[i + 2] !== '<') {
      const m = /^<<-?\s*(?:'([A-Za-z_][A-Za-z0-9_]*)'|"([A-Za-z_][A-Za-z0-9_]*)"|([A-Za-z_][A-Za-z0-9_]*)(?=$|[\s;&|)]))/.exec(clean.slice(i));
      if (m) {
        delim = m[1] || m[2] || m[3];
        i += m[0].length - 1;
        continue;
      }
    }
    if (!hasDocTarget && (ch === '>' || (ch === 't' && (i === 0 || /[\s|;&]/.test(clean[i - 1])) && /^tee\b/i.test(clean.slice(i))))) {
      const m = /^(?:>>?|tee(?:\s+-[a-zA-Z]+)*)\s*(?:"([^"\n]+\.(?:md|txt))"|'([^'\n]+\.(?:md|txt))'|([^\s'"|;&)]+\.(?:md|txt)))(?=$|[\s|;&)])/i.exec(clean.slice(i));
      if (m) {
        hasDocTarget = true;
        i += m[0].length - 1;
      }
    }
  }
  return delim && hasDocTarget ? delim : null;
}

/** 剥离写入 .md/.txt 的 shell heredoc 与 run_code 写盘文本字面量;未闭合定界符 fail-closed 回退原文 */
export function stripDocHeredoc(src) {
  let s = String(src ?? '');
  if (s.includes('<<')) {
    const lines = s.replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let delim = null;
    let pending = [];
    for (const line of lines) {
      if (delim !== null) {
        if (line.trim() === delim) {
          for (let k = 0; k < pending.length; k += 1) out.push('');
          out.push(line);
          delim = null;
          pending = [];
        } else {
          pending.push(line);
        }
        continue;
      }
      out.push(line);
      const d = parseDocHeredocDelim(line);
      if (d) delim = d;
    }
    if (delim !== null) out.push(...pending);
    s = out.join('\n');
  }
  s = s.replace(
    /(\b(?:writeFileSync|writeFile|appendFileSync)\s*\(\s*['"`][^'"`]+\.(?:md|txt)['"`]\s*,\s*)(?:`(?:[^`\\]|\\.)*`|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi,
    '$1""',
  );
  s = s.replace(
    /(\bPath\s*\(\s*['"][^'"]+\.(?:md|txt)['"]\s*\)\s*\.write_text\s*\(\s*)(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi,
    '$1""',
  );
  return s;
}

const REGEX_PREV_CHAR_RE = /[(\[{,;:=!&|?+\-*%~^<>\n]$/;
const REGEX_PREV_KW_RE = /(?:^|[^\w$])(?:return|case|throw|typeof|in|of|void|delete|new|yield|await|else|do)$/;

/** 剥离代码中的字符串/模板/正则字面量(未闭合三引号 fail-closed,跳过表达式位置 JS 正则防引号吞码) */
export function stripCodeLiterals(code) {
  const src = String(code ?? '');
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if ((ch === '"' || ch === "'") && src[i + 1] === ch && src[i + 2] === ch) {
      const triple = ch + ch + ch;
      const end = src.indexOf(triple, i + 3);
      if (end >= 0) {
        out += '""';
        i = end + 3;
        continue;
      }
      out += src.slice(i);
      break;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      let closed = false;
      while (j < src.length) {
        if (src[j] === '\\' && j + 1 < src.length) { j += 2; continue; }
        if (src[j] === ch) { closed = true; j += 1; break; }
        j += 1;
      }
      if (closed) {
        out += '""';
        i = j;
        continue;
      }
      out += src.slice(i);
      break;
    }
    if (ch === '/' && src[i + 1] !== '/' && src[i + 1] !== '*') {
      const prev = out.trimEnd();
      if (!prev || REGEX_PREV_CHAR_RE.test(prev) || REGEX_PREV_KW_RE.test(prev)) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < src.length) {
          const rc = src[j];
          if (rc === '\n' || rc === '\r') break;
          if (rc === '\\' && j + 1 < src.length && src[j + 1] !== '\n' && src[j + 1] !== '\r') {
            j += 2;
            continue;
          }
          if (inClass) {
            if (rc === ']') inClass = false;
            j += 1;
            continue;
          }
          if (rc === '[') { inClass = true; j += 1; continue; }
          if (rc === '/') { closed = true; j += 1; break; }
          j += 1;
        }
        if (closed) {
          while (j < src.length && /[a-zA-Z]/.test(src[j])) j += 1;
          out += '/_/';
          i = j;
          continue;
        }
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

// === run_code 载荷提取 ===
function resolveTemplateText(raw, bindings) {
  return String(raw ?? '').replace(/\$\{\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\}/g, (m, name) => (
    bindings.has(name) ? bindings.get(name) : m
  ));
}

function readStringTerm(src, pos, bindings) {
  let i = pos;
  while (i < src.length && /[ \t\r\n]/.test(src[i])) i += 1;
  if (i >= src.length) return null;
  const ch = src[i];
  if (ch === '"' || ch === "'" || ch === '`') {
    let j = i + 1;
    while (j < src.length) {
      if (src[j] === '\\' && j + 1 < src.length) { j += 2; continue; }
      if (src[j] === ch) {
        const inner = src.slice(i + 1, j);
        const val = ch === '`' ? resolveTemplateText(inner, bindings) : inner;
        return { val, next: j + 1 };
      }
      j += 1;
    }
    return null;
  }
  const idMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)/.exec(src.slice(i));
  if (idMatch && bindings.has(idMatch[1])) {
    const afterPos = i + idMatch[0].length;
    const after = src.slice(afterPos).trimStart();
    if (!after.startsWith('.') && !after.startsWith('(') && !after.startsWith('[')) {
      return { val: bindings.get(idMatch[1]), next: afterPos };
    }
  }
  return null;
}

/** 收集简单字符串常量绑定,支持 + 拼接链与已绑定变量折叠 */
function collectSimpleStringBindings(src) {
  const bindings = new Map();
  const re = /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*/g;
  let m;
  while ((m = re.exec(src))) {
    const first = readStringTerm(src, m.index + m[0].length, bindings);
    if (!first) continue;
    let acc = first.val;
    let cursor = first.next;
    while (cursor < src.length) {
      let k = cursor;
      while (k < src.length && /[ \t\r\n]/.test(src[k])) k += 1;
      if (src[k] !== '+') break;
      const nextTerm = readStringTerm(src, k + 1, bindings);
      if (!nextTerm) break;
      acc += nextTerm.val;
      cursor = nextTerm.next;
    }
    if (acc) bindings.set(m[1], acc);
  }
  return bindings;
}

function extractBalancedParenBody(src, openIdx) {
  let depth = 1;
  let q = '';
  let i = openIdx + 1;
  while (i < src.length && depth > 0) {
    const c = src[i];
    if (q) {
      if (c === '\\' && i + 1 < src.length) { i += 2; continue; }
      if (c === q) q = '';
      i += 1;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { q = c; i += 1; continue; }
    if (c === '(') depth += 1;
    else if (c === ')') depth -= 1;
    i += 1;
  }
  return {
    body: src.slice(openIdx + 1, depth === 0 ? i - 1 : i),
    endIdx: i,
  };
}

function firstTopLevelArg(body) {
  let depth = 0;
  let q = '';
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i];
    if (q) {
      if (c === '\\' && i + 1 < body.length) { i += 1; continue; }
      if (c === q) q = '';
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') depth = Math.max(0, depth - 1);
    else if (c === ',' && depth === 0) return body.slice(0, i);
  }
  return body;
}

function extractRawArgPieces(expr, bindings) {
  const out = [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|`([^`\\]*(?:\\.[^`\\]*)*)`|\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
  let m;
  while ((m = re.exec(expr))) {
    if (m[1] !== undefined || m[2] !== undefined || m[3] !== undefined) {
      const raw = m[3] !== undefined ? resolveTemplateText(m[3], bindings) : (m[1] ?? m[2] ?? '');
      if (raw.length > 0) out.push(raw);
    } else if (m[4] && bindings.has(m[4])) {
      // 跳过对象键名(后紧跟冒号)
      const tail = expr.slice(m.index + m[0].length).trimStart();
      if (tail.startsWith(':')) continue;
      const bv = bindings.get(m[4]);
      if (bv.length > 0) out.push(bv);
    }
  }
  return out;
}

function extractArgStrings(callBody, bindings) {
  return extractRawArgPieces(callBody, bindings).map((s) => s.trim()).filter(Boolean);
}

function isSingleStaticExpr(expr) {
  const t = String(expr || '').trim();
  if (!t) return false;
  if (/^"(?:[^"\\]|\\.)*"$/.test(t) || /^'(?:[^'\\]|\\.)*'$/.test(t)) return true;
  if (/^`(?:[^`\\]|\\.)*`$/.test(t) && !t.includes('${')) return true;
  return false;
}

/** 折叠表达式中的字符串字面量与已绑定变量,多段时同时产出空串拼接与空格拼接载荷 */
function pushFoldedShellExpr(expr, bindings, out) {
  const rawPieces = extractRawArgPieces(expr, bindings);
  if (!rawPieces.length) return;
  if (rawPieces.length === 1 && isSingleStaticExpr(expr)) {
    for (const seg of commandSegments(rawPieces[0])) out.push(seg);
    return;
  }
  const candidates = new Set();
  const concatJoined = rawPieces.join('').trim();
  if (concatJoined) candidates.add(concatJoined);
  const spaceJoined = rawPieces.map((p) => p.trim()).filter(Boolean).join(' ');
  if (spaceJoined) candidates.add(spaceJoined);
  for (const cand of candidates) {
    for (const seg of commandSegments(cand)) out.push(seg);
  }
}

function extractToolsPropExpr(body) {
  const m = /\b(?:command|cmd|script|text)\s*:\s*/.exec(body);
  if (!m) return '';
  const start = m.index + m[0].length;
  let depth = 0;
  let q = '';
  for (let i = start; i < body.length; i += 1) {
    const c = body[i];
    if (q) {
      if (c === '\\' && i + 1 < body.length) { i += 1; continue; }
      if (c === q) q = '';
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']') depth = Math.max(0, depth - 1);
    else if (c === '}') {
      if (depth === 0) return body.slice(start, i);
      depth -= 1;
    } else if (c === ',' && depth === 0) {
      return body.slice(start, i);
    }
  }
  return body.slice(start);
}

const RUN_CODE_SHELL_CALL_RE = /(?:\btools\s*(?:\.\s*(bash|ops_bash|pwsh|pwsh_local|shell|run_command|terminal_send|ops_run_background|cmd|exec)|\[\s*['"`](bash|ops_bash|pwsh|pwsh_local|shell|run_command|terminal_send|ops_run_background|cmd|exec)['"`]\s*\])|(?:\b(?:cp|child_process|childProcess)\s*\[\s*['"`](spawnSync|execFileSync|execSync|spawn|execFile|exec)['"`]\s*\]|\b(spawnSync|execFileSync|execSync|spawn|execFile|exec))|\bsubprocess\s*\.\s*(run|Popen|call|check_call|check_output)|\bos\s*\.\s*(system|popen))\s*\(/g;

const TOOLS_SHELL_OBJ_PROP_RE = /\b(?:command|cmd|script|text)\s*:\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|`([^`\\]*(?:\\.[^`\\]*)*)`|([A-Za-z_$][A-Za-z0-9_$]*))/g;

/**
 * 提取 run_code/code 中真正进入 exec* / spawn* / tools.bash / tools.ops_bash / subprocess / os.system 的命令载荷,
 * 跳过 tools.write / tools.edit 文本参数与纯数据/注释字面量,支持反引号模板串、+ 拼接折叠与简单常量绑定
 */
export function extractRunCodeShellPayloads(code) {
  const out = [];
  const src = stripComments(String(code || ''));
  if (!src) return out;
  const bindings = collectSimpleStringBindings(src);
  RUN_CODE_SHELL_CALL_RE.lastIndex = 0;
  let m;
  while ((m = RUN_CODE_SHELL_CALL_RE.exec(src))) {
    const toolsKind = m[1] || m[2] || '';
    const cpKind = m[3] || m[4] || '';
    const pySub = m[5] || '';
    const pyOs = m[6] || '';
    // 跳过正则字面量 .exec(...)
    if (cpKind === 'exec' && !toolsKind) {
      const prefix = src.slice(Math.max(0, m.index - 16), m.index);
      if (/\/[gimsuyd]*\s*\.\s*$/.test(prefix)) continue;
    }
    const openIdx = m.index + m[0].length - 1;
    const { body } = extractBalancedParenBody(src, openIdx);
    if (!body.trim()) continue;

    if (toolsKind) {
      let foundProp = false;
      TOOLS_SHELL_OBJ_PROP_RE.lastIndex = 0;
      let pm;
      while ((pm = TOOLS_SHELL_OBJ_PROP_RE.exec(body))) {
        const after = body.slice(pm.index + pm[0].length);
        if (!/^[ \t]*(?:[,}\r\n]|$)/.test(after)) continue;
        if (pm[3] !== undefined) {
          const resolvedTpl = resolveTemplateText(pm[3], bindings);
          if (resolvedTpl.includes('${')) continue;
          if (resolvedTpl) {
            foundProp = true;
            for (const seg of commandSegments(resolvedTpl)) out.push(seg);
          }
          continue;
        }
        const val = pm[1] ?? pm[2] ?? (pm[4] && bindings.has(pm[4]) ? bindings.get(pm[4]) : '');
        if (val) {
          foundProp = true;
          for (const seg of commandSegments(val)) out.push(seg);
        }
      }
      if (!foundProp) {
        const propExpr = extractToolsPropExpr(body);
        pushFoldedShellExpr(propExpr || firstTopLevelArg(body), bindings, out);
      }
      continue;
    }

    if (/^exec(?:Sync)?$/i.test(cpKind) || pyOs) {
      pushFoldedShellExpr(firstTopLevelArg(body), bindings, out);
    } else {
      const lits = extractArgStrings(body, bindings);
      if (!lits.length) continue;
      const joined = lits.join(' ');
      out.push(joined);
      const bin = (lits[0].split(/[\\/]/).pop() || lits[0]).replace(/\.exe$/i, '').toLowerCase();
      if (['bash', 'sh', 'zsh', 'dash', 'pwsh', 'powershell', 'cmd'].includes(bin)) {
        const ci = lits.findIndex((t, idx) => idx > 0 && /^(?:-c|\/c|-command)$/i.test(t));
        if (ci >= 0 && lits[ci + 1]) {
          for (const seg of commandSegments(lits[ci + 1])) out.push(seg);
        }
      }
    }
  }
  return out;
}
