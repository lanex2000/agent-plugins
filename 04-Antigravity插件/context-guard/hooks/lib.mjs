/**
 * 做什么: context-guard 公共基础库——stdin 解析、会话状态原子读写、轻量跨进程文件锁、transcript 增量 CHECKPOINT 扫描与文件尾切片读取
 * 入口: import { readStdinJson, loadState, saveState, acquireStateLock, syncCompactions, stateTxKey, countCompactions, normalizeFilePath, readTailText } from "./lib.mjs"
 * 判据: node --check hooks/lib.mjs; 由 verify-agy-plugins.mjs 中 read-guard/budget-watch 探针联合验证
 * 变更: 2026-12-14 架构升级: 跨进程文件锁 + tx* 持久化增量偏移; 2026-12-17(Gemini 4 Neon): 陈旧锁接管改 renameSync 成功才重试, 加 Windows EPERM/EBUSY 重试
 * ⚠ 踩过: saveState 在未持锁时直接跳过(fail-open),避免覆盖其他会话或二次等锁; transcript 临时缺失时保留已有 tx* 偏移防误重置
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { dirname, join, resolve } from "node:path";

// === 输入读取与状态路径 ===
export function readStdinJson() {
  try {
    const raw = readFileSync(0, "utf8").trim();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export function getStateDir() {
  const base = process.env.PLUGIN_DATA || join(tmpdir(), "agy-context-guard");
  const dir = join(base, "state");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

export function getStatePath(conversationId) {
  const safe = String(conversationId || "default").replace(/[^a-zA-Z0-9._-]/g, "_");
  return join(getStateDir(), `${safe}.json`);
}

const MAX_TX_CARRY_CHARS = 256 * 1024;

function clampTxCarry(s) {
  if (typeof s !== "string") return "";
  return s.length > MAX_TX_CARRY_CHARS ? s.slice(-MAX_TX_CARRY_CHARS) : s;
}

function txFieldsOf(data) {
  return {
    txPath: typeof data?.txPath === "string" ? data.txPath : "",
    txSize: Number.isFinite(Number(data?.txSize)) ? Number(data.txSize) : 0,
    txMtimeMs: Number.isFinite(Number(data?.txMtimeMs)) ? Number(data.txMtimeMs) : 0,
    txCarry: clampTxCarry(data?.txCarry),
  };
}

export function loadState(conversationId) {
  const p = getStatePath(conversationId);
  if (!existsSync(p)) return { compactions: 0, reads: [], alerted: [], txPath: "", txSize: 0, txMtimeMs: 0, txCarry: "" };
  try {
    const data = JSON.parse(readFileSync(p, "utf8"));
    return {
      compactions: Number(data?.compactions) || 0,
      reads: Array.isArray(data?.reads) ? data.reads : [],
      alerted: Array.isArray(data?.alerted) ? data.alerted : [],
      ...txFieldsOf(data),
    };
  } catch {
    return { compactions: 0, reads: [], alerted: [], txPath: "", txSize: 0, txMtimeMs: 0, txCarry: "" };
  }
}

// ── 轻量跨进程文件锁 + 原子读写(含陈旧锁 TOCTOU 接管与 Windows 重试) ──
const heldLocks = new Map();
const waitCell = new Int32Array(new SharedArrayBuffer(4));
// === 文件锁与原子写入 ===
function waitSync(ms) { Atomics.wait(waitCell, 0, 0, ms); }

export function renameWithRetry(from, to) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      if ((e?.code === "EPERM" || e?.code === "EBUSY") && attempt < 2) {
        waitSync(15);
        continue;
      }
      throw e;
    }
  }
}

function makeLockToken() {
  return JSON.stringify({
    pid: process.pid,
    nonce: `${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`,
    ts: Date.now(),
  });
}

function tryAcquireLock(lockPath, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  const token = makeLockToken();
  while (true) {
    try {
      const fd = openSync(lockPath, "wx");
      try { writeFileSync(fd, token); } finally { closeSync(fd); }
      return token;
    } catch (e) {
      if (e?.code !== "EEXIST") return null;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > 6000) {
          const staleTmp = `${lockPath}.stale.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
          // 仅在 renameSync 原子接管陈旧锁成功后才清理由本进程赢得的墓碑并立即重试
          try {
            renameSync(lockPath, staleTmp);
            try { unlinkSync(staleTmp); } catch { /* ignore */ }
            continue;
          } catch { /* 别人刚清掉或 EPERM/EBUSY，交由下方 deadline 与退避处理 */ }
        }
      } catch { /* 锁文件刚消失,立刻重试 */ }
      if (Date.now() >= deadline) return null;
      waitSync(8 + Math.floor(Math.random() * 16));
    }
  }
}

