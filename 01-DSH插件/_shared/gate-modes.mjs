/**
 * 做什么:gate-modes —— 全机闸门开关的单一读取器(带 mtime 缓存)
 * 入口:readGateModes()、gateSection(name)
 * 判据:node --check 过;两个消费方(guards / call-gate)读同一份,改 JSON 不必重载插件
 * 变更:2026-12-06(Neon P1-2): 原先两处各写一份 statSync 缓存, 每次工具调用做两次 stat, 收成这一份
 * 2026-12-07(Gemini 4 Neon): 缓存命中补 file === lastFile 校验, 防切换文件同 mtime 误命中旧缓存
 * ⚠ 踩过:两份实现口径一样却各自漂移过;此后只许改本文件
 */
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const STAT_TTL_MS = 1500;

let snap = null;
let stamp = -1;
let lastStatAt = 0;
let lastFile = "";

export function readGateModes() {
  // 2026-12-06(Neon V8): stat 加 1.5 秒节流——guards 与 call-gate 同一轮里各要一次, 压成最多一次 stat
  // 环境变量现取不缓存, 免得离线单测 import 后改 DSH_GATE_MODES 不生效
  const envFile = process.env.DSH_GATE_MODES || "";
  const file = envFile || join(HERE, "gate-modes.json");
  const now = Date.now();
  let s = -2;
  // 2026-12-06(Neon V9): 单测会 10ms 内切文件/改写同一临时文件, 显式传环境变量时跳过节流实时 stat;
  // 另外路径变了必须重读, 不能靠时间窗挡住
  const throttled = !envFile && file === lastFile;
  if (!throttled || now - lastStatAt >= STAT_TTL_MS) {
    lastStatAt = now;
    try { s = statSync(file).mtimeMs; } catch { s = -1; }
  }
  if (s === -2 && snap && file === lastFile) return snap;
  // 2026-12-07(Gemini 4 Neon): 补 file === lastFile 校验
  if (s >= 0 && s === stamp && snap && file === lastFile) return snap;
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    snap = j && typeof j === "object" ? j : {};
    stamp = s;
    lastFile = file;
  } catch {
    // 可吞:配置缺失或损坏时退回空表, 由各消费方落自己的默认值
    snap = {};
    stamp = -1;
  }
  return snap;
}

export function gateSection(name) {
  const m = readGateModes();
  const v = m && typeof m[name] === "object" && m[name] ? m[name] : {};
  return v;
}
