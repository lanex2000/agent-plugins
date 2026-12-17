/**
 * 做什么:components/irreversible-guard.js —— 不可逆操作闸:删库、清表、删.db/.sqlite、格式化、分区等不可逆操作硬拦,须经提问工具一次性审批放行
 * 入口:NAME、defaultMode、decide、check、mount
 * 判据:node --check;node test/guards.cases.mjs与irreversible-repeat.cases.mjs全PASS;红=该拦未拦、裸填暗号放行或该放未放
 * 变更:2026-11-25建(大人令:清私聊会话走DELETE+VACUUM不可恢复)
 * 2026-12-12: 调整先stripComments再stripDocHeredoc并折叠续行符;移除自填IRREVERSIBLE_OK绕过改为一次性提问票;补管道删库与fs.rm/fs.unlink;导出defaultMode='block'
 * ⚠ 踩过:不校工具名会把maid_peer_send讨论SQL的普通消息当命令拦下
 */
import { openSync, readSync, closeSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { resolveRootCallId } from '../../../_shared/core/obs-writer.mjs';
import { resolveSessionId } from '../../../_shared/core/session-id.mjs';
import * as gateGuard from './gate-guard.js';
import { SHELL_TOOLS, stripComments, stripDocHeredoc, stripSafeQuoted } from './shared.js';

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
  [/\bVACUUM\b/i, 'VACUUM 会把已删行彻底抹掉'],
  [/\bDROP\s+(TABLE|DATABASE|INDEX|VIEW)\b/i, 'DROP 直接毁结构'],
  [/\bTRUNCATE\s+(TABLE\s+)?\w+/i, 'TRUNCATE 清表不可恢复'],
  [/(^|[;&|\n])\s*format\s+[a-z]:/i, 'format 会清盘'],
  [/\bFormat-Volume\b/i, 'Format-Volume 会格式化卷'],
  [/\bClear-Disk\b/i, 'Clear-Disk 会清空整块磁盘'],
  [/\bdiskpart\b/i, 'diskpart 会动分区'],
  [/\bmkfs(\.\w+)?\b/i, 'mkfs 会重建文件系统'],
  [/\bdd\s+(?:[^\n;&|]*\s)?(?:if|of)=/i, 'dd 直接写块设备'],
  [/\b(?:rm|del|erase|unlink|ri|Remove-Item|rmSync|unlinkSync|os\.remove|os\.unlink)\b[^\n;&|]*\.(?:db|sqlite3?|mdb)\b/i, '删库文件不可恢复'],
  [/\b(?:fs\.(?:promises\.)?(?:rm|unlink)(?:Sync)?|fsp\.(?:rm|unlink)|rmSync|unlinkSync|os\.remove|os\.unlink)\s*\([^)]*\.(?:db|sqlite3?|mdb)\b/i, '删库文件不可恢复'],
  [/\bPath\s*\([^)\n]*\.(?:db|sqlite3?|mdb)['"`]?\s*\)\s*\.unlink\s*\(/i, '删库文件不可恢复'],
  [/\.(?:db|sqlite3?|mdb)\b[^\n;&]*\|\s*(?:[^\n;&]*\s)?(?:rm|del|erase|unlink|ri|Remove-Item|xargs\s+(?:[^\n;&|]*\s)?(?:rm|unlink))\b/i, '管道删库文件不可恢复'],
  [/\bfind(?:\.exe)?\b[^\n;&|]*\.(?:db|sqlite3?|mdb)\b[^\n;&|]*\s-delete\b/i, 'find删库文件不可恢复'],
];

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
    const resolved = isAbsolute(sp) ? sp : (baseDir ? resolve(baseDir, sp) : resolve(sp));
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
  for (const [re, why] of HARD) {
    if (re.test(scan)) return { reason: why, sample: scan.replace(/\s+/g, ' ').slice(0, 90) };
  }
  return null;
}

/** 纯判定(无副作用):返null或{reason,sample} */
export function decide(exec) {
  if (process.env.IRREVERSIBLE_OK === '1') return null;
  const hit = findHit(exec);
  if (!hit) return null;
  if (gateGuard.hasRecentAsk(resolveSessionId(exec), 'irreversible')) return null;
  return hit;
}

export function check(exec) {
  if (process.env.IRREVERSIBLE_OK === '1') return null;
  const hit = findHit(exec);
  if (!hit) return null;
  if (gateGuard.consumeAskApproved(resolveSessionId(exec), 'irreversible', Date.now(), resolveRootCallId(exec))) return null;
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