function releaseLockFile(lockPath, token) {
  try {
    if (token) {
      const cur = readFileSync(lockPath, "utf8");
      if (cur !== token) return;
    }
    unlinkSync(lockPath);
  } catch { /* 锁已不存在或已被其他进程接管 */ }
}

/** 借出会话状态锁;必须在finally里调用返回的release;同进程已持有时只加计数不再嵌套加锁 */
export function acquireStateLock(conversationId) {
  const lockPath = getStatePath(conversationId) + ".lock";
  if (heldLocks.has(lockPath)) {
    const rec = heldLocks.get(lockPath);
    rec.count += 1;
    const release = () => {
      if (rec.count > 1) rec.count -= 1;
      else heldLocks.delete(lockPath);
    };
    release.acquired = true;
    return release;
  }
  const token = tryAcquireLock(lockPath);
  const ok = Boolean(token);
  if (ok) heldLocks.set(lockPath, { count: 1, token });
  const release = () => {
    if (!ok) return;
    const rec = heldLocks.get(lockPath);
    heldLocks.delete(lockPath);
    releaseLockFile(lockPath, rec?.token || token);
  };
  release.acquired = ok;
  return release;
}

export function saveState(conversationId, state) {
  const p = getStatePath(conversationId);
  const lockPath = `${p}.lock`;
  if (!heldLocks.has(lockPath)) return; // fail-open:未持锁不写盘,避免再等一轮锁或覆盖其他会话
  let tmp = "";
  try {
    tmp = `${p}.${process.pid}.${Date.now()}.${Math.floor(Math.random() * 1e6)}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), "utf8");
    renameWithRetry(tmp, p);
    tmp = "";
  } catch {
    // fail-open: never block agent on state persistence error; cleanup orphan tmp
    if (tmp) { try { unlinkSync(tmp); } catch { /* 临时件也可能尚未写出 */ } }
  }
}

// === 路径归一与压缩计数 ===
export function normalizeFilePath(p) {
  if (!p) return "";
  const abs = resolve(String(p));
  let norm = abs;
  try {
    norm = realpathSync.native(abs);
  } catch {
    // 目标不存在或悬空软链时向上解析最近存在的祖先目录，保证同父软链归一路经一致
    let cur = abs;
    const tail = [];
    while (true) {
      const parent = dirname(cur);
      if (parent === cur) break;
      tail.unshift(cur.slice(parent.length).replace(/^[\\/]+/, ""));
      cur = parent;
      try {
        norm = join(realpathSync.native(cur), ...tail);
        break;
      } catch { /* 继续向上 */ }
    }
  }
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

/**
 * 2026-12-14架构升级: transcript增量偏移持久化到会话state的tx*字段.
 * txPath同且size/mtime不变 ⇒ 0字节读取直接复用compactions; size大于txSize ⇒ 从txSize续接txCarry只读新增字节; 变小或同大改写 ⇒ 从0重扫.
 * 调用方须持acquireStateLock, 并在用后saveState落盘txPath/txSize/txMtimeMs/txCarry/compactions.
 */
function applyTranscriptIncrement(tx, transcriptPath) {
  const pathStr = transcriptPath ? String(transcriptPath) : "";
  const prevCount = Number(tx.compactions) || 0;
  if (!pathStr) {
    // 临时缺失(空值)保留已持久化偏移与计数,防止恢复后误报复锚
    return prevCount;
  }
  try {
    const st = statSync(pathStr);
    const mtimeMs = Math.trunc(st.mtimeMs);
    const prevSize = Number(tx.txSize) || 0;
    const samePath = tx.txPath === pathStr;
    if (samePath && st.size === prevSize && mtimeMs === (Number(tx.txMtimeMs) || 0)) return prevCount;
    let start = 0, carry = "", count = 0;
    if (samePath && st.size > prevSize && prevSize >= 0) {
      start = prevSize;
      carry = clampTxCarry(tx.txCarry);
      count = prevCount;
    }
    if (st.size > start) {
      const fd = openSync(pathStr, "r");
      try {
        const decoder = new StringDecoder("utf8");
        const CHUNK = 64 * 1024;
        const buf = Buffer.allocUnsafe(CHUNK);
        let pos = start;
        while (pos < st.size) {
          const len = Math.min(CHUNK, st.size - pos);
          const n = readSync(fd, buf, 0, len, pos);
          if (n <= 0) break;
          let validLen = n;
          if (pos + n >= st.size) {
            let cont = 0;
            while (cont < 3 && cont < validLen && (buf[validLen - 1 - cont] & 0xc0) === 0x80) cont += 1;
            if (validLen - 1 - cont >= 0) {
              const lead = buf[validLen - 1 - cont];
              const need = (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
              if (need > 1 && cont + 1 < need) validLen -= (cont + 1);
            }
          }
          if (validLen <= 0) break;
          pos += validLen;
          carry += decoder.write(buf.subarray(0, validLen));
          const lines = carry.split("\n");
          carry = lines.pop() || "";
          for (const rawLine of lines) {
            const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
            if (!line.includes('"CHECKPOINT"')) continue;
            try { if (JSON.parse(line)?.type === "CHECKPOINT") count += 1; } catch { /* ignore malformed line */ }
          }
          if (carry.length > MAX_TX_CARRY_CHARS) carry = carry.slice(-MAX_TX_CARRY_CHARS);
          if (validLen < n) break;
        }
        tx.txSize = pos;
        tx.txCarry = clampTxCarry(carry);
      } finally {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    } else {
      tx.txSize = start;
      tx.txCarry = clampTxCarry(carry);
    }
    tx.txPath = pathStr;
    tx.txMtimeMs = mtimeMs;
    tx.compactions = count;
    return count;
  } catch {
    return Number(tx.compactions) || 0;
  }
}

/** 用持久化在会话state里的tx*字段做增量compaction扫描;调用方必须持acquireStateLock */
export function syncCompactions(state, transcriptPath) {
  if (!state || typeof state !== "object") return 0;
  if (typeof state.txPath !== "string") state.txPath = "";
  if (!Number.isFinite(Number(state.txSize))) state.txSize = 0;
  if (!Number.isFinite(Number(state.txMtimeMs))) state.txMtimeMs = 0;
  if (typeof state.txCarry !== "string") state.txCarry = "";
  state.compactions = applyTranscriptIncrement(state, transcriptPath) || 0;
  return state.compactions;
}

/** 兼容直调:进程内内存缓存版(钩子热路径用syncCompactions持久化到<convId>.json) */
const compactionCompatCache = new Map();
export function countCompactions(transcriptPath) {
  const key = String(transcriptPath || "");
  if (!key) return 0;
  let tx = compactionCompatCache.get(key);
  if (!tx) { tx = { txPath: "", txSize: 0, txMtimeMs: 0, txCarry: "", compactions: 0 }; compactionCompatCache.set(key, tx); }
  return applyTranscriptIncrement(tx, key);
}


/** tx字段+compaction计数快照:用来判断本轮syncCompactions是否真的改了需要持久化的状态 */
export function stateTxKey(state) {
  return JSON.stringify([state.compactions, state.txPath, state.txSize, state.txMtimeMs, state.txCarry]);
}

/**
 * Read the tail slice of a file (default 128KB) without loading the entire file.
 */
// === 尾部文本读取工具 ===
export function readTailText(filePath, maxBytes = 131072) {
  if (!filePath) return "";
  let fd = -1;
  try {
    const st = statSync(filePath);
    if (st.size <= 0) return "";
    const len = Math.min(st.size, maxBytes);
    const start = st.size - len;
    const buf = Buffer.allocUnsafe(len);
    fd = openSync(filePath, "r");
    const bytesRead = readSync(fd, buf, 0, len, start);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}
