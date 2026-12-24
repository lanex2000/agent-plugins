/**
 * 做什么:components/irreversible-guard.js —— 不可逆操作闸:删库、清表、删.db/.sqlite3/.mdb、格式化、分区与dd写块设备硬拦,须经提问工具一次性审批放行
 * 入口:NAME、defaultMode、TASK_CARD_TEXT_TOOLS、decide、check、mount
 * 判据:node --check;node test/guards.cases.mjs 与 test/irreversible-repeat.cases.mjs 全PASS(未获批硬拦,一次性提问票放行)
 * 变更:2026-12-20(Gemini 4 Neon): 收敛现役实现——限SHELL_TOOLS并跳过TASK_CARD_TEXT_TOOLS纯文本;读script_path失败按不安全拦;按stripComments->stripDocHeredoc->foldLineContinuations->stripSafeQuoted净化;跳过纯只读检索/打印命令(拒放$()/<()/>());接入提问工具一次性审批票并导出defaultMode='block'
 * ⚠ 踩过:不校工具名会把聊天或任务卡中讨论SQL的文本误拦;读script_path不可达时不能静默放行
 */
import { openSync, readSync, closeSync } from 'node:fs';
import { resolveRootCallId } from '../../../_shared/core/obs-writer.mjs';
import { resolveSessionId } from '../../../_shared/core/session-id.mjs';
import * as gateGuard from './gate-guard.js';
import { SHELL_TOOLS, stripComments, stripDocHeredoc, stripSafeQuoted, resolveAnyPath } from './shared.js';

// === 常量与规则表 ===
export const NAME = 'irreversible-guard';
export const defaultMode = 'block';

/** 任务卡纯文本工具:跳过标题/描述等纯文本字段扫描,避免 VACUUM / .db 等说明文字误拦 */
export const TASK_CARD_TEXT_TOOLS = new Set([
  'timeline_tasks',
  'team_task_create',
  'team_task_update',
  'team_task_edit',
  'maid_task_create',
  'maid_task_update',
]);

