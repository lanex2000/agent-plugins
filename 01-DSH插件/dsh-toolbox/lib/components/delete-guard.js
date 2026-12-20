/**
 * 做什么:components/delete-guard.js —— 删除闸:直删命令与宿主删文件工具一律拦,要求走回收站(临时区放行)
 * 入口:NAME、inTemp、targetsOf、trackCdBase、decide、check、mount
 * 判据:node --check;node test/guards.cases.mjs 与 STRICT_MATRIX=1 node test/guard-matrix.cases.mjs(直删/包装器/.NET/robocopy/DeletePermanently/xargs/find -delete拦,回收站与临时区放行)
 * 变更:2026-12-20(Gemini 4 Neon): 收敛现役实现——复用SHELL_TOOLS/REMOVE_TOOLS;支持cmd ^与PS反引号去混淆、壳包装器/iex及管道iex展开、.NET File/Directory::Delete与FileInfo/DirectoryInfo.Delete、robocopy /mir|/purge、VB DeletePermanently、-WhatIf仅豁免PS原生删除;run_code/code过extractRunCodeShellPayloads与stripCodeLiterals;排除Python del obj[...]与rd=赋值;支持环境变量与任意用户Temp临时区校验
 * ⚠ 踩过:不拦会静默直删;拦太死会挡住临时件清理,所以scratch与%TEMP%等临时区放行
 */

import { isAbsolute, posix, resolve, win32 } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { DSH_SCRATCH, getDshScratch } from '../../../_shared/core/dsh-paths.mjs';
import { SHELL_TOOLS, REMOVE_TOOLS, extractRunCodeShellPayloads, isWinPathClosingBackslash, resolveAnyPath, splitKeepingDelims, stripCodeLiterals, stripComments, stripSafeQuoted } from './shared.js';

// === 常量与规则表 ===
export const NAME = 'delete-guard';

