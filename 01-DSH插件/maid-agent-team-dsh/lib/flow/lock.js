/**
 * 做什么:同进程＋跨进程按key串行的临界区锁,供flow store/ask/plan/review共用
 * 入口:withLock(key,fn)、isLocked(key)
 * 判据:node --check本件;并发用例见scripts/ask-selftest.mjs与scripts/review-selftest.mjs
 * ⚠ 踩过:同进程Map与跨进程wx文件锁必须双层互斥,进程异常退出留下的陈旧锁按PID存活+超时回收
 * 变更:2026-11-27新建;2026-12-12 补齐基于 openSync('wx') 的跨进程文件锁、进程存活探测与陈旧锁回收
 */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getDshHome } from '../../../_shared/core/dsh-paths.mjs';

const held = new Map();
// === 锁配置与路径 ===
const STALE_MS = 30_000;
const WAIT_MS = 5_000;
const SLEEP_ARR = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

function lockPathOf(key) {
  const dir = join(process.env.MAID_FLOW_DIR || join(getDshHome(), 'flow'), '.locks');
  const normKey = process.platform === 'win32'
    ? String(key).replace(/\\/g, '/').toLowerCase()
    : String(key);
  return join(dir, createHash('sha1').update(normKey).digest('hex') + '.lock');
}

// === 进程与陈旧判定 ===
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === 'EPERM');
  }
}

function isStaleLock(lockPath) {
  try {
    const raw = readFileSync(lockPath, 'utf8').trim();
    if (raw) {
      const { pid, ts } = JSON.parse(raw);
      if (pid !== process.pid && !isPidAlive(pid)) return true;
      if (Number.isFinite(ts) && Date.now() - ts > STALE_MS) return true;
      return false;
    }
  } catch (e) {
    if (e && e.code === 'ENOENT') return false;
  }
  try {
    return Date.now() - statSync(lockPath).mtimeMs > 2_000;
  } catch {
    return false;
  }
}

function pauseSync(ms) {
  if (SLEEP_ARR) {
    Atomics.wait(SLEEP_ARR, 0, 0, ms);
    return;
  }
  const until = Date.now() + ms;
  while (Date.now() < until) { /* fallback spin */ }
}

// === 文件锁获取释放 ===
function acquireFileLock(lockPath, key) {
  const deadline = Date.now() + WAIT_MS;
  const token = randomUUID();
  while (true) {
    try {
      const fd = openSync(lockPath, 'wx');
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now(), token }) + '\n');
      } finally {
        closeSync(fd);
      }
      return token;
    } catch (e) {
      if (e && e.code === 'ENOENT') {
        if (Date.now() >= deadline) throw new Error('获取跨进程文件锁超时: ' + key);
        mkdirSync(dirname(lockPath), { recursive: true });
        continue;
      }
      if (!e || e.code !== 'EEXIST') throw e;
      if (isStaleLock(lockPath)) {
        const tombstone = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
        try {
          renameSync(lockPath, tombstone);
        } catch {
          /* 可吞:已被并发回收或瞬时消失 */
          if (Date.now() >= deadline) throw new Error('获取跨进程文件锁超时: ' + key);
          continue;
        }
        try { unlinkSync(tombstone); } catch { /* 可吞:清理 tombstone 失败不影响锁互斥 */ }
        continue;
      }
      if (Date.now() >= deadline) throw new Error('获取跨进程文件锁超时: ' + key);
      pauseSync(15);
    }
  }
}

function releaseFileLock(lockPath, token) {
  try {
    const raw = readFileSync(lockPath, 'utf8').trim();
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.token !== token) return;
    unlinkSync(lockPath);
  } catch { /* 可吞:释放锁忽略 ENOENT 或已被回收 */ }
}

/** 同步临界区:同进程防重入＋跨进程 wx 文件锁互斥，退出必释放 */
// === 对外加锁接口 ===
export function withLock(key, fn) {
  const k = String(key);
  if (held.has(k)) throw new Error('同进程锁重入: ' + k);
  const lp = lockPathOf(k);
  const token = acquireFileLock(lp, k);
  held.set(k, process.pid);
  try {
    const out = fn();
    if (out && typeof out.then === 'function') throw new Error('withLock只收同步函数: ' + k);
    return out;
  } finally {
    held.delete(k);
    releaseFileLock(lp, token);
  }
}

export function isLocked(key) { return held.has(String(key)); }
