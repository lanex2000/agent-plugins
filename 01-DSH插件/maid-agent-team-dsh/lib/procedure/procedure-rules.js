/**
 * 做什么:procedure的形态识别与命令判读(RE_*规则集、clipCommand、evaluateCommand、profileFromText、compareProfiles)
 * 为什么单独成件:这三组是纯正则/纯函数，改规则不该翻三百行；也让「规则」与「报告闸」的判据分开读
 * 判据:node --check；procedure.js导出17名不变；红＝node --check失败或导出契约不符
 * ⚠ 2026-10-28 T08:自procedure.js原样搬出(行为未改)，procedure.js保留再导出
 * 入口:clipCommand/evaluateCommand/profileFromText/compareProfiles
 * 变更:2026-10-30 补「入口」「变更」「⚠ 踩过」(行为未改)
 * 2026-11-27(C组):留痕口径再收窄——call-gate日志只记规则/长度/脱敏类别，clipCommand只进返回宿主的错误信息
 * 2026-12-02(Gemini):DSH-P1-5修mi/ri限命令位、RE_ENUM补ls -r与dir /b /s、跨句路径补相对路径比对
 * ⚠ 踩过:命令留痕曾只写截断片段(findings[].sample)，真拦/误拦事后不可复核 ⇒ 一律clipCommand存原文摘要
 */
