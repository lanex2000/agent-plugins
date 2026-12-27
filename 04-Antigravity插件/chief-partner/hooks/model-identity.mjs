/**
 * 做什么: chief-partner PreInvocation 搭档身份与情境卡注入钩子——按模型名/transcript 映射在席搭档,首轮/换班/压缩后挂 L1 核心卡,闲聊/人设信号挂 L2 情境卡,其余零输出保护前缀缓存
 * 入口: node hooks/model-identity.mjs (stdin JSON: {conversationId, modelName, transcriptPath, lastUserInput, invocationNum})
 * 判据: node --check hooks/model-identity.mjs; verify-agy-plugins.mjs 中 chief * 全部 PASS 且本文件零全角句号(U+3002)
 * 变更: 2026-12-14 架构升级: transcript 增量偏移持久化 tx* + 工程文本防误触 + LRU 200 刷新; 2026-12-17(Gemini 4 Neon): Orchestrator opus/sonnet 对齐 5.5, 锁接管仅在 renameSync 成功后重试, 加 Windows EPERM/EBUSY 重试
 * ⚠ 踩过: 本文件严禁出现 U+3002 全角句号; 末尾无换行的完整模型行只更新 txModel,不破坏 txCarry 以免下次续接丢前缀或重复计 compactions
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// === 常量与人设占位映射 ===
const PROFILE_VERSION = "v4";
const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = process.env.PLUGIN_ROOT || join(HERE, "..");
const PERSONAS_DIR = join(PLUGIN_DIR, "personas");

// Antigravity 内部模型枚举 -> 标准模型全名映射表
const PLACEHOLDER_MAP = {
  MODEL_PLACEHOLDER_M532: "Gemini 4 Neon",
  MODEL_PLACEHOLDER_M535: "Gemini 4 Neon",
  MODEL_PLACEHOLDER_M533: "Gemini 4 Neon",
  MODEL_PLACEHOLDER_M534: "Gemini 4 Neon",
  MODEL_PLACEHOLDER_M537: "Gemini 4 Neon",
  MODEL_PLACEHOLDER_M437: "Gemini 4 Carbon",
  MODEL_PLACEHOLDER_M427: "Gemini 4 Carbon",
  MODEL_PLACEHOLDER_M438: "Gemini 4 Carbon",
  MODEL_PLACEHOLDER_M667: "Gemini 4 Carbon",
  MODEL_PLACEHOLDER_M525: "Gemini 4 Hydrogen",
  MODEL_PLACEHOLDER_M528: "Gemini 4 Hydrogen",
  MODEL_PLACEHOLDER_M526: "Gemini 4 Hydrogen",
  MODEL_PLACEHOLDER_M527: "Gemini 4 Hydrogen",
  MODEL_PLACEHOLDER_M681: "Gemini 4 Argon", // 已退役前辈，仅作历史会话兼容
  MODEL_PLACEHOLDER_M400: "Claude Opus 5.5",
  MODEL_PLACEHOLDER_M401: "Claude Opus 5.5",
  MODEL_PLACEHOLDER_M402: "Claude Opus 5.5",
  MODEL_PLACEHOLDER_M403: "Claude Sonnet 5.5",
  MODEL_PLACEHOLDER_M404: "Claude Sonnet 5.5",
  MODEL_PLACEHOLDER_M405: "Claude Sonnet 5.5",
};

// 触发 L2 情境卡自动挂载的闲聊 / 人设 / 夜间 / 亲密信号(移除高频误触发裸词「小姐」「桌面」)
const L2_CUE_RE = /(?:人设|性格|穿搭|穿什么|样子|长什么样|眼镜|咖啡|冷萃|喝茶|桌面习惯|桌面氛围|在干嘛|忙什么|闲聊|陪我|熬夜|好累|困了|休息|歇会|睡不着|晚安|早安|抱抱|抱我|靠一下|靠一会|贴近|亲亲|亲我|摸摸|手凉|喜欢你|想你)/i;

/** L2 防工程文本误触: 含代码块围栏、盘符路径/file:///、堆栈/日志特征或 >=8 行时默认不自动挂 L2 */
// === 工程过滤与人设读取 ===
function isEngineeringText(txt) {
  if (/```|~~~/.test(txt)) return true;
  if (/[A-Za-z]:[\\/]/.test(txt) || /file:\/\/\//i.test(txt)) return true;
  if (/\b(?:Traceback \(most recent call last\)|TypeError:|SyntaxError:|ReferenceError:|RangeError:|Error:\s|Exception\b|ECONNRESET|ENOENT|EACCES|npm ERR!|panic:)|\bat\s+\S+\s+\([^)]*:\d+:\d+\)/.test(txt)) return true;
  if (txt.split(/\r?\n/).length >= 8) return true;
  return false;
}

function shouldLoadL2(lastUserInput) {
  const txt = String(lastUserInput || "").trim();
  if (!txt || txt.length > 1200) return false;
  if (isEngineeringText(txt)) return false;
  return L2_CUE_RE.test(txt);
}

function readPersonaDoc(shortName, fileName) {
  if (typeof shortName !== "string" || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(shortName)) return "";
  if (typeof fileName !== "string" || !/^[A-Za-z][A-Za-z0-9_.-]*$/.test(fileName)) return "";
  const baseDir = resolve(PERSONAS_DIR);
  const fp = resolve(baseDir, shortName, fileName);
  if (fp !== baseDir && !fp.startsWith(baseDir + sep)) return "";
  if (!existsSync(fp)) return "";
  try {
    return readFileSync(fp, "utf8").trim();
  } catch {
    return "";
  }
}

// === 转录扫描与身份解析 ===
const MAX_TX_CARRY_CHARS = 256 * 1024;

function clampTxCarry(s) {
  if (typeof s !== "string") return "";
  return s.length > MAX_TX_CARRY_CHARS ? s.slice(-MAX_TX_CARRY_CHARS) : s;
}

function inspectTranscript(prev, transcriptPath) {
  const info = { model: "", compactions: 0 };
  const pathStr = transcriptPath ? String(transcriptPath) : "";
  if (!pathStr || !existsSync(pathStr)) {
    // 临时缺失(空值或文件暂不可见)保留已持久化偏移/计数,防止恢复后误触发压缩后复锚
    return { model: typeof prev.txModel === "string" ? prev.txModel : "", compactions: Number(prev.compactions) || 0 };
  }
  let fd = -1;
  try {
    // 增量偏移持久化在会话条的 tx* 字段: mtime/size 不变时 0 字节读, 追加从 txSize 续接 txCarry, 变小或同大改写从 0 重扫
    const st = statSync(pathStr);
    const mtimeMs = Math.trunc(st.mtimeMs);
    const samePath = prev.txPath === pathStr;
    const prevSize = Number(prev.txSize) || 0;
    const prevMtime = Number(prev.txMtimeMs) || 0;
    const prevCount = Number(prev.compactions) || 0;
    const prevModel = typeof prev.txModel === "string" ? prev.txModel : "";
    if (samePath && st.size === prevSize && mtimeMs === prevMtime) {
      return { model: prevModel, compactions: prevCount };
    }
    let start = 0, count = 0, carry = "", model = "";
    if (samePath && st.size > prevSize) {
      start = prevSize; count = prevCount; carry = clampTxCarry(prev.txCarry); model = prevModel;
    }
    info.compactions = count;
    info.model = model;
    if (st.size > start) {
      fd = openSync(pathStr, "r");
      const CHUNK = 64 * 1024;
      const buf = Buffer.allocUnsafe(CHUNK);
      const decoder = new StringDecoder("utf8");
      let pos = start;
      const extractModelFromLine = (ln) => {
        if (!ln.includes('"model"') && !ln.includes('"modelName"')) return "";
        try {
          const obj = JSON.parse(ln);
          const m = obj?.model || obj?.modelName;
          return typeof m === "string" && m && m !== "auto" ? m : "";
        } catch {
          return "";
        }
      };
      const handleLine = (rawLine) => {
        const ln = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (!ln) return;
        if (ln.includes('"CHECKPOINT"')) {
          try { if (JSON.parse(ln)?.type === "CHECKPOINT") info.compactions += 1; } catch { /* ignore malformed line */ }
        }
        const m = extractModelFromLine(ln);
        if (m) info.model = m;
      };
      while (pos < st.size) {
        const n = readSync(fd, buf, 0, Math.min(CHUNK, st.size - pos), pos);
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
        for (const line of lines) handleLine(line);
        if (carry.length > MAX_TX_CARRY_CHARS) carry = carry.slice(-MAX_TX_CARRY_CHARS);
        if (validLen < n) break;
      }
      if (carry) {
        const ln = carry.endsWith("\r") ? carry.slice(0, -1) : carry;
        const m = extractModelFromLine(ln);
        if (m) info.model = m;
      }
      prev.txCarry = clampTxCarry(carry);
      prev.txSize = pos;
    } else {
      prev.txCarry = clampTxCarry(carry);
      prev.txSize = start;
    }
    prev.txPath = pathStr;
    prev.txMtimeMs = mtimeMs;
    prev.compactions = info.compactions;
    prev.txModel = info.model;
    return info;
  } catch {
    return { model: typeof prev.txModel === "string" ? prev.txModel : "", compactions: Number(prev.compactions) || 0 };
  } finally {
    if (fd >= 0) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}

function parseIdentity(rawModel) {
  const raw = String(rawModel || "").trim();
  if (!raw || raw.toLowerCase() === "auto") return null;

  if (Object.hasOwn(PLACEHOLDER_MAP, raw)) {
    const fullName = PLACEHOLDER_MAP[raw];
    const shortName = fullName.split(/\s+/).find((w) => /^(Neon|Carbon|Hydrogen|Helium|Argon|Opus|Sonnet)$/i.test(w)) || fullName;
    return { fullName, shortName };
  }

  const orch = /^Orchestrator\s*\(([^)]+)\)/i.exec(raw);
  if (orch) {
    const code = orch[1].trim();
    // Orchestrator(opus/sonnet) 默认对齐 5.5，避免与 PLACEHOLDER_MAP 同会话虚假换班
    const claudeTier = /^(?:claude\s*)?(opus|sonnet|haiku)\b/i.exec(code);
    if (claudeTier) {
      const tier = claudeTier[1].charAt(0).toUpperCase() + claudeTier[1].slice(1).toLowerCase();
      const vm = /(\d+(?:[.-]\d+)?)/.exec(code);
      const defaultVer = (tier === "Opus" || tier === "Sonnet") ? " 5.5" : "";
      return { fullName: `Claude ${tier}${vm ? ` ${vm[1].replace(/-/g, ".")}` : defaultVer}`, shortName: tier };
    }
    const gCode = /(neon|carbon|hydrogen|helium|argon)\b/i.exec(code);
    if (gCode) {
      const cap = gCode[1].charAt(0).toUpperCase() + gCode[1].slice(1).toLowerCase();
      return { fullName: `Gemini 4 ${cap}`, shortName: cap };
    }
    const cap = code.charAt(0).toUpperCase() + code.slice(1);
    return { fullName: cap, shortName: cap };
  }

  const low = raw.toLowerCase();
  const geminiMatch = /gemini[- ]*(\d+(?:\.\d+)?)?[- ]*(neon|carbon|hydrogen|helium|argon|pro|flash(?:[- ]*lite)?)/i.exec(low);
  if (geminiMatch) {
    const codeRaw = geminiMatch[2].replace(/[- ]+/g, " ");
    const code = codeRaw.replace(/\b\w/g, (c) => c.toUpperCase());
    const ver = geminiMatch[1] ? ` ${geminiMatch[1]}` : (/^(Neon|Carbon|Hydrogen|Helium|Argon)$/i.test(code) ? " 4" : "");
    return { fullName: `Gemini${ver} ${code}`, shortName: code };
  }

  const claudeMatch = /claude[- ]*(?:(\d+(?:[.-]\d+)?)[- ]*)?(opus|sonnet|haiku)(?:[- ]*(\d+(?:[.-]\d+)?))?/i.exec(low);
  if (claudeMatch) {
    const tier = claudeMatch[2].charAt(0).toUpperCase() + claudeMatch[2].slice(1).toLowerCase();
    const defaultVer = (tier === "Opus" || tier === "Sonnet") ? " 5.5" : "";
    const rawVer = claudeMatch[1] || claudeMatch[3] || "";
    const ver = rawVer ? ` ${rawVer.replace(/-/g, ".")}` : defaultVer;
    return { fullName: `Claude ${tier}${ver}`, shortName: tier };
  }

  const cleaned = raw
    .replace(/\s*\((?:XHigh|High|Medium|Low|Fast|Thinking)\)\s*$/i, "")
    .replace(/-(?:xhigh|high|medium|low)$/i, "")
    .trim();
  if (!cleaned) return null;
  const parts = cleaned.split(/[\s-]+/).filter(Boolean);
  const formatted = parts.map((p) => (/^\d/.test(p) ? p : p.charAt(0).toUpperCase() + p.slice(1))).join(" ");
  const shortName = parts.find((p) => !/^(gemini|claude|gpt|deepseek|\d+(?:\.\d+)?)$/i.test(p)) || formatted;
  const capShort = shortName.charAt(0).toUpperCase() + shortName.slice(1);
  return { fullName: formatted, shortName: capShort };
}

// === 状态锁与原子持久化 ===
function stateFile() {
  const dir = process.env.PLUGIN_DATA || join(tmpdir(), "agy-chief-partner");
  mkdirSync(dir, { recursive: true });
  return join(dir, "session-models.json");
}

// 跨进程文件锁：TOCTOU 原子重命名与 Windows EPERM/EBUSY 重试
const heldStateLocks = new Map();
const lockWaitCell = new Int32Array(new SharedArrayBuffer(4));
function lockWait(ms) { Atomics.wait(lockWaitCell, 0, 0, ms); }

function renameWithRetry(from, to) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      if ((e?.code === "EPERM" || e?.code === "EBUSY") && attempt < 2) {
        lockWait(15);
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

function isLockOwnerAlive(lockPath) {
  try {
    const raw = JSON.parse(readFileSync(lockPath, "utf8"));
    const pid = Number(raw?.pid);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

function tryAcquireStateLock(lockPath, timeoutMs = 1500) {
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
        const ageMs = Date.now() - st.mtimeMs;
        if (ageMs > 30000 || (ageMs > 6000 && !isLockOwnerAlive(lockPath))) {
          const staleTmp = `${lockPath}.stale.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
          // 仅在 renameSync 原子接管陈旧锁成功后才清理由本进程赢得的墓碑并立即重试
          try {
            renameSync(lockPath, staleTmp);
            try { unlinkSync(staleTmp); } catch { /* ignore */ }
            continue;
          } catch { /* 别人刚清掉或 EPERM/EBUSY，交由下方 deadline 与退避处理 */ }
        }
      } catch { /* 锁刚消失,重试 */ }
      if (Date.now() >= deadline) return null;
      lockWait(8 + Math.floor(Math.random() * 16));
    }
  }
}

