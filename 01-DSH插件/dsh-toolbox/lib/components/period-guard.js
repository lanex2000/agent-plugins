/**
 * 做什么:components/period-guard.js —— 句号硬闸:拦WRITE_TOOLS写入或编辑.md/.txt正文时净新增全角句号,确需写入须经提问工具一次性审批放行
 * 入口:NAME、defaultMode、WRITE_TOOLS、EDIT_TOOLS、BATCH_TOOLS、PATCH_TOOLS、isExemptPath、stripExemptLines、decide、reset、check、mount
 * 判据:node --check;node test/period-guard.cases.mjs末行CASES PASS;红=正文漏拦、分析文档被子串误豁免、..穿越豁免、裸填PERIOD_OK=1绕过或老文件编辑误拦
 * 变更:2026-12-20(Gemini 4 Neon) 收敛:移除工具参数PERIOD_OK=1绕过改为一次性提问票(env PERIOD_OK=1 仍生效);normPath经posix.normalize消解..;apply_patch跟踪*** Move to:;豁免01-创作与dsh-scratch目录;收紧EXEMPT_CHAT_ARCHIVE_RE边界防transcript-analysis.md等被子串误豁免;同rootCallId复用审批票(10分钟TTL)并提供reset清表
 * ⚠ 踩过:编辑老文档时上下文可能带历史句号,只判new_string相对old_string净新增才不会把正常修改卡死
 */
import { posix } from 'node:path';
import { getDshScratch } from '../../../_shared/core/dsh-paths.mjs';
import { resolveSessionId } from '../../../_shared/core/session-id.mjs';
import * as gateGuard from './gate-guard.js';
import { trimMap } from './shared.js';

// === 常量与规则表 ===
export const NAME = 'period-guard';
export const defaultMode = 'block';

export const WRITE_TOOLS = new Set(['write', 'write_file', 'ops_write_file', 'create_file', 'save_file']);
export const EDIT_TOOLS = new Set(['edit', 'edit_file', 'ops_edit_file', 'ops_replace']);
export const BATCH_TOOLS = new Set(['ops_batch']);
export const PATCH_TOOLS = new Set(['apply_patch']);

const TARGET_EXT_RE = /\.(?:md|txt)$/i;
// 仅豁免约定非正文目录(dsh-scratch 单独锚定真实根,避免子串误豁免)
const EXEMPT_PATH_RE = /(?:^|\/)(?:docs\/归档|01-创作|第三方|dsh-ops|test|spec)(?:\/|$)/i;
// 收紧归档名正则边界,防止 transcript-analysis.md 等分析文档被子串静默豁免
const EXEMPT_CHAT_ARCHIVE_RE = /(?:^|\/)(?:(?:私聊会话|会话导出|聊天记录|对话导出)(?:[\/._-]|$)|(?:chat[-_]?log|chat[-_]?export|transcript)(?:s?)(?:\.(?:md|txt)|[-_]\d{4,}(?:\.(?:md|txt))?$|\/))/i;
const URL_RE = /https?:\/\/(?:[^\s>"'`\]()]|\((?:[^\s>"'`\]()]|\([^\s>"'`\]()]*\))*\))+/gi;
const PERIOD = '\u3002';

// === 路径豁免与文本净化 ===
function normPath(p) {
  const s = String(p || '').replace(/\\/g, '/').trim();
  if (!s) return '';
  const drv = /^([A-Za-z]:)(\/.*)?$/.exec(s);
  return drv ? drv[1] + posix.normalize(drv[2] || '/') : posix.normalize(s);
}

function isUnderRealScratch(p) {
  const norm = normPath(p).replace(/\/+$/, '').toLowerCase();
  if (!norm) return false;
  const scratchNorm = normPath(getDshScratch()).replace(/\/+$/, '').toLowerCase();
  return Boolean(scratchNorm) && (norm === scratchNorm || norm.startsWith(scratchNorm + '/'));
}

/** 剥离单/多反引号行内代码段 */
function stripInlineCode(line) {
  const s = String(line || '');
  let out = '';
  let i = 0;
  while (i < s.length) {
    if (s[i] !== '`') {
      out += s[i];
      i += 1;
      continue;
    }
    let ticks = 0;
    while (i + ticks < s.length && s[i + ticks] === '`') ticks += 1;
    const closeIdx = s.indexOf('`'.repeat(ticks), i + ticks);
    if (closeIdx === -1) {
      out += s.slice(i, i + ticks);
      i += ticks;
    } else {
      i = closeIdx + ticks;
    }
  }
  return out;
}