// ── 形态识别(纯正则，可测) ─────────────────────────────────────────────
/** 递归枚举 */
// 2026-12-02(修):补gci/ls -r与dir /b /s，覆盖PowerShell别名与cmd多开关写法
const RE_ENUM = /\bEnumerateFiles\b|\bEnumerateDirectories\b|\b(?:Get-ChildItem|gci|ls)\b[^\n|]*\s-(?:Recurse|r)\b|\bGet-ChildItem[^\n|]*\/s\b|\brobocopy\b|\bdir\b[^\n|]*\s\/s\b/i;
/** 改盘(移动/删除/复制) */
// 2026-12-02(修):mi/ri限定在命令位，避免robocopy E:\mi或Select-String "ri"误判P1
const RE_MUTATE = /File\]::(?:Move|Delete|Copy)|\b(?:Move-Item|Remove-Item|Copy-Item)\b|(?<=^|[|{(]\s*)(?:mi|ri)(?=\s|$|[|});&])|\brm\s+-[a-z]*[rf][a-z]*\b|\bdel\s+\/|\b(?:rd|rmdir)\s+\/s\b/i;
/** 搬运/复制(只给P2用;robocopy自身即搬运) */
const RE_MOVE_COPY = /File\]::(?:Move|Copy)|\b(?:Move-Item|Copy-Item)\b|(?<=^|[|{(]\s*)mi(?=\s|$|[|});&])|\brobocopy\b/i;
/** 已排查重解析点(junction/symlink)的证据 */
// 2026-11-30(修):robocopy的排点是/XJ,原来的/E恰好是会跟junction的那个开关
const RE_REPARSE_GUARD = /ReparsePoint|LinkTarget|Attributes\s*-band|robocopy\b[^\n]*\/[Xx][Jj]\b|Get-ChildItem[^\n]*-Attributes/i;
/** 走回收站(非永久删) */
const RE_RECYCLE = /SendToRecycleBin|RecycleBin|Microsoft\.VisualBasic\.FileIO/i;
/** 先收清单到集合变量(合规写法):命中则不把该句记进枚举上下文,P1/P2不跨句误拦 */
// 2026-11-30(修3):上一轮删掉了这条豁免,连工序闸自己提示的标准写法都被拦
const RE_COLLECT = /Generic\.List\[|System\.Collections\.ArrayList|=\s*@\(|\$[A-Za-z_]\w*\s*=\s*@?\(\s*(?:Get-ChildItem|gci|ls|\[System\.IO\.Directory\]::Enumerate)/i;

/**
 * 命令原文摘要(**留痕专用**·纯函数):换行/连续空白压一格；过长取「头 140 ＋ … ＋ 尾 50」
 *
 * 由来(2026-10-08 全面检查批)：原拦下留痕只写`findings[].sample`(截断片段的片段)，
 * 实测出现`Get-ChildItem $t -Recurse`这类无从判读的样本 ⇒ 真拦/误拦事后**不可复核**
 * (P1的误拦面正是因此长期没被发现)。命令全文一律进留痕与错误信息
 */
export function clipCommand(text, head = 140, tail = 50) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= head + tail + 5) return s;
  return s.slice(0, head) + ' … ' + s.slice(-tail);
}

/**
 * 纯函数:判定一条命令的工序风险
 *
 * @param {string} text将要执行的命令原文
 * @returns {{ level: 'ok'|'report'|'block', findings: Array<{rule:string,level:'report'|'block',why:string,sample:str
 * ing}> }}
 */
/** 剥掉安全引号:提交信息与echo文案里的词不是命令 */
function stripSafeQuoted(text) {
  const t = String(text ?? '');
  const stripMsg = (x) => x.replace(/(?:-[a-zA-Z]*m|--message)(?:=|\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi,
    (m, q) => (q.startsWith('"') && /\$\(|`/.test(q) ? m : m.slice(0, m.length - q.length) + '""'));
  const out = /\bgit\s+(?:commit|tag|merge|revert|notes)\b/i.test(t) ? stripMsg(t) : t;
  return out.replace(/(\becho\s+)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi,
    (m, p, q) => (q.startsWith('"') && /\$\(|`/.test(q) ? m : p + '""'));
}

/** 规范化绝对与相对路径(小写、正斜杠、去尾部通配与多余./段) */
function normPath(raw) {
  let p = String(raw ?? '').trim().replace(/^["']|["']$/g, '').toLowerCase().replace(/\\/g, '/');
  if (!p || /^[a-z]+:\/\//.test(p)) return '';
  p = p.replace(/[/*]+$/, '');
  if (!p) return '.';
  if (/^[a-z]:/.test(p)) return p;
  const parts = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..' && parts.length && parts[parts.length - 1] !== '..') parts.pop();
    else parts.push(seg);
  }
  return parts.length ? parts.join('/') : '.';
}

/** 提取命令里的绝对路径与相对路径，用于跨句判「枚举与改盘是不是同一棵树」 */
function pathsIn(s) {
  const text = String(s ?? '');
  const out = new Set();
  const add = (raw) => { const p = normPath(raw); if (p) out.add(p); };
  // 1. 盘符绝对路径
  for (const m of text.matchAll(/[A-Za-z]:[\\/][^\s'";|&,)]*/g)) add(m[0]);
  // 2. 显式相对路径(./、../、单独.或..)
  for (const m of text.matchAll(/(?:^|[\s"'=,(])(\.\.?[\\/][^\s'";|&,)]*|\.\.?(?=[\s"'|&,)]|$))/g)) add(m[1]);
  // 3. 含斜杠的相对路径(排除开关/s与URL)
  for (const m of text.matchAll(/(?:^|[\s"'=,(])([A-Za-z0-9_.\u4e00-\u9fa5][^\s'";|&,):]*[\\/][^\s'";|&,)]*)/g)) add(m[1]);
  // 4. 枚举/改盘命令或-Path/-LiteralPath后的单段相对目录名
  const reBare = /(?:^|[|{(\s])(?:(?:Get-ChildItem|gci|ls|dir|Move-Item|Remove-Item|Copy-Item|mi|ri|rm|del|rd|rmdir|robocopy)\s+(?:(?:-[A-Za-z]+|\/[A-Za-z]+)\s+)*|(?:-Path|-LiteralPath)\s+)(["']?)([A-Za-z0-9_\u4e00-\u9fa5][A-Za-z0-9_.\-\u4e00-\u9fa5]*)\1(?=\s|$|[|});&,])/gi;
  for (const m of text.matchAll(reBare)) add(m[2]);
  return [...out];
}

function isAbsPath(p) {
  return /^[a-z]:/.test(p);
}

function relatedPath(a, b) {
  if (!a.length || !b.length) return false;
  return a.some((x) => b.some((y) => {
    if (isAbsPath(x) !== isAbsPath(y)) return false;
    if (x === y || x.startsWith(y + '/') || y.startsWith(x + '/')) return true;
    if ((x === '.' || x === '..') && !y.startsWith('..')) return true;
    if ((y === '.' || y === '..') && !x.startsWith('..')) return true;
    return false;
  }));
}

/** 按顶层语句切段:分号、&&、||与换行;管道不算分段(边枚举边改盘常在同一条管道里) */
function statements(s) {
  return String(s).split(/[;\r\n]+|\s*&&\s*|\s*\|\|\s*/).map((x) => x.trim()).filter(Boolean);
}

export function evaluateCommand(text) {
  const s = stripSafeQuoted(String(text ?? ''));
  const findings = [];
  let firstEnum = null;
  const p1 = [];
  const p2 = [];
  // 2026-11-30(修):改成逐语句判「同句内枚举在前、改盘在后」——原来比全文首次索引,
  // 前面垫一句Remove-Item就能把后面的递归枚举|Move-Item一起放过
  // 2026-11-30(修2):切句后要保留「上一句是枚举」的上下文——跨行/分号的老写法
  // (gci X -r换行Remove-Item X\*)曾只剩P3报告;跨句只对同一棵树的路径生效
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
  if (/File\]::Delete|\bRemove-Item\b|\brm\s+-[a-z]*[rf][a-z]*\b|\bdel\s+\//i.test(s) && !RE_RECYCLE.test(s)) {
    findings.push({
      rule: 'P3-永久删除（非回收站）',
      level: 'report',
      why: '本仓纪律：删除一律走回收站，可恢复。',
      sample: (/\bRemove-Item\b|\brm\s+-[a-z]*[rf][a-z]*\b|File\]::Delete/i.exec(s) ?? [''])[0],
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
// 2026-11-23 校正注:本件导出供procedure-probe用；旧注「去导出」与代码不符，已改
export function profileFromText(t) {
  const s = String(t ?? '');
  const crlf = (s.match(/\r\n/g) ?? []).length;
  const lfOnly = (s.match(/(?<!\r)\n/g) ?? []).length;
  if (crlf > 0 && lfOnly > 0) return 'mixed';
  if (crlf > 0) return 'crlf';
  if (lfOnly > 0) return 'lf';
  return 'none';
}

/**
 * 纯函数:比较两个**已探好的** profile
 * `none`/`absent`(原本无换行/文件不存在)⇒ 不算破
 */
export function compareProfiles(before, after) {
  const skip = before === 'none' || before === 'absent' || before === undefined;
  return { broke: !skip && before !== after, before, after };
}