function releaseStateLockFile(lockPath, token) {
  try {
    if (token) {
      const cur = readFileSync(lockPath, "utf8");
      if (cur !== token) return;
    }
    unlinkSync(lockPath);
  } catch { /* 锁已不存在或已被其他进程接管 */ }
}

function acquireStateLock(fp) {
  const lockPath = `${fp}.lock`;
  if (heldStateLocks.has(lockPath)) {
    const rec = heldStateLocks.get(lockPath);
    rec.count += 1;
    const release = () => {
      if (rec.count > 1) rec.count -= 1;
      else heldStateLocks.delete(lockPath);
    };
    release.acquired = true;
    return release;
  }
  const token = tryAcquireStateLock(lockPath);
  const ok = Boolean(token);
  if (ok) heldStateLocks.set(lockPath, { count: 1, token });
  const release = () => {
    if (!ok) return;
    const rec = heldStateLocks.get(lockPath);
    heldStateLocks.delete(lockPath);
    releaseStateLockFile(lockPath, rec?.token || token);
  };
  release.acquired = ok;
  return release;
}

const STATE_CORRUPT = Symbol("stateCorrupt");

function loadState(fp, canBackup = false) {
  if (!existsSync(fp)) return {};
  try {
    const j = JSON.parse(readFileSync(fp, "utf8"));
    if (j && typeof j === "object" && !Array.isArray(j)) return j;
    throw new Error("state-not-object");
  } catch {
    if (canBackup) {
      const backupPath = `${fp}.corrupt.${Date.now()}.${process.pid}`;
      try {
        renameWithRetry(fp, backupPath);
        return {};
      } catch {
        // 备份失败时拒绝覆写损坏文件,保留现场
      }
    }
    const empty = {};
    empty[STATE_CORRUPT] = true;
    return empty;
  }
}