/** 路径豁免检查:放行非.md/.txt文件及归档/第三方/dsh-ops/test/spec/真实dsh-scratch目录 */
export function isExemptPath(filePath) {
  const p = normPath(filePath);
  if (!p) return true;
  if (!TARGET_EXT_RE.test(p)) return true;
  if (isUnderRealScratch(p)) return true;
  return EXEMPT_PATH_RE.test(p) || EXEMPT_CHAT_ARCHIVE_RE.test(p);
}

/** 剥离围栏代码块、Markdown引用行、URL与多反引号行内代码;未闭合围栏 fail-closed 不吞后续正文 */
export function stripExemptLines(text) {
  const rawLines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let fence = '';
  let fenceLen = 0;
  let fenceStart = -1;
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    const fm = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fm) {
      if (!fence) {
        if (fm[2].includes(fm[1])) {
          out.push(stripInlineCode(line.replace(/(`{3,}|~{3,})[^`~]*?\1/g, '')).replace(URL_RE, ''));
          continue;
        }
        fence = fm[1][0];
        fenceLen = fm[1].length;
        fenceStart = i;
      } else if (fm[1][0] === fence && fm[1].length >= fenceLen) {
        fence = '';
        fenceLen = 0;
        fenceStart = -1;
      }
      out.push('');
      continue;
    }
    if (fence || /^\s*>/.test(line)) {
      out.push('');
      continue;
    }
    out.push(stripInlineCode(line).replace(URL_RE, ''));
  }
  // 未闭合围栏 fail-closed: 从 fenceStart+1 起按普通正文重扫,避免未闭合围栏吞掉全文
  if (fence && fenceStart >= 0) {
    for (let i = fenceStart + 1; i < rawLines.length; i += 1) {
      const line = rawLines[i];
      out[i] = /^\s*>/.test(line) ? '' : stripInlineCode(line).replace(URL_RE, '');
    }
  }
  return out;
}

function countPeriods(lines) {
  let n = 0;
  for (const l of lines) {
    for (let i = 0; i < l.length; i += 1) {
      if (l[i] === PERIOD) n += 1;
    }
  }
  return n;
}

function firstPeriodInLines(cleanedLines, rawLines, oldCleanedLines = null) {
  const hitLines = [];
  let first = null;
  if (oldCleanedLines) {
    const oldFreq = new Map();
    for (const l of oldCleanedLines) {
      if (l.includes(PERIOD)) oldFreq.set(l, (oldFreq.get(l) || 0) + 1);
    }
    for (let i = 0; i < cleanedLines.length; i += 1) {
      const cl = cleanedLines[i];
      if (!cl.includes(PERIOD)) continue;
      const left = oldFreq.get(cl) || 0;
      if (left > 0) {
        oldFreq.set(cl, left - 1);
        continue;
      }
      if (!first) first = { line: i + 1, snippet: String(rawLines[i] || cl).trim().slice(0, 80) };
      if (hitLines.length < 8) hitLines.push(i + 1);
    }
    return first ? { ...first, lines: hitLines } : null;
  }
  for (let i = 0; i < cleanedLines.length; i += 1) {
    if (cleanedLines[i].includes(PERIOD)) {
      if (!first) first = { line: i + 1, snippet: String(rawLines[i] || cleanedLines[i]).trim().slice(0, 80) };
      if (hitLines.length < 8) hitLines.push(i + 1);
    }
  }
  return first ? { ...first, lines: hitLines } : null;
}

// === 批量与补丁检查 ===
function readEditPair(obj, fallbackNew = false) {
  return {
    oldText: String(obj?.old_string ?? obj?.oldString ?? obj?.old_text ?? obj?.search ?? ''),
    newText: String(obj?.new_string ?? obj?.newString ?? obj?.new_text ?? obj?.replace ?? (fallbackNew ? (obj?.content ?? obj?.text ?? '') : '')),
  };
}

