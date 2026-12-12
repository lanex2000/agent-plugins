/**
 * 做什么:components/approval-gate.js —— 审批闸:递归强删与库/数据文件删除两类分类记账,warn只记不拦,block才拒
 * 入口:NAME、defaultMode、decide(纯判定)、check、mount;模式走_shared/gate-modes.json(缺省warn,见defaultMode);env=APPROVAL_GATE_OFF=1、APPROVAL_GATE_LOG_DIR
 * 判据:node --check;node test/approval-gate.cases.mjs末行CASES PASS;红=该分类未分、POSIX路径/-Path:漏拦、该放行被拦、warn下拦了活
 * 变更:2026-12-02建(大人令:先warn跑三天,再切block;与delete-guard并存,不改它的判定)
 * 2026-12-12: 复用delete-guard的targetsOf与trackCdBase,根治!/^[-/]/误滤POSIX路径与-Path:参数;补PS -r/-fo缩写
 * ⚠ 踩过:与delete-guard分工——它管"直删一律拦",本闸管"分类记账、将来可放行",warn阶段必须原样放行
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bjTimestamp, dayStamp } from '../../../_shared/core/obs-writer.mjs';
import { COMMAND_TOOLS, splitKeepingDelims, stripComments, stripSafeQuoted } from './shared.js';
import { inTemp, targetsOf, trackCdBase } from './delete-guard.js';

export const NAME = 'approval-gate';
/** 未在gate-modes.json里出现时的默认档:warn只记账 */
export const defaultMode = 'warn';

const SHELL_TOOLS = new Set([...COMMAND_TOOLS, 'ops_run_background']);

