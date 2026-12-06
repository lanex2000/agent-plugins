/**
 * 做什么:components/period-guard.js —— 句号硬闸:拦WRITE_TOOLS写入或编辑.md/.txt正文时净新增全角句号
 * 入口:NAME、defaultMode、WRITE_TOOLS、EDIT_TOOLS、isExemptPath、stripExemptLines、decide、check、mount
 * 判据:node --check;node test/period-guard.cases.mjs末行CASES PASS;红=正文漏拦、代码或豁免目录误杀、编辑老文件未新增被误拦
 * 变更:2026-12-03(Gemini 4 Neon): 新建DSH句号硬闸,支持edit净新增比对、围栏/行内代码/引用行/URL剥离与PERIOD_OK=1逃生(判据:period-guard.cases.mjs)
 * ⚠ 踩过:编辑老文档时上下文可能带历史句号,只判new_string相对old_string净新增才不会把正常修改卡死
 */
import { toolName } from './shared.js';

export const NAME = 'period-guard';
export const defaultMode = 'block';

export const WRITE_TOOLS = new Set(['write', 'write_file', 'ops_write_file', 'create_file', 'save_file']);
export const EDIT_TOOLS = new Set(['edit', 'edit_file', 'ops_edit_file', 'ops_replace']);
export const BATCH_TOOLS = new Set(['ops_batch']);
export const PATCH_TOOLS = new Set(['apply_patch']);

const TARGET_EXT_RE = /\.(?:md|txt)$/i;
const EXEMPT_PATH_RE = /(?:^|\/)(?:docs\/归档|第三方|dsh-ops|test|spec)(?:\/|$)/i;
const URL_RE = /https?:\/\/[^\s)>"'`\]]+/gi;
const INLINE_CODE_RE = /`[^`]*`/g;
const PERIOD = '\u3002';

function normPath(p) {
  return String(p || '').replace(/\\/g, '/').trim();
}

/** 路径豁免检查:放行非.md/.txt文件及归档/第三方/dsh-ops/test/spec目录 */
export function isExemptPath(filePath) {
  const p = normPath(filePath);
  if (!p) return true;
  if (!TARGET_EXT_RE.test(p)) return true;
  return EXEMPT_PATH_RE.test(p);
}

/** 剥离围栏代码块、Markdown引用行、URL与行内代码,同时保留原始行号对应关系 */
export function stripExemptLines(text) {
  const rawLines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let fence = '';
  let fenceLen = 0;
  for (const line of rawLines) {
    const fm = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fm) {
      if (!fence) {
        // 2026-12-03(Gemini 4 Neon):单行三反引号(如```code```)不是多行围栏开启,按行内代码剥离防后续正文漏检
        if (fm[2].includes(fm[1])) {
          out.push(line.replace(/(`{3,}|~{3,})[^`~]*?\1/g, '').replace(INLINE_CODE_RE, '').replace(URL_RE, ''));
          continue;
        }
        fence = fm[1][0];
        fenceLen = fm[1].length;
      } else if (fm[1][0] === fence && fm[1].length >= fenceLen) {
        // 2026-12-03:闭合符须同字符且不短于开启符,否则 ```` 围栏会被内部 ``` 提前关掉(period-guard.cases 回归)
        fence = '';
        fenceLen = 0;
      }
      out.push('');
      continue;
    }
    if (fence) {
      out.push('');
      continue;
    }
    if (/^\s*>/.test(line)) {
      out.push('');
      continue;
    }
    out.push(line.replace(INLINE_CODE_RE, '').replace(URL_RE, ''));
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

function editPairs(args) {
  if (Array.isArray(args.edits) && args.edits.length) {
    return args.edits.map((e) => ({
      oldText: String(e?.old_string ?? e?.oldString ?? e?.old_text ?? e?.search ?? ''),
      newText: String(e?.new_string ?? e?.newString ?? e?.new_text ?? e?.replace ?? ''),
    }));
  }
  if (Array.isArray(args.replacements) && args.replacements.length) {
    return args.replacements.map((e) => ({
      oldText: String(e?.old_string ?? e?.oldString ?? e?.old_text ?? e?.search ?? ''),
      newText: String(e?.new_string ?? e?.newString ?? e?.new_text ?? e?.replace ?? ''),
    }));
  }
  return [{
    oldText: String(args.old_string ?? args.oldString ?? args.old_text ?? args.search ?? ''),
    newText: String(args.new_string ?? args.newString ?? args.new_text ?? args.replace ?? ''),
  }];
}

/** 纯判定:返回null或{file,line,snippet,netAdded} */
function checkBatchOps(args) {
  const ops = Array.isArray(args.operations) ? args.operations
    : (Array.isArray(args.ops) ? args.ops : (Array.isArray(args.edits) ? args.edits : []));
  for (const op of ops) {
    if (!op || typeof op !== 'object') continue;
    const fp = op.path ?? op.file_path ?? op.filePath ?? op.file ?? args.path ?? args.file_path ?? '';
    if (isExemptPath(fp)) continue;
    const oldText = String(op.old_string ?? op.oldString ?? op.old_text ?? op.search ?? '');
    const newText = String(op.new_string ?? op.newString ?? op.new_text ?? op.replace ?? op.content ?? op.text ?? '');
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
  let inAdd = false;
  const addedByFile = new Map();
  const removedByFile = new Map();
  for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
    if (/^\*\*\* (?:Delete File:|End Patch\b)/.test(line)) { curFile = ''; inAdd = false; continue; }
    const mFile = line.match(/^(?:\*\*\* (?:Update|Add) File:\s*|\+\+\+ (?:b\/)?)(.+)$/);
    if (mFile) { curFile = mFile[1].trim(); inAdd = line.startsWith('*** Add File:'); continue; }
    if (!curFile || isExemptPath(curFile)) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      if (!addedByFile.has(curFile)) addedByFile.set(curFile, []);
      addedByFile.get(curFile).push(line.slice(1));
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      if (!removedByFile.has(curFile)) removedByFile.set(curFile, []);
      removedByFile.get(curFile).push(line.slice(1));
    } else if (inAdd && !line.startsWith('***')) {
      if (!addedByFile.has(curFile)) addedByFile.set(curFile, []);
      addedByFile.get(curFile).push(line);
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

export function decide(exec) {
  const tn = exec?._tool || toolName(exec);
  const isWrite = WRITE_TOOLS.has(tn);
  const isEdit = EDIT_TOOLS.has(tn);
  const isBatch = BATCH_TOOLS.has(tn);
  const isPatch = PATCH_TOOLS.has(tn);
  if (!isWrite && !isEdit && !isBatch && !isPatch) return null;

  const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
  if (process.env.PERIOD_OK === '1' || String(args.PERIOD_OK ?? args.period_ok ?? args.periodOk ?? '') === '1') {
    return null;
  }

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

export function check(exec) {
  const hit = decide(exec);
  if (!hit) return null;
  return {
    source: NAME,
    detail: 'BLOCK period ' + hit.file + ':' + hit.line + ' net=' + hit.netAdded,
    message: '[句号闸]拦下写入' + hit.file + '第' + (hit.lines?.length > 1 ? hit.lines.join('、') : hit.line) + '行含全角句号「' + PERIOD + '」:「' + hit.snippet + '」;正文请改用.或换行(临时逃生PERIOD_OK=1)',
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