function editPairs(args) {
  const list = Array.isArray(args.edits) && args.edits.length ? args.edits
    : (Array.isArray(args.replacements) && args.replacements.length ? args.replacements : [args]);
  return list.map((e) => readEditPair(e));
}

function checkBatchOps(args) {
  const ops = Array.isArray(args.operations) ? args.operations
    : (Array.isArray(args.ops) ? args.ops : (Array.isArray(args.edits) ? args.edits : []));
  for (const op of ops) {
    if (!op || typeof op !== 'object') continue;
    const fp = op.path ?? op.file_path ?? op.filePath ?? op.file ?? args.path ?? args.file_path ?? '';
    if (isExemptPath(fp)) continue;
    const { oldText, newText } = readEditPair(op, true);
    if (!newText) continue;
    const newClean = stripExemptLines(newText);
    const oldClean = oldText ? stripExemptLines(oldText) : null;
    const delta = oldClean ? countPeriods(newClean) - countPeriods(oldClean) : countPeriods(newClean);
    if (delta > 0) {
      const hit = firstPeriodInLines(newClean, newText.replace(/\r\n/g, '\n').split('\n'), oldClean);
      return { filePath: normPath(fp), added: delta, line: hit?.line || 1, lines: hit?.lines, snippet: hit?.snippet || '' };
    }
  }
  return null;
}

function checkApplyPatch(args) {
  const raw = String(args.patch ?? args.input ?? args.diff ?? args.content ?? '');
  if (!raw) return null;
  let curFile = '';
  let curExempt = true;
  let inAdd = false;
  const addedByFile = new Map();
  const removedByFile = new Map();
  for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
    if (/^\*\*\* (?:Delete File:|End Patch\b)/.test(line)) { curFile = ''; curExempt = true; inAdd = false; continue; }
    const mMove = line.match(/^\*\*\* Move to:\s*(.+)$/);
    if (mMove) {
      const dstFile = mMove[1].trim();
      curExempt = isExemptPath(curFile) && isExemptPath(dstFile);
      curFile = dstFile;
      inAdd = false;
      continue;
    }
    const mFile = line.match(/^(?:\*\*\* (?:Update|Add) File:\s*|\+\+\+ (?:b\/)?)(.+)$/);
    if (mFile) {
      curFile = mFile[1].trim();
      curExempt = isExemptPath(curFile);
      inAdd = line.startsWith('*** Add File:');
      continue;
    }
    if (!curFile || curExempt) continue;
    if (inAdd && !line.startsWith('***')) {
      if (!addedByFile.has(curFile)) addedByFile.set(curFile, []);
      addedByFile.get(curFile).push(line.startsWith('+') && !line.startsWith('+++') ? line.slice(1) : line);
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      if (!addedByFile.has(curFile)) addedByFile.set(curFile, []);
      addedByFile.get(curFile).push(line.slice(1));
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      if (!removedByFile.has(curFile)) removedByFile.set(curFile, []);
      removedByFile.get(curFile).push(line.slice(1));
    }
  }
  for (const [fp, lines] of addedByFile.entries()) {
    const cleaned = stripExemptLines(lines.join('\n'));
    const remLines = removedByFile.get(fp);
    const oldClean = remLines ? stripExemptLines(remLines.join('\n')) : null;
    const net = oldClean ? countPeriods(cleaned) - countPeriods(oldClean) : countPeriods(cleaned);
    if (net > 0) {
      const hit = firstPeriodInLines(cleaned, lines, oldClean);
      return { filePath: normPath(fp), added: net, line: hit?.line || 1, lines: hit?.lines, snippet: hit?.snippet || '' };
    }
  }
  return null;
}

