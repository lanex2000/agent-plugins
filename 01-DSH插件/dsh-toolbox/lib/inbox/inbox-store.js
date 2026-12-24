/**
 * 做什么:dsh-inbox的落盘面(数据根与两份jsonl:sends/replies,读写与去重键、按会话独立回复环)
 * 入口:DATA_DIR/SEND_LOG/REPLY_LOG/MAX_SESSIONS/sendKey/appendJsonl/readJsonl/makeReplyBuffer
 * 判据:node --check;index.js导出仍name/inject/apply三名;按会话分缓存不互相挤占且会话数有界防泄漏
 * 变更:2026-12-17(Gemini 4 Neon): DATA_DIR 指向仓根 _logs/dsh-inbox;makeReplyBuffer 按会话独立缓存且受 MAX_SESSIONS(128) 上限淘汰;裁剪按字节预算从尾部留完整行并走 atomicWriteText 原子落盘,单行超预算先 JSON.parse 截断防坏行;appendJsonl 整体 try/catch 防异常崩主流程
 * ⚠ 踩过:盘是唯一跨重启事实;原版全局共享50条回复环会导致高频会话挤掉低频会话回执;bySession 必须设上限防长期运行泄漏
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { atomicWriteText } from '../../../_shared/core/atomic-fs.mjs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// === 路径常量与键生成 ===
const HERE = dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = process.env.DSH_INBOX_DIR || join(HERE, '..', '..', '..', '_logs', 'dsh-inbox');
export const SEND_LOG = join(DATA_DIR, 'sends.jsonl');
export const REPLY_LOG = join(DATA_DIR, 'replies.jsonl');
export const MAX_SESSIONS = 128;

/** 去重键:同会话+同模式+同正文=>同一件事(换UUID也认得出来) */
export function sendKey(sessionId, mode, text) {
  return createHash('sha256').update(String(sessionId) + '\u0000' + String(mode) + '\u0000' + String(text), 'utf8').digest('hex').slice(0, 24);
}

const MAX_BYTES = 2 * 1024 * 1024;
const KEEP_BYTES = 1536 * 1024;   // 裁到 1.5MB 以内，留半兆余量给下次增长

// === 字节预算与尾部裁剪 ===
/**
 * 从尾部按字节预算留完整行(避免日志行过长时按行数裁不到位)
 */
function tailWithinBudget(text, budget) {
  const lines = text.split(/\r?\n/).filter(Boolean);
  if (lines.length === 0) return [];
  const kept = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cost = Buffer.byteLength(lines[i], 'utf8') + 1;
    if (used + cost > budget) {
      if (kept.length === 0) {
        // 单行超预算先 JSON.parse 截断 text 再序列化,防原始 slice 产出坏行
        const maxChars = Math.max(256, Math.floor(budget / 4));
        try {
          const parsed = JSON.parse(lines[i]);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            if (typeof parsed.text === 'string' && parsed.text.length > maxChars) {
              parsed.text = parsed.text.slice(0, maxChars) + '…';
              parsed.truncated = true;
            }
            let serialized = JSON.stringify(parsed);
            // 非 text 字段仍超 budget 时降级截断为摘要壳
            if (Buffer.byteLength(serialized, 'utf8') + 1 > budget) {
              const summary = { truncated: true };
              if (parsed.ts !== undefined) summary.ts = parsed.ts;
              if (parsed.at !== undefined) summary.at = parsed.at;
              if (parsed.requestId !== undefined) summary.requestId = parsed.requestId;
              if (parsed.sessionId !== undefined) summary.sessionId = parsed.sessionId;
              if (parsed.key !== undefined) summary.key = parsed.key;
              const previewMax = Math.max(32, Math.min(maxChars, Math.floor(budget / 8)));
              summary.text = (typeof parsed.text === 'string' ? parsed.text : lines[i]).slice(0, previewMax) + '…';
              serialized = JSON.stringify(summary);
              if (Buffer.byteLength(serialized, 'utf8') + 1 > budget) {
                serialized = JSON.stringify({ truncated: true });
              }
            }
            kept.push(serialized);
          } else {
            kept.push(JSON.stringify({ truncated: true, text: lines[i].slice(0, maxChars) + '…' }));
          }
        } catch {
          kept.push(JSON.stringify({ truncated: true, raw: lines[i].slice(0, maxChars) + '…' }));
        }
      }
      break;
    }
    kept.push(lines[i]);
    used += cost;
  }
  kept.reverse();
  return kept;
}

const _TRIMMING_FILES = new Set();

// === JSONL持久化读写 ===
export function appendJsonl(file, row) {
  try {
    if (!existsSync(dirname(file))) mkdirSync(dirname(file), { recursive: true });
    if (!_TRIMMING_FILES.has(file)) {
      _TRIMMING_FILES.add(file);
      try {
        if (existsSync(file) && statSync(file).size > MAX_BYTES) {
          const keep = tailWithinBudget(readFileSync(file, 'utf8'), KEEP_BYTES);
          atomicWriteText(file, keep.join('\n') + '\n');
        }
      } catch {
        // 可吞:裁剪失败不该挡住写入
      } finally {
        _TRIMMING_FILES.delete(file);
      }
    }
    appendFileSync(file, JSON.stringify(row) + '\n', 'utf8');
    return true;
  } catch {
    // 可吞:写盘异常不阻断入站投递与回执缓存
    return false;
  }
}

/** 读JSONL:坏行计数上报,不静默吞(返回{rows,bad}) */
export function readJsonl(file) {
  if (!existsSync(file)) return { rows: [], bad: 0 };
  let raw = '';
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    console.warn('[dsh-inbox] 读取失败 ' + file + ': ' + String(e?.message ?? e));
    return { rows: [], bad: 0, error: String(e?.message ?? e) };
  }
  const rows = [];
  let bad = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { bad += 1; if (bad === 1) console.warn('[dsh-inbox] ' + file + ' 含坏行,首条:' + line.slice(0, 80)); }
  }
  return { rows, bad };
}

// === 会话回执环形缓冲 ===
/** 按会话独立缓存最近若干条助手回复(供inbox_read取),超出 maxSessions 时淘汰最旧会话 */
export function makeReplyBuffer(limit = 50, maxSessions = MAX_SESSIONS) {
  const sessionCap = Math.max(1, Math.trunc(Number(maxSessions) || MAX_SESSIONS));
  const bySession = new Map();
  const all = [];
  return {
    push(row) {
      if (!row) return;
      const sid = String(row.sessionId || '?');
      let list = bySession.get(sid);
      if (list) {
        bySession.delete(sid);
        bySession.set(sid, list);
      } else {
        list = [];
        bySession.set(sid, list);
        while (bySession.size > sessionCap) {
          const oldest = bySession.keys().next().value;
          if (oldest === undefined) break;
          bySession.delete(oldest);
        }
      }
      list.push(row);
      if (list.length > limit) list.splice(0, list.length - limit);
      all.push(row);
      if (all.length > limit * 4) all.splice(0, all.length - limit * 4);
    },
    last(sessionId, n = 1) {
      const parsedN = Math.trunc(Number(n));
      const count = Number.isFinite(parsedN) && parsedN > 0 ? parsedN : 1;
      if (sessionId) {
        const list = bySession.get(String(sessionId)) || [];
        return list.slice(-count);
      }
      return all.slice(-count);
    },
    sessionCount() {
      return bySession.size;
    },
  };
}
