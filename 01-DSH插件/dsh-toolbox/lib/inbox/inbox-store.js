/**
 * 做什么:dsh-inbox的落盘面(数据根与两份jsonl:sends/replies,读写与去重键、按会话独立回复环)
 * 入口:DATA_DIR/SEND_LOG/REPLY_LOG/sendKey/appendJsonl/readJsonl/makeReplyBuffer
 * 判据:node --check;index.js导出仍name/inject/apply三名;按会话分缓存不互相挤占
 * 变更:2026-10-30 补「入口」「变更」「⚠ 踩过」(行为未改)
 * 2026-11-28(Gemini 4 Neon): 修正DATA_DIR跳3层指向仓根_logs/dsh-inbox,并将makeReplyBuffer改为按会话独立缓存(判据:node check.mjs)
 * 2026-11-29(deepseek):裁剪改按字节预算从尾部留完整行，且临时件+rename原子替换
 * ⚠ 踩过:盘是唯一跨重启事实;原版全局共享50条回复环会导致高频会话挤掉低频会话回执
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = process.env.DSH_INBOX_DIR || join(HERE, '..', '..', '..', '_logs', 'dsh-inbox');
export const SEND_LOG = join(DATA_DIR, 'sends.jsonl');
export const REPLY_LOG = join(DATA_DIR, 'replies.jsonl');

/** 去重键:同会话+同模式+同正文=>同一件事(换UUID也认得出来) */
export function sendKey(sessionId, mode, text) {
  return createHash('sha256').update(String(sessionId) + '\u0000' + String(mode) + '\u0000' + String(text), 'utf8').digest('hex').slice(0, 24);
}

const MAX_BYTES = 2 * 1024 * 1024;
const KEEP_BYTES = 1536 * 1024;   // 裁到 1.5MB 以内，留半兆余量给下次增长

/**
 * 从尾部按字节预算留完整行(2026-11-29:原按固定 500 行裁，日志行一长就裁不到位)
 */
function tailWithinBudget(text, budget) {
  const lines = text.split(/\r?\n/).filter(Boolean);
  const kept = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cost = Buffer.byteLength(lines[i], 'utf8') + 1;
    if (used + cost > budget) break;
    kept.push(lines[i]);
    used += cost;
  }
  kept.reverse();
  return kept;
}

export function appendJsonl(file, row) {
  if (!existsSync(dirname(file))) mkdirSync(dirname(file), { recursive: true });
  try {
    if (existsSync(file) && statSync(file).size > MAX_BYTES) {
      const keep = tailWithinBudget(readFileSync(file, 'utf8'), KEEP_BYTES);
      // 2026-11-29:临时件带pid再原子替换——原来直接覆盖，写一半崩了整份丢
      const tmp = file + '.tmp.' + process.pid;
      writeFileSync(tmp, keep.join('\n') + '\n', 'utf8');
      renameSync(tmp, file);
    }
  } catch {
    // 可吞:裁剪失败不该挡住写入
  }
  appendFileSync(file, JSON.stringify(row) + '\n', 'utf8');
}

/** 读JSONL:坏行计数上报,不静默吞(返回{rows,bad}) */
export function readJsonl(file) {
  if (!existsSync(file)) return { rows: [], bad: 0 };
  const rows = [];
  let bad = 0;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { bad += 1; if (bad === 1) console.warn('[dsh-inbox] ' + file + ' 含坏行,首条:' + line.slice(0, 80)); }
  }
  return { rows, bad };
}

/** 按会话独立缓存最近若干条助手回复(供inbox_read取) */
export function makeReplyBuffer(limit = 50) {
  const bySession = new Map();
  const all = [];
  return {
    push(row) {
      if (!row) return;
      const sid = String(row.sessionId || '?');
      let list = bySession.get(sid);
      if (!list) { list = []; bySession.set(sid, list); }
      list.push(row);
      if (list.length > limit) list.splice(0, list.length - limit);
      all.push(row);
      if (all.length > limit * 4) all.splice(0, all.length - limit * 4);
    },
    last(sessionId, n = 1) {
      const count = Math.max(1, n);
      if (sessionId) {
        const list = bySession.get(String(sessionId)) || [];
        return list.slice(-count);
      }
      return all.slice(-count);
    },
  };
}