// === 核心判定逻辑 ===
function findHit(exec) {
  const tn = exec._tool;
  const isWrite = WRITE_TOOLS.has(tn);
  const isEdit = EDIT_TOOLS.has(tn);
  const isBatch = BATCH_TOOLS.has(tn);
  const isPatch = PATCH_TOOLS.has(tn);
  if (!isWrite && !isEdit && !isBatch && !isPatch) return null;

  const args = exec.arguments;
  if (isBatch) {
    const bh = checkBatchOps(args);
    return bh ? { file: bh.filePath, line: bh.line, lines: bh.lines, snippet: bh.snippet, netAdded: bh.added } : null;
  }
  if (isPatch) {
    const ph = checkApplyPatch(args);
    return ph ? { file: ph.filePath, line: ph.line, lines: ph.lines, snippet: ph.snippet, netAdded: ph.added } : null;
  }

  const file = normPath(args.file_path ?? args.filePath ?? args.path ?? args.target_file ?? '');
  if (isExemptPath(file)) return null;

  if (isEdit) {
    for (const pair of editPairs(args)) {
      const oldClean = stripExemptLines(pair.oldText);
      const newClean = stripExemptLines(pair.newText);
      const net = countPeriods(newClean) - countPeriods(oldClean);
      if (net > 0) {
        const rawNew = pair.newText.replace(/\r\n/g, '\n').split('\n');
        const hit = firstPeriodInLines(newClean, rawNew, oldClean);
        if (hit) return { file, line: hit.line, lines: hit.lines, snippet: hit.snippet, netAdded: net };
      }
    }
    return null;
  }

  const content = String(args.content ?? args.text ?? args.new_string ?? '');
  if (!content) return null;
  const clean = stripExemptLines(content);
  const cnt = countPeriods(clean);
  if (cnt <= 0) return null;
  const raw = content.replace(/\r\n/g, '\n').split('\n');
  const hit = firstPeriodInLines(clean, raw, null);
  return hit ? { file, line: hit.line, lines: hit.lines, snippet: hit.snippet, netAdded: cnt } : null;
}

export function decide(exec) {
  if (process.env.PERIOD_OK === '1') return null;
  const hit = findHit(exec);
  if (!hit) return null;
  if (gateGuard.hasRecentAsk(resolveSessionId(exec), 'period')) return null;
  return hit;
}

// === 票据复用与挂载 ===
/** 同rootCallId复用当次审批票:一次run_code内多处edit只核销一次,后续命中同一rootCallId直接放行(防11连撞STOP-RETRY) */
const approvedRoots = new Map();
const ROOT_REUSE_TTL_MS = 10 * 60 * 1000;

export function unmarkRoot(sid, rootKey) {
  if (sid && rootKey) approvedRoots.delete(sid + '|' + rootKey);
}

export function reset() {
  approvedRoots.clear();
}

export function check(exec) {
  if (process.env.PERIOD_OK === '1') return null;
  const hit = findHit(exec);
  if (!hit) return null;
  const sid = resolveSessionId(exec);
  const rootKey = String(exec?._rootCallId || exec?.rootCallId || '').trim();
  const now = Date.now();
  if (rootKey) {
    const seenAt = approvedRoots.get(sid + '|' + rootKey);
    if (typeof seenAt === 'number' && (now - seenAt) <= ROOT_REUSE_TTL_MS) return null;
  }
  if (gateGuard.consumeTicketForExec(exec, sid, 'period', '', now, rootKey)) {
    if (rootKey) {
      approvedRoots.set(sid + '|' + rootKey, now);
      trimMap(approvedRoots, 256);
    }
    return null;
  }
  return {
    source: NAME,
    detail: 'BLOCK period ' + hit.file + ':' + hit.line + ' net=' + hit.netAdded,
    message: '[句号闸]拦下写入' + hit.file + '第' + (hit.lines?.length > 1 ? hit.lines.join('、') : hit.line) + '行含全角句号「' + PERIOD + '」:「' + hit.snippet + '」;正文请改用.或换行,确需保留请先调ask_user_question(GUI点选)或maid_ask(纯文本落盘贴正文)获批(自填PERIOD_OK=1无效)',
  };
}

export function mount(chain, config = {}) {
  chain.push({
    name: NAME,
    defaultMode,
    enabled: config.enabled !== false && process.env.PERIOD_GUARD_OFF !== '1',
    check,
  });
  return chain;
}
