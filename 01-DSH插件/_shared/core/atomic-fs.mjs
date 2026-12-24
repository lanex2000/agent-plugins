/**
 * 做什么:跨插件统一原子写盘原语(临时文件 + Windows 句柄短重试 rename + 失败清理 .tmp)
 * 入口:atomicWriteText、atomicWriteJson、sleepSync、renameWithRetry
 * 判据:node --check;写盘失败不遗留 .tmp 孤儿文件,不破坏原目标文件
 * 变更:2026-12-12(Gemini 4 Neon): 自 maid-agent-team-dsh/lib/modules/division.js 上浮至 _shared/core/ 供全仓状态/索引落盘共用;atomicWriteJson 校验序列化结果为 string 否则抛 TypeError;退避等待采用 Atomics.wait 替代忙等自旋
 * ⚠ 踩过:Windows 下并发读或杀软扫盘可能瞬时触发 EBUSY/EPERM/EACCES,需短重试并在 finally 清理临时件
 */
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const SLEEP_BUF = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

export function sleepSync(delayMs) {
  if (SLEEP_BUF) {
    Atomics.wait(SLEEP_BUF, 0, 0, delayMs);
    return;
  }
  const until = Date.now() + delayMs;
  while (Date.now() < until) { /* fallback spin */ }
}

/** 3次 EBUSY/EPERM/EACCES 短重试 rename */
export function renameWithRetry(from, to) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      const code = e?.code;
      if ((code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') && attempt < 2) {
        sleepSync(25 * (attempt + 1));
        continue;
      }
      throw e;
    }
  }
}

/** 原子文本写盘:3次 EBUSY/EPERM/EACCES 短重试 + finally 清理残留 .tmp */
export function atomicWriteText(target, text) {
  const suffix = Math.random().toString(36).slice(2, 8);
  const defaultTmp = target + '.tmp.' + process.pid + '.' + suffix;
  const tmp = (process.platform === 'win32' && (target.length >= 240 || defaultTmp.length >= 256))
    ? join(dirname(target), `.tmp.${process.pid}.${suffix.slice(0, 4)}`)
    : defaultTmp;
  let renamed = false;
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(tmp, text, 'utf8');
    renameWithRetry(tmp, target);
    renamed = true;
  } finally {
    if (!renamed) {
      try { unlinkSync(tmp); } catch { /* 可吞:清理临时件失败不掩盖主错 */ }
    }
  }
}

/** 原子 JSON 落盘 */
export function atomicWriteJson(target, payload, indent = 2) {
  const json = JSON.stringify(payload, null, indent);
  if (typeof json !== 'string') {
    throw new TypeError('atomicWriteJson: payload 不可序列化为 JSON 字符串');
  }
  atomicWriteText(target, json + '\n');
  return payload;
}
