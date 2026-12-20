/**
 * 做什么:components/delete-guard.js —— 删除闸:直删命令一律拦,要求走回收站
 * 入口:NAME、inTemp、targetsOf、trackCdBase、decide、check、mount
 * 判据:node --check;探针test/guards.cases.mjs(rm/Remove-Item/find -delete/xargs拦,回收站写法与临时区放行);红=拦截/放行与用例不符
 * 变更:2026-11-01 大人令新建(AGENTS第三条「删除一律走回收站」的机器化)
 * 变更:2026-12-14: 删文件分支改用REMOVE_TOOLS,补拦宿主remove/delete_file/ops_delete_file
 * 2026-12-17(Gemini 4 Neon): v10 P0-4——run_code/code 接入 extractRunCodeShellPayloads 与 stripCodeLiterals 防文档字面量误拦;排除 Python del obj[...] 语句
 * 2026-12-12: 复用SHELL_TOOLS纳run_code/code;RECYCLE_HINT仅在段内无直删动词时豁免;补find -delete/xargs与PS逗号多路径逐一校验inTemp;导出targetsOf/trackCdBase供approval-gate复用
 * ⚠ 踩过:不拦会静默直删;拦太死会挡住临时件清理,所以scratch与 %TEMP% 放行
 */

import { isAbsolute, posix, resolve, win32 } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { DSH_SCRATCH, getDshScratch } from '../../../_shared/core/dsh-paths.mjs';
import { SHELL_TOOLS, REMOVE_TOOLS, extractRunCodeShellPayloads, resolveAnyPath, splitKeepingDelims, stripCodeLiterals, stripComments, stripSafeQuoted } from './shared.js';

export const NAME = 'delete-guard';

/** 直删动词(收紧到命令位或命令替换位,保留git rm,防误杀rg Remove-Item) */
const DELETE_VERB = /(?:^\s*(?:(?:[A-Za-z_]\w*=\S*\s+)*(?:sudo|env|command|nohup)\s+)*(?:git(?:\.exe)?\s+)?|(?:\$\(|`)\s*)(?:["'])?(?:(?:[A-Za-z]:)?[^\s;&|(`"']*[\\/])?(rm|rmdir|rd|del|erase|unlink|ri|Remove-Item|Clear-Content)(?:\.exe)?(?=[\s"'`)]|$)/i;

/** 单个词是不是删除动词(取目标参数用) */
const VERB_ONLY = /^(?:(?:[A-Za-z]:)?[^\s;&|(`"']*[\\/])?(rm|rmdir|rd|del|erase|unlink|ri|Remove-Item|Clear-Content)(?:\.exe)?$/i;

/** Windows cmd系删除动词(其后/[a-zA-Z0-9]+为开关而非POSIX路径) */
const CMD_DEL_VERB = /^(?:(?:[A-Za-z]:)?[^\s;&|(`"']*[\\/])?(?:del|erase|rd|rmdir)(?:\.exe)?$/i;

/** find -delete 与 xargs 直删变体 */
const FIND_DELETE_RE = /(?:^\s*(?:(?:[A-Za-z_]\w*=\S*\s+)*(?:sudo|env|command|nohup)\s+)*|(?:\$\(|`)\s*)(?:[^\s;&|(`"']*[\\/])?find(?:\.exe)?\b[^\n;&|]*\s-delete(?=\s|$)/i;
const XARGS_DELETE_RE = /(?:^\s*(?:(?:[A-Za-z_]\w*=\S*\s+)*(?:sudo|env|command|nohup)\s+)*|(?:\$\(|`)\s*)(?:[^\s;&|(`"']*[\\/])?xargs(?:\.exe)?\b[^\n;&|]*\s(?:[^\s;&|("']*[\\/])?(?:rm|rmdir|rd|del|erase|unlink|ri|Remove-Item)(?:\.exe)?(?=\s|$)/i;

/** 回收站写法:仅在段内无直删动词时豁免 */
const RECYCLE_HINT = /SendToRecycleBin|Microsoft\.VisualBasic\.FileIO/i;

/** 临时区根:resolve后的绝对路径再比前缀 */
const TEMP_ROOTS = [
  resolve(tmpdir()),
  resolve(homedir(), 'AppData', 'Local', 'Temp'),
  win32.resolve('E:/Dev/Cache/dsh-scratch'),
  resolve(DSH_SCRATCH),
].map((p) => normPath(p));

function normPath(p) {
  return String(p || '').replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
}

/** 目标逐个resolve再比临时区 */
export function inTemp(p, baseDir = '') {
  const raw = String(p || '').trim();
  if (!raw) return false;
  if (/^[\\/]{2}/.test(raw)) return false;
  const rawPosix = raw.replace(/\\/g, '/');
  const unixNorm = posix.normalize(rawPosix).toLowerCase().replace(/\/+$/, '');
  if (unixNorm === '/tmp' || unixNorm.startsWith('/tmp/')) return true;
  const base = String(baseDir || '').trim();
  if (base && /^[\\/]{2}/.test(base)) return false;
  if (base && !isAbsolute(raw) && !rawPosix.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(raw)) {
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

function splitShellArgs(seg) {
  const out = [];
  let cur = '';
  let q = '';
  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i];
    if (q) {
      cur += ch;
      if (ch === '\\' && q === '"' && i + 1 < seg.length) { i += 1; cur += seg[i]; }
      else if (ch === q) q = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { q = ch; cur += ch; continue; }
    if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function splitUnquotedComma(tok) {
  const out = [];
  let cur = '';
  let q = '';
  for (let i = 0; i < tok.length; i += 1) {
    const ch = tok[i];
    if (q) {
      cur += ch;
      if (ch === '\\' && q === '"' && i + 1 < tok.length) { i += 1; cur += tok[i]; }
      else if (ch === q) q = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { q = ch; cur += ch; continue; }
    if (ch === ',') {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const stripOuter = (s) => String(s || '').replace(/^["'`$()]+/, '').replace(/["'`)]+$/g, '').trim();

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

/** 纯判定:返回null或 { reason, sample } */
export function decide(exec) {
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
  const cleanCmd = isCodeTool
    ? [stripSafeQuoted(stripCodeLiterals(stripComments(exec._cmd))), ...extractRunCodeShellPayloads(exec._cmd)].filter(Boolean).join('\n')
    : stripSafeQuoted(exec._cmd);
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
    // 2026-12-17(Gemini 4 Neon): 排除 Python 切片/字典项删除语句 del obj[...]
    if (/^\s*del\s+[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*\s*\[[^\n\\]*\]\s*(?:,.*)?$/.test(seg)) continue;
    // 2026-12-20: 排除 JS/Python 变量赋值(如 let rd = ... / rd = rd.replace(...)), 只拦命令行 rd 删除
    if (/^\s*(?:let|const|var)\s+rd\s*=|^\s*rd\s*=(?!=)/.test(seg)) continue;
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