/** 删除动词(含PS别名ri与cmd的rd/rmdir/del/erase;左边界带路径前缀,右边界防rmdirx) */
const VERB = /^(?:(?:[A-Za-z]:)?[^\s;&|('"`]*[\\/])?(rm|remove-item|ri|del|erase|rd|rmdir|unlink)(?:\.exe)?$/i;

/** 库/数据文件后缀,右边界防把.bak.jsonl5之类算进来 */
const DATA_FILE = /\.(?:db|sqlite3?|jsonl)(?![A-Za-z0-9])/i;

/** sqlite3会话里销毁表或库的语句 */
const SQL_DESTROY = /\bDROP\s+(?:TABLE|DATABASE)\b/i;

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGINS_ROOT = join(HERE, '..', '..', '..');

/** Bash rm:-r与-f同现(合并写法-rf/-Rf,或分开两个开关,或长写法) */
function bashRecurseForce(flags) {
  let rec = false;
  let force = false;
  for (const f of flags) {
    if (/^--recursive$/i.test(f)) { rec = true; continue; }
    if (/^--force$/i.test(f)) { force = true; continue; }
    const short = /^-([A-Za-z]+)$/.exec(f);
    if (!short) continue;
    if (/[rR]/.test(short[1])) rec = true;
    if (/f/.test(short[1])) force = true;
  }
  return rec && force;
}

/** PowerShell Remove-Item:-Recurse与-Force同现(支持-r/-rec/-Recurse与-f/-fo/-Force缩写) */
function psRecurseForce(flags) {
  const rec = flags.some((f) => /^-r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?$/i.test(f) || /^--recursive$/i.test(f));
  const force = flags.some((f) => /^-f(?:o(?:r(?:c(?:e)?)?)?)?$/i.test(f) || /^--force$/i.test(f));
  return rec && force;
}

/** cmd rd /s /q */
function cmdRdStrong(flags) {
  return flags.some((f) => /^\/s$/i.test(f)) && flags.some((f) => /^\/q$/i.test(f));
}

/** cmd的del:同现/s与/f或/q */
function cmdDelStrong(flags) {
  const rec = flags.some((f) => /^\/s$/i.test(f));
  const hard = flags.some((f) => /^\/f$/i.test(f) || /^\/q$/i.test(f));
  return rec && hard;
}

/** 单段分类:返回{cls,matched}或null;复用targetsOf精确提取POSIX/-Path:/多路径目标 */
function classifySeg(seg, baseDir) {
  const text = String(seg || '').trim();
  if (!text) return null;
  const parts = text.match(/"[^"]*"|'[^']*'|`[^`]*`|\S+/g) || [];
  const clean = parts.map((t) => t.replace(/^["'`$()]+/, '').replace(/["'`)]+$/g, ''));
  const vi = clean.findIndex((x) => VERB.test(x));
  if (vi < 0) {
    if (/\bsqlite3(?:\.exe)?\b/i.test(text) && SQL_DESTROY.test(text)) {
      return { cls: 'db', matched: text.replace(/\s+/g, ' ').slice(0, 120) };
    }
    return null;
  }
  const verb = VERB.exec(clean[vi])[1].toLowerCase();
  const isCmd = verb === 'rd' || verb === 'rmdir' || verb === 'del' || verb === 'erase';
  const flags = clean.slice(vi + 1).filter((t) => (isCmd ? /^[-/]/.test(t) : /^-/.test(t) && !/^-(?:Path|LiteralPath):/i.test(t)));
  const targets = targetsOf(text);
  const live = targets.filter((t) => !inTemp(t, baseDir));
  if (!live.length) return null;
  if (live.some((t) => DATA_FILE.test(t))) {
    return { cls: 'db', matched: text.replace(/\s+/g, ' ').slice(0, 120) };
  }
  let strong = false;
  if (verb === 'rm') strong = bashRecurseForce(flags);
  else if (verb === 'remove-item' || verb === 'ri') strong = psRecurseForce(flags);
  else if (verb === 'rd' || verb === 'rmdir') strong = cmdRdStrong(flags);
  else if (verb === 'del' || verb === 'erase') strong = cmdDelStrong(flags);
  if (!strong) return null;
  return { cls: 'rm', matched: text.replace(/\s+/g, ' ').slice(0, 120) };
}

/** 纯判定:返null或{cls,tool,matched};db比rm更具体,同时命中时取db */
export function decide(exec) {
  const tn = exec._tool;
  if (!SHELL_TOOLS.has(tn)) return null;
  const cmd = exec._cmd;
  if (!cmd) return null;
  let curBase = String(exec.arguments.cwd ?? exec.arguments.workdir ?? exec.cwd ?? '').trim();
  const scan = stripSafeQuoted(cmd);
  const tokens = splitKeepingDelims(scan);
  let rmHit = null;
  let dbHit = null;
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].type !== 'seg') continue;
    const seg = stripComments(tokens[i].text, { slash: false }).trim();
    if (!seg) continue;
    const nextBase = trackCdBase(seg, tokens, i, curBase);
    if (nextBase !== null) { curBase = nextBase; continue; }
    const hit = classifySeg(seg, curBase);
    if (!hit) continue;
    if (hit.cls === 'db' && !dbHit) dbHit = hit;
    else if (hit.cls === 'rm' && !rmHit) rmHit = hit;
  }
  const hit = dbHit || rmHit;
  return hit ? { cls: hit.cls, tool: tn, matched: hit.matched } : null;
}

/** 日志根:env优先,否则<插件根>/_logs/maid-agent-team-dsh/approval-gate;导出给探针只算路径不落盘 */
export function logDir() {
  return process.env.APPROVAL_GATE_LOG_DIR || join(PLUGINS_ROOT, '_logs', 'maid-agent-team-dsh', 'approval-gate');
}

/** 一行一条jsonl:ts/tool/class/matched/decision */
function record(hit, decision) {
  try {
    const dir = logDir();
    mkdirSync(dir, { recursive: true });
    const row = { ts: bjTimestamp(), tool: hit.tool, class: hit.cls, matched: hit.matched, decision };
    appendFileSync(join(dir, 'approval-' + dayStamp() + '.jsonl'), JSON.stringify(row) + '\n', 'utf8');
  } catch {
    /* 可吞:留痕失败不许反过来挡住拦截 */
  }
}

export function check(exec, mode = defaultMode) {
  const hit = decide(exec);
  if (!hit) return null;
  record(hit, mode === 'block' ? 'block' : 'warn');
  const why = hit.cls === 'rm' ? '递归加强制删除' : '库或数据文件删除';
  return {
    source: NAME,
    detail: 'BLOCK approval ' + hit.cls + ' :: ' + hit.matched,
    message: '[审批闸]拦下' + why + ':' + hit.matched + ';这类操作要先报候准,或临时APPROVAL_GATE_OFF=1放行',
  };
}

export function mount(chain, config = {}) {
  chain.push({
    name: NAME,
    defaultMode,
    enabled: config.enabled !== false && process.env.APPROVAL_GATE_OFF !== '1',
    check,
  });
  return chain;
}
