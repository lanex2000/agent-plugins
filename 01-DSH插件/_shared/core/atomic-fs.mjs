/**
 * 做什么:跨插件统一原子写盘原语（临时文件 + Windows 句柄短重试 rename + 失败清理 .tmp）
 * 入口:atomicWriteText、atomicWriteJson
 * 判据:node --check；写盘失败不遗留 .tmp 孤儿文件，不破坏原目标文件
 * 变更:2026-12-12[Neon小姐] 自 maid-agent-team-dsh/lib/modules/division.js 上浮至 _shared/core/ 供全仓状态/索引落盘共用
 * ⚠ 踩过:Windows 下并发读或杀软扫盘可能瞬时触发 EBUSY/EPERM/EACCES，需短重试并在 finally 清理临时件
 */
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** 原子文本写盘:3次 EBUSY/EPERM/EACCES 短重试 + finally 清理残留 .tmp */
export function atomicWriteText(target, text) {
  const tmp = target + '.tmp.' + process.pid + '.' + Math.random().toString(36).slice(2, 8);
  let renamed = false;
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(tmp, text, 'utf8');
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        renameSync(tmp, target);
        renamed = true;
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        const code = e && e.code;
        if ((code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') && attempt < 2) {
          const until = Date.now() + 25 * (attempt + 1);
          while (Date.now() < until) { /* 短自旋等待Windows句柄释放 */ }
          continue;
        }
        throw e;
      }
    }
    if (lastErr) throw lastErr;
  } finally {
    if (!renamed) {
      try { unlinkSync(tmp); } catch { /* 可吞:清理临时件失败不掩盖主错 */ }
    }
  }
}

/** 原子 JSON 落盘 */
export function atomicWriteJson(target, payload, indent = 2) {
  atomicWriteText(target, JSON.stringify(payload, null, indent) + '\n');
  return payload;
}