/** 不可逆模式:命中即拦(仅守真事故:SQL删库、删库文件、清盘格式化) */
const HARD = [
  [/\bDELETE\s+FROM\b/i, 'DELETE FROM 删行不可恢复'],
  [/(?:\bsqlite\w*\b|\.(?:db|sqlite3?|mdb)\b|sql)\s*[^\n;&|]*\bVACUUM\b|\bVACUUM\b\s*(?:;|INTO\b|main\b|temp\b)/i, 'VACUUM 会把已删行彻底抹掉'],
  [/\bDROP\s+(TABLE|DATABASE|INDEX|VIEW)\b/i, 'DROP 直接毁结构'],
  [/\bTRUNCATE\s+(TABLE\s+)?\w+/i, 'TRUNCATE 清表不可恢复'],
  [/(^|[;&|\n])\s*format(?:\.com|\.exe)?\s+[a-z]:/i, 'format 会清盘'],
  [/\bFormat-Volume\b/i, 'Format-Volume 会格式化卷'],
  [/\bClear-Disk\b/i, 'Clear-Disk 会清空整块磁盘'],
  [/\bdiskpart\b/i, 'diskpart 会动分区'],
  [/\bmkfs(\.\w+)?\b/i, 'mkfs 会重建文件系统'],
  [/(?:^|[;&|\n(`]\s*)(?:[A-Za-z_]\w*=\S*\s+|(?:sudo|env|doas|nohup|command)\s+)*(?:[^\s;&|(`"']*[\\/])?dd(?:\.exe)?\s+(?:[^\n;&|]*\s)?(?:if|of)=/i, 'dd 直接写块设备'],
  [/\b(?:rm|del|erase|unlink|ri|Remove-Item|Clear-Content|clc|rmSync|unlinkSync|os\.remove|os\.unlink)\b[^\n;&|]*\.(?:db|sqlite3?|mdb)(?=[\s"'`;&|),]|$)/i, '删库文件不可恢复'],
  [/\[(?:System\.)?IO\.File\]::Delete\s*\([^)]*\.(?:db|sqlite3?|mdb)(?=[\s"'`;&|),]|$)/i, '删库文件不可恢复'],
  [/\b(?:fs\.(?:promises\.)?(?:rm|unlink)(?:Sync)?|fsp\.(?:rm|unlink)|rmSync|unlinkSync|os\.remove|os\.unlink)\s*\([^)]*\.(?:db|sqlite3?|mdb)\b/i, '删库文件不可恢复'],
  [/\bPath\s*\([^)\n]*\.(?:db|sqlite3?|mdb)['"`]?\s*\)\s*\.unlink\s*\(/i, '删库文件不可恢复'],
  [/\.(?:db|sqlite3?|mdb)\b[^\n;&]*\|\s*(?:[^\n;&]*\s)?(?:rm|del|erase|unlink|ri|Remove-Item|xargs\s+(?:[^\n;&|]*\s)?(?:rm|unlink))\b/i, '管道删库文件不可恢复'],
  [/\bfind(?:\.exe)?\b[^\n;&|]*\.(?:db|sqlite3?|mdb)\b[^\n;&|]*\s-delete\b/i, 'find删库文件不可恢复'],
];

// === 核心判定逻辑 ===
function foldLineContinuations(s) {
  return String(s || '').replace(/(?:\\|`|\^)[ \t]*\r?\n/g, ' ');
}

function findHit(exec) {
  const tn = exec._tool;
  if (TASK_CARD_TEXT_TOOLS.has(tn)) return null;
  if (!SHELL_TOOLS.has(tn)) return null;
  const args = exec.arguments;
  const text = exec._cmd;
  const sp = String(args.script_path ?? '').trim();
  let body = text;
  if (sp) {
    const baseDir = String(args.cwd ?? args.workdir ?? '').trim();
    const resolved = resolveAnyPath(sp, baseDir);
    let fd = null;
    try {
      fd = openSync(resolved, 'r');
      const buf = Buffer.allocUnsafe(262144);
      const n = readSync(fd, buf, 0, buf.length, 0);
      body = text + '\n' + buf.subarray(0, n).toString('utf8');
    } catch {
      return { reason: '写操作给了script_path却读不出脚本内容,按不安全处理', sample: resolved };
    } finally {
      if (fd !== null) { try { closeSync(fd); } catch { /* 可吞:关句柄失败无补救 */ } }
    }
  }
  if (!body) return null;
  const cleaned = foldLineContinuations(stripDocHeredoc(stripComments(body)));
  const scan = stripSafeQuoted(cleaned);
  // 跳过纯只读检索/打印命令(允许安全只读下游管道,防误杀含 SQL 关键词的日志查询),拒放 $()/<()/>()/; / &
  const READONLY_HEAD_RE = /^\s*(?:rg|grep|git(?:\.exe)?\s+(?:log|grep|show|diff)|Write-Output)\b/i;
  const DANGEROUS_READONLY_OPT_RE = /(?:--pre(?:-glob)?(?:\s|=|$)|--ext-diff\b|-c\s*["']?core\.(?:pager|fsmonitor|hooksPath|sshCommand|editor)\b)/i;
  const SAFE_PIPE_SEG_RE = /^\s*(?:head|tail|wc|sort|uniq|Select-Object|Measure-Object|Select-String|sls)(?:\s|$)/i;
  if (READONLY_HEAD_RE.test(scan) && !/[;&`]|\$\(|[<>]\(/.test(scan) && !DANGEROUS_READONLY_OPT_RE.test(cleaned)) {
    const segs = scan.split('|');
    if (segs.length === 1 || segs.slice(1).every((seg) => SAFE_PIPE_SEG_RE.test(seg))) return null;
  }
  for (const [re, why] of HARD) {
    if (re.test(scan)) return { reason: why, sample: scan.replace(/\s+/g, ' ').slice(0, 90) };
  }
  return null;
}

// === 对外检查与挂载 ===
/** 纯判定(无副作用):返null或{reason,sample} */
export function decide(exec) {
  const hit = findHit(exec);
  if (!hit) return null;
  if (gateGuard.hasRecentAsk(resolveSessionId(exec), 'irreversible')) return null;
  return hit;
}

export function check(exec) {
  const hit = findHit(exec);
  if (!hit) return null;
  const sid = resolveSessionId(exec);
  const rid = resolveRootCallId(exec);
  if (gateGuard.consumeTicketForExec(exec, sid, 'irreversible', rid)) return null;
  return {
    source: NAME,
    detail: 'BLOCK irreversible :: ' + hit.sample,
    message: '[不可逆闸]拦下:' + hit.reason + ';请先调ask_user_question(GUI点选)或maid_ask(纯文本落盘贴正文)说明回退办法并请大人审批,获批后一次性放行(自填IRREVERSIBLE_OK无效)',
  };
}

export function mount(chain, config = {}) {
  chain.push({
    name: NAME,
    defaultMode,
    enabled: config.enabled !== false && process.env.IRREVERSIBLE_GUARD_OFF !== '1',
    check,
  });
  return chain;
}
