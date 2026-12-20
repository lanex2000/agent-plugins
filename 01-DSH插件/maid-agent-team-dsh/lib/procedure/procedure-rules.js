/**
 * 做什么:procedure 的形态识别与命令判读(RE_* 规则集、clipCommand、evaluateCommand、profileFromText、compareProfiles)
 * 入口:clipCommand、evaluateCommand、profileFromText、compareProfiles
 * 判据:node --check；procedure.js 导出 5 名不变；红＝node --check 失败或导出契约不符
 * 变更:2026-12-02 修 mi/ri 与跨句相对路径；2026-12-12 顶层语句切分忽略引号与花括号、补 Directory/管道/xcopy/find-delete、收紧 RE_COLLECT/RE_REPARSE_GUARD/robocopy、支持 POSIX 绝对路径
 * ⚠ 踩过:命令留痕曾只写截断片段(findings[].sample)，真拦/误拦事后不可复核 ⇒ 一律 clipCommand 存原文摘要
 */
// === 形态识别正则 ===
/** 递归枚举 */
const RE_ENUM = /\bEnumerate(?:Files|Directories|FileSystemEntries)\b|\b(?:Get-ChildItem|gci|ls)\b[^\n|]*\s-(?:Recurse|r)\b|\bGet-ChildItem[^\n|]*\/s\b|\brobocopy\b[^\n|]*\s\/(?:[Ss]|[Ee]|[Mm][Ii][Rr])(?=\s|$|[|});&])|\bxcopy\b[^\n|]*\/[se]\b|\bdir\b[^\n|]*\s\/s\b|\bfind\b(?=[^\n|]*\s-delete\b)/i;
/** 改盘(移动/删除/复制) */
const RE_MUTATE = /(?:File|Directory)\]::(?:Move|Delete|Copy)|\b(?:Move-Item|Remove-Item|Copy-Item)\b|(?<=^|[|{(;]\s*)(?:mi|ri|rm|del|mv|cp)(?=\s|$|[|});&])|\brm\s+-[a-z]*[rf][a-z]*\b|\bdel\s+\/|\b(?:rd|rmdir)\s+\/s\b|(?<=\bfind\b[^\n|]*\s)-delete\b/i;
/** 搬运/复制(只给P2用;robocopy仅带/S|/E|/MIR且不含/L时触发) */
const RE_MOVE_COPY = /(?:File|Directory)\]::(?:Move|Copy)|\b(?:Move-Item|Copy-Item)\b|(?<=^|[|{(;]\s*)(?:mi|mv|cp)(?=\s|$|[|});&])|\bxcopy\b[^\n|]*\/[se]\b|\brobocopy\b(?![^\n|]*\s\/[Ll](?=\s|$|[|});&]))[^\n|]*\s\/(?:[Ss]|[Ee]|[Mm][Ii][Rr])(?=\s|$|[|});&])/i;
/** 已排查重解析点(junction/symlink)的证据：-Attributes 必须显式含 !ReparsePoint */
const RE_REPARSE_GUARD = /!ReparsePoint|(?:-notmatch|-notlike|-ne)\s*['"]?[^'"\s]*ReparsePoint|LinkTarget|Attributes\s*-band|robocopy\b[^\n]*\/[Xx][Jj]\b|Get-ChildItem[^\n]*-Attributes\s+[^\s|;]*!ReparsePoint/i;
/** 走回收站(非永久删) */
const RE_RECYCLE = /SendToRecycleBin|RecycleBin|Microsoft\.VisualBasic\.FileIO/i;
/** 先收清单到集合变量(合规写法):Enumerate* 必须用 @(...) 或 .ToList()/.ToArray() 真正物化 */
const RE_COLLECT = /Generic\.List\[|System\.Collections\.ArrayList|=\s*@\(|\$[A-Za-z_]\w*\s*=\s*@?\(\s*(?:Get-ChildItem|gci|ls)\b|\bEnumerate(?:Files|Directories|FileSystemEntries)\b[^\n]*(?:\.(?:ToList|ToArray)|::To(?:List|Array))\s*\(/i;
/** cmd 常见单/短开关，避免被当成 POSIX 绝对路径 */
const CMD_SWITCH = /^\/(?:[a-z]|mir|xj|nfl|ndl|np|njh|njs|mt|r:\d+|w:\d+)$/i;

/** 命令原文摘要(**留痕专用**·纯函数):换行/连续空白压一格；过长取「头 140 ＋ … ＋ 尾 50」 */
// === 文本与路径规范 ===
export function clipCommand(text, head = 140, tail = 50) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= head + tail + 5) return s;
  return s.slice(0, head) + ' … ' + s.slice(-tail);
}

/** 剥掉安全引号与整行注释:提交信息/echo/rg/Select-String 文案里的词不是命令 */
function stripSafeQuoted(text) {
  let out = String(text ?? '').replace(/^[ \t]*#.*$/gm, '');
  const cleanQ = (m, prefix, q) => (q.startsWith('"') && /\$\(|`/.test(q) ? m : prefix + '""');
  if (/\bgit\s+(?:commit|tag|merge|revert|notes)\b/i.test(out)) {
    out = out.replace(/((?:-[a-zA-Z]*m|--message)(?:=|\s*))("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi, cleanQ);
  }
  out = out.replace(/(\becho\s+)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi, cleanQ);
  out = out.replace(/(\b(?:rg|Select-String)\b(?:\s+--?[A-Za-z0-9-]+(?:=|\s+)?|\s+))("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi, cleanQ);
  return out;
}

/** 规范化绝对(盘符与POSIX /)与相对路径(小写、正斜杠、去尾部通配与多余./段) */
function normPath(raw) {
  let p = String(raw ?? '').trim().replace(/^["']|["']$/g, '').toLowerCase().replace(/\\/g, '/');
  if (!p || /^[a-z]+:\/\//.test(p)) return '';
  const isPosixAbs = p.startsWith('/');
  p = p.replace(/[/*]+$/, '');
  if (!p) return isPosixAbs ? '/' : '.';
  if (/^[a-z]:/.test(p)) return p;
  const parts = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..' && parts.length && parts[parts.length - 1] !== '..') parts.pop();
    else if (!(isPosixAbs && seg === '..')) parts.push(seg);
  }
  if (isPosixAbs) return '/' + parts.join('/');
  return parts.length ? parts.join('/') : '.';
}

/** 提取命令里的绝对路径(盘符与POSIX /)与相对路径，用于跨句判「枚举与改盘是不是同一棵树」 */
function pathsIn(s) {
  const text = String(s ?? '');
  const out = new Set();
  const add = (raw) => { const p = normPath(raw); if (p) out.add(p); };
  // 0. 先匹配成对引号内允许含空格的路径，并替换为等宽空格避免后续未加引号规则截断重扫
  const unquoted = text.replace(/(["'])([^"'\r\n]+)\1/g, (whole, _q, inner) => {
    const t = inner.trim();
    const isQuotedPath = /^[A-Za-z]:[\\/]/.test(t)
      || (t.startsWith('/') && (t.includes('/', 1) || !CMD_SWITCH.test(t)))
      || /^\.\.?[\\/]/.test(t)
      || /^[A-Za-z0-9_.\u4e00-\u9fa5][^:]*[\\/]/.test(t);
    if (isQuotedPath) {
      add(t);
      return ' '.repeat(whole.length);
    }
    return whole;
  });
  // 1a. Windows 盘符绝对路径
  for (const m of unquoted.matchAll(/[A-Za-z]:[\\/][^\s'";|&,)]*/g)) add(m[0]);
  // 1b. POSIX 绝对路径(排除常见 cmd /s /e /mir /xj 开关)
  for (const m of unquoted.matchAll(/(?:^|[\s"'=,(])(\/[^\s'";|&,)]+)/g)) {
    if (m[1].includes('/', 1) || !CMD_SWITCH.test(m[1])) add(m[1]);
  }
  // 2. 显式相对路径(./、../、单独.或..)
  for (const m of unquoted.matchAll(/(?:^|[\s"'=,(])(\.\.?[\\/][^\s'";|&,)]*|\.\.?(?=[\s"'|&,)]|$))/g)) add(m[1]);
  // 3. 含斜杠的相对路径(排除开关/s与URL)
  for (const m of unquoted.matchAll(/(?:^|[\s"'=,(])([A-Za-z0-9_.\u4e00-\u9fa5][^\s'";|&,):]*[\\/][^\s'";|&,)]*)/g)) add(m[1]);
  // 4. 枚举/改盘命令或-Path/-LiteralPath后的单段相对目录名
  const reBare = /(?:^|[|{(\s])(?:(?:Get-ChildItem|gci|ls|dir|Move-Item|Remove-Item|Copy-Item|mi|ri|rm|del|mv|cp|rd|rmdir|robocopy|xcopy|find)\s+(?:(?:-[A-Za-z]+|\/[A-Za-z]+)\s+)*|(?:-Path|-LiteralPath)\s+)(["']?)([A-Za-z0-9_\u4e00-\u9fa5][A-Za-z0-9_.\-\u4e00-\u9fa5]*)\1(?=\s|$|[|});&,])/gi;
  for (const m of text.matchAll(reBare)) add(m[2]);
  return [...out];
}

function isAbsPath(p) {
  return /^[a-z]:/.test(p) || String(p || '').startsWith('/');
}

function relatedPath(a, b) {
  if (!a.length || !b.length) return false;
  return a.some((x) => b.some((y) => {
    if (isAbsPath(x) !== isAbsPath(y)) return false;
    if (x === y || x.startsWith(y + '/') || y.startsWith(x + '/')) return true;
    if ((x === '/' && y.startsWith('/')) || (y === '/' && x.startsWith('/'))) return true;
    if ((x === '.' || x === '..') && !y.startsWith('..')) return true;
    if ((y === '.' || y === '..') && !x.startsWith('..')) return true;
    return false;
  }));
}

/** 按顶层语句切段:仅在引号与 { ... } 块外按 ; / && / || / 换行切分，管道不算分段 */
// === 语句切分解析 ===
function statements(s) {
  const src = String(s ?? '');
  const out = [];
  let buf = '';
  let quote = '';
  let brace = 0;
  const flush = () => {
    const t = buf.trim();
    if (t) out.push(t);
    buf = '';
  };
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      buf += ch;
      if (quote === '"' && (ch === '\\' || ch === '`') && i + 1 < src.length) {
        buf += src[++i];
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '{') { brace += 1; buf += ch; continue; }
    if (ch === '}') { if (brace > 0) brace -= 1; buf += ch; continue; }
    if (brace === 0) {
      if (ch === ';' || ch === '\n' || ch === '\r') { flush(); continue; }
      if ((ch === '&' && src[i + 1] === '&') || (ch === '|' && src[i + 1] === '|')) {
        flush();
        i += 1;
        continue;
      }
    }
    buf += ch;
  }
  flush();
  return out;
}

// === 命令评估与画像 ===
export function evaluateCommand(text) {
  const s = stripSafeQuoted(String(text ?? ''));
  const findings = [];
  let firstEnum = null;
  const p1 = [];
  const p2 = [];
  let enumSeen = null;
  for (const st of statements(s)) {
    const e = RE_ENUM.exec(st);
    if (e && firstEnum === null) firstEnum = e;
    const m = RE_MUTATE.exec(st);
    const mc = RE_MOVE_COPY.exec(st);
    const sameTree = enumSeen ? relatedPath(pathsIn(enumSeen.src), pathsIn(st)) : false;
    if (e && m && e.index < m.index) p1.push({ e, m });
    else if (!e && m && enumSeen && sameTree) p1.push({ e: [enumSeen.sample], m });
    if (e && mc && e.index <= mc.index && !RE_REPARSE_GUARD.test(st)) p2.push({ e, m: mc });
    else if (!e && mc && enumSeen && sameTree && !RE_REPARSE_GUARD.test(st)) p2.push({ e: [enumSeen.sample], m: mc });
    if (e && !RE_COLLECT.test(st)) enumSeen = { src: st, sample: String(e[0]) };
  }

  if (p1.length) {
    findings.push({
      rule: 'P1-边枚举边改盘',
      level: 'block',
      why: '枚举器会被自身移动/删除打乱[本机实测：一次少搬5,174件].须先收清单再搬运',
      sample: `${p1[0].e[0]} … ${p1[0].m[0]}`,
    });
  }

  if (p2.length) {
    findings.push({
      rule: 'P2-顺 junction 递归搬运',
      level: 'block',
      why: '递归会跟到junction的真实目标、误伤真实文件[本机实测：误搬1,098件].先按ReparsePoint排',
      sample: String(p2[0].e[0]),
    });
  }

  // P3永久删除(非回收站) ⇒ 只报
  const delMatch = /(?:File|Directory)\]::Delete|\bRemove-Item\b|\brm\s+-[a-z]*[rf][a-z]*\b|\bdel\s+\/|(?<=\bfind\b[^\n|]*\s)-delete\b/i.exec(s);
  if (delMatch && !RE_RECYCLE.test(s)) {
    findings.push({
      rule: 'P3-永久删除（非回收站）',
      level: 'report',
      why: '本仓纪律：删除一律走回收站，可恢复。',
      sample: delMatch[0],
    });
  }

  // P4大范围递归命令 ⇒ 只报
  if (firstEnum && /-Recurse|\/s\b|\bAllDirectories\b/i.test(s)) {
    findings.push({
      rule: 'P4-大范围递归',
      level: 'report',
      why: '递归扫描前先想清范围与上限；本机多次因长路径静默截断导致计数失真。',
      sample: String(firstEnum[0]),
    });
  }

  const level = findings.some((f) => f.level === 'block')
    ? 'block'
    : findings.length > 0
      ? 'report'
      : 'ok';
  return { level, findings };
}

/** 纯函数:由文本判行尾profile */
export function profileFromText(t) {
  const s = String(t ?? '');
  const crlf = (s.match(/\r\n/g) ?? []).length;
  const lfOnly = (s.match(/(?<!\r)\n/g) ?? []).length;
  if (crlf > 0 && lfOnly > 0) return 'mixed';
  if (crlf > 0) return 'crlf';
  if (lfOnly > 0) return 'lf';
  return 'none';
}

/** 纯函数:比较两个**已探好的** profile (`none`/`absent`不算破) */
export function compareProfiles(before, after) {
  const skip = before === 'none' || before === 'absent' || before === undefined;
  return { broke: !skip && before !== after, before, after };
}
