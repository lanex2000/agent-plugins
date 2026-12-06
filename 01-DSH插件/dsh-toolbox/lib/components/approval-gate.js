/**
 * 做什么:components/approval-gate.js —— 审批闸:递归强删与库/数据文件删除两类分类记账,warn只记不拦,block才拒
 * 入口:NAME、defaultMode、decide(纯判定)、check、mount;模式走_shared/gate-modes.json(缺省warn,见defaultMode);env=APPROVAL_GATE_OFF=1、APPROVAL_GATE_LOG_DIR
 * 判据:node --check;node test/approval-gate.cases.mjs末行CASES PASS;红=该分类未分、该放行被拦、warn下拦了活
 * 变更:2026-12-02建(大人令:先warn跑三天,再切block;与delete-guard并存,不改它的判定)
 * 2026-12-02(复核):模式改由链上liveModes统一判,本件只导出defaultMode=warn;撤APPROVAL_GATE_MODE
 * ⚠ 踩过:与delete-guard分工——它管"直删一律拦",本闸管"分类记账、将来可放行",warn阶段必须原样放行
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bjTimestamp, dayStamp } from '../obs/obs-writer.js';
import { COMMAND_TOOLS, cmdText, splitKeepingDelims, stripSafeQuoted, toolName } from './shared.js';
import { inTemp } from './delete-guard.js';

export const NAME = 'approval-gate';
/** 未在gate-modes.json里出现时的默认档:warn只记账 */
export const defaultMode = 'warn';

const SHELL_TOOLS = new Set([...COMMAND_TOOLS, 'ops_run_background']);

/** 删除动词(含PS别名ri与cmd的rd/rmdir/del/erase;左边界带路径前缀,右边界防rmdirx) */
const VERB = /^(?:(?:[A-Za-z]:)?[^\s;&|('"\`]*[\\/])?(rm|remove-item|ri|del|erase|rd|rmdir|unlink)(?:\.exe)?$/i;

/** 库/数据文件后缀,右边界防把.bak.jsonl5之类算进来 */
const DATA_FILE = /\.(?:db|sqlite3?|jsonl)(?![A-Za-z0-9])/i;

/** sqlite3会话里销毁表或库的语句 */
const SQL_DESTROY = /\bDROP\s+(?:TABLE|DATABASE)\b/i;

const HERE = dirname(fileURLToPath(import.meta.url));
/** 从lib/components上溯三层即插件根(正本E:/Dev/DSH-Plugins,副本E:/Dev/工作/DSH插件),与foreground/text-guard同惯例;四层会落到E:/Dev */
const PLUGINS_ROOT = join(HERE, '..', '..', '..');

function flagSet(tokens) {
  return tokens.filter((t) => /^[-/]/.test(t));
}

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

/** PowerShell Remove-Item:-Recurse与-Force同现(允许参数缩写) */
function psRecurseForce(flags) {
  const rec = flags.some((f) => /^-rec(?:urse)?$/i.test(f) || /^--recursive$/i.test(f));
  const force = flags.some((f) => /^-(?:f|force)$/i.test(f) || /^--force$/i.test(f));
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

/** 单段分类:返回{cls,matched}或null;只认命令位的动词,管道喂进来的目标未知不猜 */
function classifySeg(seg, baseDir) {
  const text = String(seg || '').trim();
  if (!text) return null;
  const parts = text.match(/"[^"]*"|'[^']*'|\`[^\`]*\`|\S+/g) || [];
  const clean = parts.map((t) => t.replace(/^["'\`$()]+/, '').replace(/["'\`)]+$/g, ''));
  const vi = clean.findIndex((x) => VERB.test(x));
  if (vi < 0) {
    // 没有删除动词:sqlite3会话里的销毁语句仍算db类
    if (/\bsqlite3(?:\.exe)?\b/i.test(text) && SQL_DESTROY.test(text)) {
      return { cls: 'db', matched: text.replace(/\s+/g, ' ').slice(0, 120) };
    }
    return null;
  }
  const verb = VERB.exec(clean[vi])[1].toLowerCase();
  const flags = flagSet(clean.slice(vi + 1));
  const targets = clean.slice(vi + 1).filter((x) => !/^[-/]/.test(x)).filter(Boolean);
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
  const tn = exec?._tool || toolName(exec);
  if (!SHELL_TOOLS.has(tn)) return null;
  const cmd = exec?._normalized ? exec._cmd : cmdText(exec?.arguments);
  if (!cmd) return null;
  const baseDir = String(exec?.arguments?.cwd ?? exec?.arguments?.workdir ?? '').trim();
  const scan = stripSafeQuoted(cmd);
  let rmHit = null;
  let dbHit = null;
  for (const tok of splitKeepingDelims(scan)) {
    if (tok.type !== 'seg') continue;
    const hit = classifySeg(tok.text, baseDir);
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
    /* 可吞:留痕失败不许反过来挡住拦截(系统边界:磁盘不可写时唯一能做的是继续) */
  }
}

export function check(exec, mode = defaultMode) {
  const hit = decide(exec);
  if (!hit) return null;
  // decision记链上实际档位:warn-warn-once都算只记,block才算拒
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
