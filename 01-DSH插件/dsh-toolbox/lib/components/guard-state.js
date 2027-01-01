/**
 * 做什么:components/guard-state.js —— 护栏运行期有界状态表与非信封提示拼接原语
 * 入口:boundedMap、addBoundedSet、createGuardState、appendHintToRes
 * 判据:node --check;卸载时 clearAll 一次清空全部状态表,杜绝无界增长
 * 变更:2026-12-12(Gemini 4 Neon): 自 lib/guards/index.js 拆出
 * ⚠ 踩过:宿主冻结或非标准返回值下拼接提示不得破坏原对象字段
 */
import { trimMap } from "./shared.js";

// === 限容容器工厂 ===
/** 统一限容 Map 工厂:每次写入自动淘汰最旧键,杜绝无界增长 */
export function boundedMap(max = 256) {
  const m = new Map();
  return {
    get: (k) => m.get(k),
    has: (k) => m.has(k),
    delete: (k) => m.delete(k),
    clear: () => m.clear(),
    get size() { return m.size; },
    set(k, v) {
      m.set(k, v);
      trimMap(m, max);
      return m;
    },
    ensure(k, init) {
      let v = m.get(k);
      if (v === undefined) {
        v = init();
        m.set(k, v);
        trimMap(m, max);
      }
      return v;
    },
  };
}

export function addBoundedSet(set, val, max = 128) {
  set.add(val);
  if (set.size > max) set.delete(set.values().next().value);
}

// === 护栏状态表 ===
/** 将所有护栏运行期状态收口至单一有界状态表,卸载时一次清空 */
export function createGuardState() {
  const maps = {
    pendingHintsById: boundedMap(256),
    rootHintStash: boundedMap(64),
    readRepeat: boundedMap(64),
    evidenceReadBudget: boundedMap(256),
    runCodeTurnByRoot: boundedMap(256),
    rootSubCalls: boundedMap(128),
    rootInteractive: boundedMap(128),
    shellStreaks: boundedMap(64),
    guardBlockStreaks: boundedMap(256),
    ptcHintCounts: boundedMap(256),
    ptcHintedPaths: boundedMap(64),
    ptcRecentReads: boundedMap(64),
    rootPtcReadRepeats: boundedMap(64),
    sessionWrittenScripts: boundedMap(256),
    lastSearchBlock: boundedMap(256),
    pollHistory: boundedMap(128),
  };
  let pendingHintsByObj = new WeakMap();
  const warnedOnce = new Set();
  return {
    ...maps,
    warnedOnce,
    setPendingHints(exec, hints) {
      const cid = String(exec?.callId || "");
      if (cid) maps.pendingHintsById.set(cid, hints);
      else if (exec && typeof exec === "object") pendingHintsByObj.set(exec, hints);
    },
    takePendingHints(exec) {
      const cid = String(exec?.callId || "");
      if (cid && maps.pendingHintsById.has(cid)) {
        const h = maps.pendingHintsById.get(cid) || [];
        maps.pendingHintsById.delete(cid);
        return h;
      }
      if (exec && typeof exec === "object" && pendingHintsByObj.has(exec)) {
        const h = pendingHintsByObj.get(exec) || [];
        pendingHintsByObj.delete(exec);
        return h;
      }
      return [];
    },
    clearAll() {
      for (const m of Object.values(maps)) m.clear();
      pendingHintsByObj = new WeakMap();
      warnedOnce.clear();
    },
  };
}

// === 提示文本拼接 ===
/** 统一非信封结果的提示文本拼接 */
export function appendHintToRes(res, hint) {
  if (!hint) return res;
  if (typeof res === "string") return res + "\n" + hint;
  if (res && typeof res === "object" && !Array.isArray(res)) {
    if (Array.isArray(res.content) && res.content.length) {
      const last = res.content[res.content.length - 1];
      if (last && last.type === "text" && typeof last.text === "string") {
        return { ...res, content: [...res.content.slice(0, -1), { ...last, text: last.text + "\n" + hint }] };
      }
      return { ...res, content: [...res.content, { type: "text", text: hint }] };
    }
    const slot = ["note", "output", "text", "message"].find((k) => typeof res[k] === "string");
    if (slot) return { ...res, [slot]: res[slot] + "\n" + hint };
    return { ...res, guardWarn: (res.guardWarn ? res.guardWarn + "\n" : "") + hint };
  }
  return res;
}
