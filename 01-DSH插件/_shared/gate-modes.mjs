/**
 * 做什么:gate-modes —— 全机闸门开关的单一读取器(带 file + mtimeMs + size 缓存)
 * 入口:readGateModes()、gateSection(name)
 * 判据:node --check 过;各消费方(guards / call-gate)读同一份,改 JSON 不必重载插件
 * 变更:2026-12-20(Gemini 4 Neon): 收口两处重复 statSync 缓存;校验 file === lastFile 与 mtimeMs+size,排除 JSON 数组;去掉 1500ms 节流改为每次调用实时 stat 校验
 * ⚠ 踩过:两份实现口径一样却各自漂移过;此后只许改本文件
 */
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

let snap = null;
let stamp = -1;
let lastFile = "";
let lastSize = -1;

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function readGateModes() {
  // 环境变量现取不缓存, 每次调用实时 stat 校验 file + mtimeMs + size
  const envFile = process.env.DSH_GATE_MODES || "";
  const file = envFile || join(HERE, "gate-modes.json");
  let s = -1, sz = -1;
  try { const st = statSync(file); s = st.mtimeMs; sz = st.size; } catch { s = -1; }
  if (snap && file === lastFile && s >= 0 && s === stamp && sz === lastSize) return snap;
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    snap = isPlainObject(j) ? j : {};
    stamp = s;
    lastSize = sz;
    lastFile = file;
  } catch {
    // 可吞:配置缺失或损坏时退回空表, 由各消费方落自己的默认值
    snap = {};
    stamp = -1;
    lastSize = -1;
    lastFile = file;
  }
  return snap;
}

export function gateSection(name) {
  const m = readGateModes();
  return isPlainObject(m[name]) ? m[name] : {};
}