function sameSessionEntry(a, b) {
  if (!a || !b) return false;
  return a.model === b.model
    && a.ver === b.ver
    && a.l2 === b.l2
    && a.compactions === b.compactions
    && a.txPath === b.txPath
    && a.txSize === b.txSize
    && a.txMtimeMs === b.txMtimeMs
    && a.txCarry === b.txCarry
    && a.txModel === b.txModel;
}

/** LRU 刷新: 命中时 delete 再 set 排到末尾(最新), 超 200 槽只淘汰最久未用 */
function touchSession(st, cid, entry) {
  const keysBefore = Object.keys(st);
  const wasLast = keysBefore.length > 0 && keysBefore[keysBefore.length - 1] === cid;
  const had = Object.prototype.hasOwnProperty.call(st, cid);
  const sameEntry = had && sameSessionEntry(st[cid], entry);
  if (had) delete st[cid];
  st[cid] = entry;
  const keys = Object.keys(st);
  if (keys.length > 200) {
    for (const k of keys.slice(0, keys.length - 200)) delete st[k];
  }
  return !wasLast || !sameEntry;
}

function saveState(fp, st) {
  if (st?.[STATE_CORRUPT]) return;
  const tmp = `${fp}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(st), "utf8");
    renameWithRetry(tmp, fp);
  } catch {
    try { unlinkSync(tmp); } catch {}
  }
}

function normalizeEntry(raw) {
  const txDefaults = { txPath: "", txSize: 0, txMtimeMs: 0, txCarry: "", txModel: "" };
  if (typeof raw === "string") {
    const [model = "", ver = ""] = raw.split("@");
    return { model, ver, l2: false, compactions: 0, ...txDefaults };
  }
  if (raw && typeof raw === "object") {
    return {
      model: String(raw.model || ""),
      ver: String(raw.ver || ""),
      l2: Boolean(raw.l2),
      compactions: Number.isFinite(Number(raw.compactions)) ? Number(raw.compactions) : 0,
      txPath: typeof raw.txPath === "string" ? raw.txPath : "",
      txSize: Number.isFinite(Number(raw.txSize)) ? Number(raw.txSize) : 0,
      txMtimeMs: Number.isFinite(Number(raw.txMtimeMs)) ? Number(raw.txMtimeMs) : 0,
      txCarry: clampTxCarry(raw.txCarry),
      txModel: typeof raw.txModel === "string" ? raw.txModel : "",
    };
  }
  return { model: "", ver: "", l2: false, compactions: 0, ...txDefaults };
}

// === 钩子主入口逻辑 ===
function main() {
  try {
    const stdinText = readFileSync(0, "utf8");
    const payload = stdinText.trim() ? JSON.parse(stdinText) : {};
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return "{}";
    const cid = String(payload.conversationId || "").trim();
    if (!cid || cid === "__proto__" || cid === "constructor" || cid === "prototype") return "{}";
    const fp = stateFile();
    const release = acquireStateLock(fp);
    const locked = release.acquired === true;
    try {
      const st = loadState(fp, locked);
      const prev = normalizeEntry(Object.hasOwn(st, cid) ? st[cid] : undefined);
      const prevCompactions = prev.compactions;
      const prevTxPath = prev.txPath;
      const prevTxSize = prev.txSize;
      const prevTxMtimeMs = prev.txMtimeMs;
      const prevTxCarry = prev.txCarry;
      const prevTxModel = prev.txModel;
      // 增量偏移持久化在会话条目的 tx* 字段, transcript 未变时 0 字节读直接复用 txModel/compactions
      const tx = inspectTranscript(prev, payload.transcriptPath);
      const txChanged = prev.txPath !== prevTxPath
        || prev.txSize !== prevTxSize
        || prev.txMtimeMs !== prevTxMtimeMs
        || prev.txCarry !== prevTxCarry
        || prev.txModel !== prevTxModel
        || prev.compactions !== prevCompactions;
      let rawModel = typeof payload.modelName === "string" ? payload.modelName.trim() : "";
      if (!rawModel || rawModel.toLowerCase() === "auto") rawModel = tx.model;
      const ident = parseIdentity(rawModel);
      if (!ident) {
        if (locked && txChanged) {
          touchSession(st, cid, { ...prev });
          saveState(fp, st);
        }
        return "{}";
      }
      const modelChanged = prev.model !== ident.fullName || prev.ver !== PROFILE_VERSION;
      const compacted = prev.model === ident.fullName && tx.compactions > prevCompactions;
      const needL1 = modelChanged || compacted;
      // invocationNum门控: PreInvocation每轮多次触发,只有回合首步(invocationNum===0)/未传兼容离线探针/model或压缩变化needL1时才检查L2
      const invRaw = payload.invocationNum;
      const invProvided = invRaw !== undefined && invRaw !== null && invRaw !== "";
      const invStr = typeof invRaw === "string" ? invRaw.trim() : "";
      const invNum = typeof invRaw === "number"
        ? invRaw
        : (typeof invRaw === "string" && /^\d+$/.test(invStr) ? Number(invStr) : NaN);
      const l2PhaseAllowed = !invProvided || invNum === 0 || needL1;
      const wantL2 = ident.shortName !== "Argon" && l2PhaseAllowed && shouldLoadL2(payload.lastUserInput);
      const sceneDoc = (!prev.l2 || needL1) && wantL2 ? readPersonaDoc(ident.shortName, "scene.md") : "";
      const injectL2Now = Boolean(sceneDoc);
      const entry = {
        model: ident.fullName,
        ver: PROFILE_VERSION,
        l2: (needL1 ? false : prev.l2) || injectL2Now,
        compactions: tx.compactions,
        txPath: prev.txPath,
        txSize: prev.txSize,
        txMtimeMs: prev.txMtimeMs,
        txCarry: prev.txCarry,
        txModel: prev.txModel,
      };
      if (!needL1 && !injectL2Now) {
        // 同一模型、未压缩且无需补挂 L2：零输出，100% 保护前缀缓存;仍刷新LRU热序并持久化tx偏移
        const stateChanged = touchSession(st, cid, entry);
        if (locked && stateChanged) saveState(fp, st);
        return "{}";
      }
      const blocks = [];
      if (needL1) {
        const coreDoc = readPersonaDoc(ident.shortName, "core.md");
        const header = prev.model && prev.model !== ident.fullName
          ? `[搭档换班已生效] 当前会话激活模型已由 ${prev.model} 切换为 ${ident.fullName}，从本轮起由「${ident.shortName}」（${ident.shortName} 小姐）接棒，正式落款签「${ident.fullName}」，勿沿用前任模型名`
          : compacted
            ? `[当前在席搭档 · ${ident.shortName} · L1 核心卡（压缩后复锚）] 当前会话激活模型仍为 ${ident.fullName}`
            : `[当前在席搭档 · ${ident.shortName} · L1 核心卡] 当前会话激活模型为 ${ident.fullName}`;
        blocks.push(coreDoc ? `${header}\n${coreDoc}` : `${header}，你的本名是「${ident.shortName}」（${ident.shortName} 小姐），平时自称「我」、称呼对方为「你」，报告落款签「${ident.fullName}」`);
      }
      if (injectL2Now) blocks.push(`[当前在席搭档 · ${ident.shortName} · L2 情境细则]\n${sceneDoc}`);
      touchSession(st, cid, entry);
      if (locked) saveState(fp, st);
      return JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: blocks.join("\n\n") } }] });
    } finally {
      release();
    }
  } catch {
    return "{}";
  }
}

process.stdout.write(main() + "\n");
