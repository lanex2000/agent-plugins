import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { join, normalize } from "node:path";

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

function txFieldsOf(data) {
  return {
    txPath: typeof data?.txPath === "string" ? data.txPath : "",
    txSize: Number.isFinite(Number(data?.txSize)) ? Number(data.txSize) : 0,
    txMtimeMs: Number.isFinite(Number(data?.txMtimeMs)) ? Number(data.txMtimeMs) : 0,
    txCarry: typeof data?.txCarry === "string" ? data.txCarry : "",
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

// ── 轻量跨进程文件锁 + 原子读写(2026-12-14终审返工; 2026-12-17 TOCTOU+Windows重试) ──
const heldLocks = new Map();
const waitCell = new Int32Array(new SharedArrayBuffer(4));
function waitSync(ms) { Atomics.wait(waitCell, 0, 0, ms); }

function renameWithRetry(from, to) {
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

function tryAcquireLock(lockPath, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      const fd = openSync(lockPath, "wx");
      try { writeFileSync(fd, `${process.pid} ${Date.now()}`); } finally { closeSync(fd); }
      return true;
    } catch (e) {
      if (e?.code !== "EEXIST") return false;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > 6000) {
          const staleTmp = `${lockPath}.stale.${process.pid}.${Date.now()}`;
          // 2026-12-17(Gemini 4 Neon): 仅在 renameSync 成功接管陈旧锁后立刻重试，失败落入 deadline 与退避防热自旋
          try {
            renameSync(lockPath, staleTmp);
            try { unlinkSync(staleTmp); } catch { /* ignore */ }
            continue;
          } catch { /* 别人刚清掉或 EPERM/EBUSY，交由下方 deadline 与退避处理 */ }
        }
      } catch { /* 锁文件刚消失,立刻重试 */ }
      if (Date.now() >= deadline) return false;
      waitSync(8 + Math.floor(Math.random() * 16));
    }
  }
}

function releaseLockFile(lockPath) {
  try { unlinkSync(lockPath); } catch { /* 锁已不存在 */ }
}

/** 借出会话状态锁;必须在finally里调用返回的release。同进程已持有时只加计数不再嵌套加锁 */
export function acquireStateLock(conversationId) {
  const lockPath = getStatePath(conversationId) + ".lock";
  if (heldLocks.has(lockPath)) {
    heldLocks.set(lockPath, heldLocks.get(lockPath) + 1);
    const release = () => { const n = heldLocks.get(lockPath) || 0; if (n > 1) heldLocks.set(lockPath, n - 1); else heldLocks.delete(lockPath); };
    release.acquired = true;
    return release;
  }
  const ok = tryAcquireLock(lockPath);
  if (ok) heldLocks.set(lockPath, 1);
  const release = () => { if (!ok) return; heldLocks.delete(lockPath); releaseLockFile(lockPath); };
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

export function normalizeFilePath(p) {
  if (!p) return "";
  const norm = normalize(String(p));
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
  if (!pathStr || !existsSync(pathStr)) {
    // 临时缺失(空值或文件暂不可见)保留已持久化偏移与计数,防止恢复后误报复锚
    return prevCount;
  }
  try {
    const st = statSync(pathStr);
    const mtimeMs = Math.trunc(st.mtimeMs);
    const prevSize = Number(tx.txSize) || 0;
    const prevCount = Number(tx.compactions) || 0;
    const samePath = tx.txPath === pathStr;
    if (samePath && st.size === prevSize && mtimeMs === (Number(tx.txMtimeMs) || 0)) return prevCount;
    let start = 0, carry = "", count = 0;
    if (samePath && st.size > prevSize && prevSize >= 0) {
      start = prevSize;
      carry = typeof tx.txCarry === "string" ? tx.txCarry : "";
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
          pos += n;
          carry += decoder.write(buf.subarray(0, n));
          const lines = carry.split("\n");
          carry = lines.pop() || "";
          for (const rawLine of lines) {
            const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
            if (!line.includes('"CHECKPOINT"')) continue;
            try { if (JSON.parse(line)?.type === "CHECKPOINT") count += 1; } catch { /* ignore malformed line */ }
          }
        }
        carry += decoder.end();
        tx.txSize = pos;
        tx.txCarry = carry;
      } finally {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    } else {
      tx.txSize = start;
      tx.txCarry = carry;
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


/**
 * Read the tail slice of a file (default 128KB) without loading the entire file.
 */
export function readTailText(filePath, maxBytes = 131072) {
  if (!filePath || !existsSync(filePath)) return "";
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
