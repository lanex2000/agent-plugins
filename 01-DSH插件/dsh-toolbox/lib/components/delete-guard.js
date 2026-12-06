/**
 * 做什么:components/delete-guard.js —— 删除闸:直删命令一律拦，要求走回收站
 * 入口:check、mount、NAME、decide(纯判定)
 * 判据:node --check；探针test/delete-guard.cases.mjs(rm/Remove-Item拦，回收站写法放行，scratch放行)；红＝拦截/放行与用例不符
 * 变更:2026-11-01 大人令新建(AGENTS第三条「删除一律走回收站」的机器化)
 * 2026-11-28(Gemini 4 Neon): 纳入ops_run_background与ops_remove直删拦截(判据:node --check)
 * 2026-11-30(Gemini 4 Neon): 先经stripSafeQuoted并剥行尾#注释防文案误拦与注释绕过,inTemp兼容cwd/workdir并在Windows放行/tmp
 * 2026-12-02(Gemini 4 Neon): DELETE_VERB收紧到命令位防误杀rg Remove-Item,跳过cmd的/f /q开关,剥离-Path:前缀防绕过(DSH-P1-4)
 * ⚠ 踩过:不拦会静默直删；拦太死会挡住临时件清理，所以scratch与 %TEMP% 放行
 *
 * 规则:
 * 1) 命中:rm、rm -rf、del、rd /s、rmdir、Remove-Item、erase、unlink
 * 2) 放行:命令里带回收站写法(SendToRecycleBin / Microsoft.VisualBasic.FileIO)
 * 3) 放行:目标在E:/Dev/Cache/dsh-scratch、%TEMP%、/tmp下(临时件本来就要清)
 * 4) 逃生口:DELETE_GUARD_OFF=1
 */

import { isAbsolute, posix, resolve, win32 } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { COMMAND_TOOLS, cmdText, resolveAnyPath, splitKeepingDelims, stripComments, stripSafeQuoted, toolName } from './shared.js';

export const NAME = 'delete-guard';

const SHELL_TOOLS = new Set([...COMMAND_TOOLS, 'ops_run_background']);