/** 直删动词(收紧到命令位或命令替换位,仅保留git rm --cached,补PS别名clc,防误杀rg Remove-Item) */
const DELETE_VERB = /(?:^\s*(?:(?:[A-Za-z_]\w*=\S*\s+)*(?:sudo|env|command|nohup)\s+)*(?:git(?:\.exe)?\s+)?|(?:\$\(|`)\s*)(?:["'])?(?:(?:[A-Za-z]:)?[^\s;&|(`"']*[\\/])?(rm|rmdir|rd|del|erase|unlink|ri|Remove-Item|Clear-Content|clc)(?:\.exe)?(?=[\s"'`)]|$)/i;

/** 单个词是不是删除动词(取目标参数用) */
const VERB_ONLY = /^(?:(?:[A-Za-z]:)?[^\s;&|(`"']*[\\/])?(rm|rmdir|rd|del|erase|unlink|ri|Remove-Item|Clear-Content|clc)(?:\.exe)?$/i;

/** .NET 直删方法与壳包装器展开 */
const DOTNET_DELETE_RE = /\[(?:System\.)?IO\.(?:File|Directory)\]::Delete\s*\(([^)]*)\)/i;
const DOTNET_OBJ_DELETE_RE = /(?:\[(?:System\.)?IO\.(?:File|Directory)Info\]::new\s*\(([^)]*)\)|\(\s*(?:Get-Item|gi|Get-ChildItem|gci|\[(?:System\.)?IO\.(?:File|Directory)Info\])\s+([^)]*)\))\s*\.Delete\s*\(/i;
const ROBOCOPY_PURGE_RE = /^\s*(?:[^\s;&|]*[\\/])?robocopy(?:\.exe)?\b[^\n;&|]*\s\/(?:mir|purge)(?=\s|$)/i;
const VB_DEL_PERM_RE = /\bDeletePermanently\b/i;
const SHELL_UNWRAP_RE = /^\s*(?:"(?:[^"\n]*[\\/])?(?:cmd|pwsh|powershell|bash|sh)(?:\.exe)?"|'(?:[^'\n]*[\\/])?(?:cmd|pwsh|powershell|bash|sh)(?:\.exe)?'|(?:[^\s;&|("']*[\\/])?(?:cmd|pwsh|powershell|bash|sh)(?:\.exe)?)\s+(?:(?:-\S+|\/\S+)\s+)*?(?:-Command|-command|-c|\/c|\/k)\s+(?:"([\s\S]*)"|'([\s\S]*)'|(.+))$/i;
const IEX_UNWRAP_RE = /^\s*(?:&\s*)?(?:iex|Invoke-Expression)\s+(?:\(\s*)?(?:"([\s\S]*)"|'([\s\S]*)'|(.+))\)?$/i;
const PS_WHATIF_VERB_RE = /^\s*(?:(?:[A-Za-z_]\w*=\S*\s+)*(?:sudo|env|command|nohup)\s+)*(?:Remove-Item|ri|Clear-Content|clc)(?:\.exe)?(?=\s|$)/i;
const MAX_UNWRAP_DEPTH = 6;

/** 剥离 cmd ^ 与 PowerShell 词内反引号混淆,不破坏 bash 命令替换 */
function deobfuscateShell(s) {
  return String(s || '')
    .replace(/\^([A-Za-z0-9_.\-\\/])/g, '$1')
    .replace(/(?<=[A-Za-z0-9_\-])[`](?=[A-Za-z0-9_\-])/g, '');
}

/** Windows cmd系删除动词(其后/[a-zA-Z0-9]+为开关而非POSIX路径) */
const CMD_DEL_VERB = /^(?:(?:[A-Za-z]:)?[^\s;&|(`"']*[\\/])?(?:del|erase|rd|rmdir)(?:\.exe)?$/i;

/** find -delete 与 xargs 直删变体 */
const FIND_DELETE_RE = /(?:^\s*(?:(?:[A-Za-z_]\w*=\S*\s+)*(?:sudo|env|command|nohup)\s+)*|(?:\$\(|`)\s*)(?:[^\s;&|(`"']*[\\/])?find(?:\.exe)?\b[^\n;&|]*\s-delete(?=\s|$)/i;
const XARGS_DELETE_RE = /(?:^\s*(?:(?:[A-Za-z_]\w*=\S*\s+)*(?:sudo|env|command|nohup)\s+)*|(?:\$\(|`)\s*)(?:[^\s;&|(`"']*[\\/])?xargs(?:\.exe)?\b[^\n;&|]*\s(?:[^\s;&|("']*[\\/])?(?:rm|rmdir|rd|del|erase|unlink|ri|Remove-Item)(?:\.exe)?(?=\s|$)/i;

/** 临时区根:resolve后的绝对路径再比前缀 */
const TEMP_ROOTS = [
  resolve(tmpdir()),
  resolve(homedir(), 'AppData', 'Local', 'Temp'),
  win32.resolve('E:/Dev/Cache/dsh-scratch'),
  resolve(DSH_SCRATCH),
].map((p) => normPath(p));

// === 临时区路径校验 ===
function normPath(p) {
  return String(p || '').replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
}

/** 识别并安全校验环境变量临时目录与任意用户 AppData/Local/Temp */
function isWinTempPattern(rawStr) {
  const s = String(rawStr || '').trim().replace(/^["']+|["']+$/g, '').replace(/\\/g, '/');
  if (!s || /["'`\x00-\x1f\x7f]/.test(s)) return false;
  const match = /^(?:\$env:(?:temp|tmp)|%(?:temp|tmp)%|\$env:localappdata\/temp|%localappdata%\/temp|[a-z]:\/users\/[^/]+\/appdata\/local\/temp)(\/.*)?$/i.exec(s);
  if (!match) return false;
  const sub = match[1] || '';
  if (!sub) return true;
  const normSub = posix.normalize('/_root' + sub).toLowerCase();
  return normSub === '/_root' || normSub.startsWith('/_root/');
}

/** 目标逐个resolve再比临时区 */
export function inTemp(p, baseDir = '') {
  const raw = String(p || '').trim();
  if (!raw) return false;
  if (/^[\\/]{2}/.test(raw)) return false;
  if (isWinTempPattern(raw)) return true;
  const rawPosix = raw.replace(/\\/g, '/');
  const unixNorm = posix.normalize(rawPosix).toLowerCase().replace(/\/+$/, '');
  if (unixNorm === '/tmp' || unixNorm.startsWith('/tmp/')) return true;
  const base = String(baseDir || '').trim();
  if (base && /^[\\/]{2}/.test(base)) return false;
  if (base && !isAbsolute(raw) && !rawPosix.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(raw)) {
    if (isWinTempPattern(base)) {
      const joined = posix.normalize('/_root/' + rawPosix).toLowerCase();
      if (joined === '/_root' || joined.startsWith('/_root/')) return true;
    }
    const baseNorm = posix.normalize(base.replace(/\\/g, '/')).toLowerCase().replace(/\/+$/, '');
    if (baseNorm === '/tmp' || baseNorm.startsWith('/tmp/')) {
      const joined = posix.normalize(posix.join(baseNorm, rawPosix)).toLowerCase().replace(/\/+$/, '');
      if (joined === '/tmp' || joined.startsWith('/tmp/')) return true;
    }
  }
  const abs = resolveAnyPath(raw, base);
  const n = normPath(abs);
  if (!n) return false;
  const dynScratch = normPath(resolve(getDshScratch()));
  if (dynScratch && (n === dynScratch || n.startsWith(dynScratch + '/'))) return true;
  return TEMP_ROOTS.some((r) => n === r || n.startsWith(r + '/'));
}

// === 参数提取与目录跟踪 ===
function splitQuotedBy(str, isSep, trimParts = false) {
  const out = [];
  let cur = '';
  let q = '';
  const push = () => {
    const val = trimParts ? cur.trim() : cur;
    if (val) out.push(val);
    cur = '';
  };
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (q) {
      cur += ch;
      if (ch === '\\' && q === '"' && i + 1 < str.length) {
        if (!isWinPathClosingBackslash(str, i, cur)) { i += 1; cur += str[i]; }
      } else if (ch === q) q = '';
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (isSep(ch)) { push(); continue; }
    cur += ch;
  }
  push();
  return out;
}

const splitShellArgs = (seg) => splitQuotedBy(seg, (ch) => /\s/.test(ch), false);
const splitUnquotedComma = (tok) => splitQuotedBy(tok, (ch) => ch === ',', true);

const stripOuter = (s) => String(s || '').replace(/^["'`(]+/, '').replace(/^\$\(/, '').replace(/["'`)]+$/g, '').trim();

/** 一段里的删除目标参数(引号感知,支持-Path:前缀、cmd短开关跳过与PS逗号多路径逐一拆分) */
export function targetsOf(seg) {
  const rawParts = splitShellArgs(String(seg || ''));
  const i = rawParts.findIndex((x) => VERB_ONLY.test(stripOuter(x)));
  if (i < 0) return [];
  const isCmd = CMD_DEL_VERB.test(stripOuter(rawParts[i]));
  const out = [];
  const pushPaths = (expr) => {
    for (const piece of splitUnquotedComma(expr)) {
      const p = stripOuter(piece);
      if (p) out.push(p);
    }
  };
  for (let k = i + 1; k < rawParts.length; k += 1) {
    const raw = rawParts[k];
    const clean = stripOuter(raw);
    if (/^-(?:Filter|Include|Exclude|Stream)$/i.test(clean)) { k += 1; continue; }
    const pathPref = /^-(?:Path|LiteralPath):(.+)$/i.exec(raw);
    if (pathPref) {
      pushPaths(pathPref[1]);
      continue;
    }
    if (/^-/.test(raw)) continue;
    if (isCmd && /^\/[a-zA-Z0-9]+(?::[a-zA-Z0-9-]+)?$/.test(clean)) continue;
    pushPaths(raw);
  }
  return out;
}

function findTargetsOf(seg) {
  const parts = splitShellArgs(String(seg || ''));
  const fi = parts.findIndex((x) => /^(?:[^\s;&|(`"']*[\\/])?find(?:\.exe)?$/i.test(stripOuter(x)));
  if (fi < 0) return [];
  const out = [];
  for (let k = fi + 1; k < parts.length; k += 1) {
    const t = stripOuter(parts[k]);
    if (!t) continue;
    if (!out.length && /^-[HLP]$/.test(t)) continue;
    if (/^[-!(]/.test(t)) break;
    out.push(t);
  }
  return out;
}

/** 仅在无条件分隔符(;/换行/&&)包裹的cd段更新工作目录,供delete-guard与approval-gate共用 */
export function trackCdBase(seg, tokens, idx, curBase) {
  const cd = /^cd\s+(?:(?:\/d|-[LP]|--)\s+)*["']?([^"'|;&]+)["']?$/i.exec(seg);
  if (!cd) return null;
  const prevDelim = tokens[idx - 1]?.type === 'delim' ? tokens[idx - 1].text : '';
  const nextDelim = tokens[idx + 1]?.type === 'delim' ? tokens[idx + 1].text : '';
  const prevOk = !prevDelim || prevDelim === ';' || prevDelim === '\n';
  const nextOk = !nextDelim || nextDelim === '&&' || nextDelim === ';' || nextDelim === '\n';
  if (!prevOk || !nextOk) return curBase;
  const next = cd[1].trim();
  return /^[\\/]{2}/.test(next)
    ? next
    : (isAbsolute(next) || next.startsWith('/') || /^[A-Za-z]:[\\/]/.test(next) ? next : resolveAnyPath(next, curBase));
}

// === 核心判定逻辑 ===
/** 纯判定:返回null或 { reason, sample } */
export function decide(exec, depth = 0) {
  if (depth > MAX_UNWRAP_DEPTH) return null;
  const tn = exec._tool;
  const args = exec.arguments;
  const baseDir = String(args.cwd ?? args.workdir ?? exec.cwd ?? '').trim();
  if (REMOVE_TOOLS.has(tn)) {
    const raw = args.paths ?? [args.path ?? args.file_path ?? ''];
    const targets = (Array.isArray(raw) ? raw : [raw]).map((x) => String(x || '').trim()).filter(Boolean);
    const badTarget = targets.find((t) => !inTemp(t, baseDir));
    if (!badTarget) return null;
    return {
      reason: tn + ' ' + badTarget.slice(0, 70),
      sample: 'PowerShell: [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, \'OnlyErrorDialogs\', \'SendToRecycleBin\')',
    };
  }
  if (!SHELL_TOOLS.has(tn)) return null;
  const isCodeTool = tn === 'run_code' || tn === 'code';
  const rawCmd = deobfuscateShell(exec._cmd);
  const cleanCmd = isCodeTool
    ? [stripSafeQuoted(stripCodeLiterals(stripComments(rawCmd))), ...extractRunCodeShellPayloads(rawCmd)].filter(Boolean).join('\n')
    : stripSafeQuoted(rawCmd);
  if (!cleanCmd) return null;
  let curBase = baseDir;
  const tokens = splitKeepingDelims(cleanCmd);
  const bad = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].type !== 'seg') continue;
    const seg = stripComments(tokens[i].text, { slash: false }).trim();
    if (!seg) continue;
    const nextBase = trackCdBase(seg, tokens, i, curBase);
    if (nextBase !== null) { curBase = nextBase; continue; }
    if (/^\s*git(?:\.exe)?\s+rm\b/i.test(seg) && /--cached\b/i.test(seg)) continue;
    // 展开 cmd /c / cmd /k / pwsh -Command / iex / Invoke-Expression 内嵌载荷
    const unwrapped = SHELL_UNWRAP_RE.exec(seg) || IEX_UNWRAP_RE.exec(seg);
    if (unwrapped && depth < MAX_UNWRAP_DEPTH) {
      let inner = unwrapped[1] ?? unwrapped[2] ?? unwrapped[3] ?? '';
      if (unwrapped[1] !== undefined) inner = inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      if (inner && decide({ ...exec, _cmd: inner, arguments: { ...args, command: inner } }, depth + 1)) {
        bad.push(seg);
        continue;
      }
    }
    // 管道输入 iex(如 'rm -rf /var' | iex)
    if (/^\s*(?:iex|Invoke-Expression)\s*$/i.test(seg) && i >= 2 && tokens[i - 1]?.type === 'delim' && tokens[i - 1].text === '|' && depth < MAX_UNWRAP_DEPTH) {
      const prevSeg = String(tokens[i - 2]?.text || '').trim();
      const qMatch = /^["']([\s\S]*)["']$/.exec(prevSeg);
      const inner = qMatch ? qMatch[1] : prevSeg;
      if (inner && decide({ ...exec, _cmd: inner, arguments: { ...args, command: inner } }, depth + 1)) {
        bad.push(prevSeg + ' | ' + seg);
        continue;
      }
    }
    // 排除 Python 切片/字典项/属性删除语句 del obj[...] / del obj.attr
    if (/^\s*del\s+[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*\s*\[[^\n\\]*\]\s*(?:,.*)?$/.test(seg)) continue;
    if (isCodeTool && /^\s*del\s+[A-Za-z_]\w*\.[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*\s*$/.test(seg)) continue;
    // 排除 JS/Python 变量赋值(如 let rd = ... / rd = rd.replace(...)),只拦命令行 rd 删除
    if (/^\s*(?:let|const|var)\s+rd\s*=|^\s*rd\s*=(?!=)/.test(seg)) continue;
    // VB DeletePermanently 不可豁免为回收站,非 temp 目标一律拦
    if (VB_DEL_PERM_RE.test(seg)) {
      const vbMatch = /\b(?:DeleteFile|DeleteDirectory)\s*\(([^)]*)\)/i.exec(seg);
      const vbTarget = vbMatch ? stripOuter(splitUnquotedComma(vbMatch[1] || '')[0] || '') : '';
      if (!vbTarget || !inTemp(vbTarget, curBase)) bad.push(seg);
      continue;
    }
    // robocopy /mir 或 /purge 会同步删除目标端多余文件,非 temp 目标一律拦
    if (ROBOCOPY_PURGE_RE.test(seg)) {
      const rcParts = splitShellArgs(seg);
      const rcPos = [];
      for (let k = 1; k < rcParts.length; k += 1) {
        const cleanTok = stripOuter(rcParts[k]);
        if (!cleanTok || /^[\/\-]/.test(cleanTok)) continue;
        rcPos.push(cleanTok);
      }
      const rcDest = rcPos[1] || '';
      if (!rcDest || !inTemp(rcDest, curBase)) bad.push(seg);
      continue;
    }
    // .NET FileInfo/DirectoryInfo::new(...).Delete() 与 (Get-Item ...).Delete()
    const dnObjMatch = DOTNET_OBJ_DELETE_RE.exec(seg);
    if (dnObjMatch) {
      const rawTarget = dnObjMatch[1] ?? dnObjMatch[2] ?? '';
      const cleanArgs = splitUnquotedComma(rawTarget).map((p) => stripOuter(p)).filter((p) => p && !/^-(?:Path|LiteralPath)$/i.test(p) && !/^-/.test(p));
      const cleanTargets = cleanArgs.map((p) => p.replace(/^-(?:Path|LiteralPath):/i, ''));
      if (!cleanTargets.length || cleanTargets.some((t) => !inTemp(t, curBase))) bad.push(seg);
      continue;
    }
    // .NET Delete 先于 -WhatIf 判定,并尊重 inTemp() 临时目录清理
    const dnMatch = DOTNET_DELETE_RE.exec(seg);
    if (dnMatch) {
      const dnArgs = splitUnquotedComma(dnMatch[1] || '').map((p) => stripOuter(p)).filter(Boolean);
      const dnTargets = dnArgs.filter((p) => !/^(?:\$?true|\$?false)$/i.test(p));
      if (!dnTargets.length || dnTargets.some((t) => !inTemp(t, curBase))) bad.push(seg);
      continue;
    }
    // -WhatIf 仅豁免 PowerShell 原生删除命令且不可混用 .NET/cmd del/POSIX rm
    if (/(?:^|\s)-WhatIf(?=$|\s)/i.test(seg) && PS_WHATIF_VERB_RE.test(seg)) continue;
    const hasDelVerb = DELETE_VERB.test(seg);
    const hasFindDel = FIND_DELETE_RE.test(seg);
    const hasXargsDel = XARGS_DELETE_RE.test(seg);
    if (!hasDelVerb && !hasFindDel && !hasXargsDel) continue;
    if (hasXargsDel) {
      bad.push(seg);
      continue;
    }
    if (hasFindDel) {
      const fTargets = findTargetsOf(seg);
      if (!fTargets.length || fTargets.some((t) => !inTemp(t, curBase))) bad.push(seg);
      continue;
    }
    const targets = targetsOf(seg);
    if (!targets.length || targets.some((t) => !inTemp(t, curBase))) {
      bad.push(seg);
    }
  }
  if (!bad.length) return null;
  return {
    reason: bad[0].slice(0, 80),
    sample: 'PowerShell: [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, \'OnlyErrorDialogs\', \'SendToRecycleBin\')；整目录用DeleteDirectory同参数',
  };
}

// === 对外检查与挂载 ===
export function check(exec) {
  const hit = decide(exec);
  if (hit === null) return null;
  return {
    source: NAME,
    detail: 'BLOCK delete ' + JSON.stringify(hit.reason).slice(0, 140),
    message: '[删除闸]拦直删命令：' + hit.reason + '，转回收站；——' + hit.sample + '；临时件请放E:/Dev/Cache/dsh-scratch后再清',
  };
}

export function mount(chain, config = {}) {
  chain.push({
    name: NAME,
    enabled: config.enabled !== false && process.env.DELETE_GUARD_OFF !== '1',
    check,
  });
  return chain;
}
