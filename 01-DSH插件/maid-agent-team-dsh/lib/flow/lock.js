/**
 * 做什么:同进程按key串行的临界区锁,供flow store/ask/plan/review共用
 * 入口:withLock(key,fn)、isLocked(key)
 * 判据:node --check本件;并发用例见scripts/ask-selftest.mjs与scripts/review-selftest.mjs
 * 变更:2026-11-27新建:此前各模块都是读-改-写裸露,同进程重入与并发没有显式边界
 * ⚠ 踩过:本件只保证**同进程**临界区;Node单线程下同步函数本身不可被打断,这里额外挡住误重入。
 *   跨进程文件锁在本仓没有可靠实现(崩溃残留/抢占公平性都未验),不许把本件当成跨进程互斥。
 *   跨进程并发写仍按「主状态原子写、侧车可重建」兜底,能否合并写明确未验。
 */

const held = new Map();

/** 同步临界区:进入即占key,退出必释放;同key重入直接报错,不静默叠状态机。 */
export function withLock(key, fn) {
  const k = String(key);
  if (held.has(k)) throw new Error('同进程锁重入: ' + k);
  held.set(k, process.pid);
  try {
    const out = fn();
    // 本锁只收同步函数;返回Promise说明锁在await前就放了,按误用拒绝
    if (out && typeof out.then === 'function') throw new Error('withLock只收同步函数: ' + k);
    return out;
  } finally {
    held.delete(k);
  }
}

export function isLocked(key) { return held.has(String(key)); }