/** 直删动词(收紧到命令位或命令替换位,保留git rm,防误杀rg Remove-Item)(Gemini 4 Neon) */
// 2026-12-02(Gemini 4 Neon):去掉裸(仅认$(或反引号,不再误拦rg "(rm)" src/
const DELETE_VERB = /(?:^\s*(?:(?:[A-Za-z_]\w*=\S*\s+)*(?:sudo|env|command|nohup)\s+)*(?:git(?:\.exe)?\s+)?|(?:\$\(|`)\s*)(?:["'])?(?:(?:[A-Za-z]:)?[^\s;&|(`"']*[\\/])?(rm|rmdir|rd|del|erase|unlink|ri|Remove-Item|Clear-Content)(?:\.exe)?(?=[\s"'`)]|$)/i;

/** 单个词是不是删除动词(取目标参数用) */
const VERB_ONLY = /^(?:(?:[A-Za-z]:)?[^\s;&|(`"']*[\\/])?(rm|rmdir|rd|del|erase|unlink|ri|Remove-Item|Clear-Content)(?:\.exe)?$/i;

/** Windows cmd系删除动词(其后/[a-zA-Z0-9]+为开关而非POSIX路径) */
const CMD_DEL_VERB = /^(?:(?:[A-Za-z]:)?[^\s;&|(`"']*[\\/])?(?:del|erase|rd|rmdir)(?:\.exe)?$/i;

/** 回收站写法:命中这些就放行 */
const RECYCLE_HINT = /SendToRecycleBin|Microsoft\.VisualBasic\.FileIO/i;

/** 临时区根:resolve后的绝对路径再比前缀(2026-11-30从正则改成路径比对) */
const TEMP_ROOTS = [
  resolve(tmpdir()),
  resolve(homedir(), 'AppData', 'Local', 'Temp'),
  win32.resolve('E:/Dev/Cache/dsh-scratch'),
].map((p) => normPath(p));

function normPath(p) {
  return String(p || '').replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
}

/** 目标逐个resolve再比临时区
 * 2026-11-30(修):原来整段只要出现/tmp就把同段其余目标一起放行,ops_remove的..也不消解
 * 2026-11-30(Gemini 4 Neon): 兼容cwd/workdir,并在Windows下先消解..后显式放行/tmp */
export function inTemp(p, baseDir = '') {
  const raw = String(p || '').trim();
  if (!raw) return false;
  // 2026-12-01(Gemini 4 Neon): raw与base双向排除UNC/混合双斜杠(//,\\,\/,/\),并支持baseDir=/tmp下相对路径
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
  return TEMP_ROOTS.some((r) => n === r || n.startsWith(r + '/'));
}

/** 一段里的删除目标参数(去掉开关与包着的引号,剥离-Path:前缀,跳过cmd短开关)(Gemini 4 Neon) */
function targetsOf(seg) {
  // 2026-11-30(修3):引号内的空格不许劈开,否则带空格的临时文件名会被劈开误判
  const parts = String(seg).match(/"[^"]*"|'[^']*'|`[^`]*`|\S+/g) || [];
  const clean = parts.map((t) => t.replace(/^["'`$()]+/, '').replace(/["'`)]+$/g, ''));
  const i = clean.findIndex((x) => VERB_ONLY.test(x));
  if (i < 0) return [];
  const isCmd = CMD_DEL_VERB.test(clean[i]);
  const out = [];
  for (let k = i + 1; k < clean.length; k++) {
    let x = clean[k];
    if (/^-(?:Filter|Include|Exclude|Stream)$/i.test(x)) { k++; continue; }   // 开关连同其值一起跳过
    const pathPref = /^-(?:Path|LiteralPath):(.+)$/i.exec(x);
    if (pathPref) {
      x = pathPref[1].replace(/^["'`]+|["'`]+$/g, '');
      if (x) out.push(x);
      continue;
    }
    if (/^-/.test(x)) continue;
    if (isCmd && /^\/[a-zA-Z0-9]+(?::[a-zA-Z0-9-]+)?$/.test(x)) continue;
    out.push(x);
  }
  return out.filter(Boolean);
}

/** 纯判定:返回null或 { reason, sample } */
export function decide(exec) {
  const tn = toolName(exec);
  const baseDir = String(exec?.arguments?.cwd ?? exec?.arguments?.workdir ?? exec?.cwd ?? '').trim();
  if (tn === 'ops_remove') {
    const raw = exec?.arguments?.paths ?? [exec?.arguments?.path ?? exec?.arguments?.file_path ?? ''];
    const targets = (Array.isArray(raw) ? raw : [raw]).map((x) => String(x || '').trim()).filter(Boolean);
    const badTarget = targets.find((t) => !inTemp(t, baseDir));
    if (!badTarget) return null;
    return {
      reason: 'ops_remove ' + badTarget.slice(0, 70),
      sample: 'PowerShell: [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, \'OnlyErrorDialogs\', \'SendToRecycleBin\')',
    };
  }
  if (!SHELL_TOOLS.has(tn)) return null;
  const cmd = cmdText(exec?.arguments);
  // 2026-11-30(Gemini 4 Neon): 先剥git commit -m/echo安全引号再判,消除提交文案带rm/del误拦
  const cleanCmd = stripSafeQuoted(cmd);
  if (!cleanCmd) return null;
  // 2026-11-27:豁免要逐段判——原来整条命令里任意位置出现回收站写法或临时目录，
  //   就把同一行里的另一处直删一起放行
  // 2026-11-30(修):段内还要逐目标判;git rm是版本操作,不是直删磁盘
  // 2026-12-01(Gemini 4 Neon): 引号感知切段并区分分隔符——仅&&/;/换行才沿用cd目标,防cd /tmp || rm或cd /tmp & rm绕过
  let curBase = baseDir;
  const tokens = splitKeepingDelims(cleanCmd);
  const bad = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].type !== 'seg') continue;
    const seg = stripComments(tokens[i].text, { slash: false }).trim();
    if (!seg) continue;
    const cd = /^cd\s+(?:(?:\/d|-[LP]|--)\s+)*["']?([^"'|;&]+)["']?$/i.exec(seg);
    if (cd) {
      // 2026-12-01(Gemini 4 Neon): 同时校验前驱与后继分隔符——条件分支(||/&&)后的cd可能被短路跳过,不更新curBase
      const prevDelim = tokens[i - 1]?.type === 'delim' ? tokens[i - 1].text : '';
      const nextDelim = tokens[i + 1]?.type === 'delim' ? tokens[i + 1].text : '';
      const prevOk = !prevDelim || prevDelim === ';' || prevDelim === '\n';
      const nextOk = !nextDelim || nextDelim === '&&' || nextDelim === ';' || nextDelim === '\n';
      if (prevOk && nextOk) {
        const next = cd[1].trim();
        curBase = /^[\\/]{2}/.test(next)
          ? next
          : (isAbsolute(next) || next.startsWith('/') || /^[A-Za-z]:[\\/]/.test(next) ? next : resolveAnyPath(next, curBase));
      }
      continue;
    }
    if (RECYCLE_HINT.test(seg)) continue;
    // 2026-11-30(修2):只豁免git rm --cached(只动索引);git rm -rf src会删工作区文件,照拦
    if (/^\s*git(?:\.exe)?\s+rm\b/i.test(seg) && /--cached\b/i.test(seg)) continue;
    if (!DELETE_VERB.test(seg)) continue;
    const targets = targetsOf(seg);
    // 2026-11-30(修2):管道喂进来的删除提不出目标(Get-Item x | Remove-Item -Force),
    // 原来some()空数组判假直接放行 ⇒ 目标未知一律按不安全处理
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
