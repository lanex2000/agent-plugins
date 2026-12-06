#!/usr/bin/env node
/**
 * 做什么：watcher 存活自检（P-029）：写临时文件后 2s 内收到 fs.watch 事件即绿，最多重试 3 次。
 * 入口：node _shared/core/check-watcher.mjs
 * 判据：watcher 正常 rc=0；watcher 改名或删掉 rc=1。
 * 变更：2026-10-30 补五段头（行为未改）。
 * ⚠ 踩过：（无）
 */

// 判据：node check-watcher.mjs → watcher 自检 rc=0；把 watcher 改名或删 → rc=1。
// watcher 存活自检(P-029)：写临时文件后 2s 内收到 fs.watch 事件即绿；重试 3 次。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "watcher-check-"));
let ok = false;
for (let i = 1; i <= 3 && !ok; i++) {
  ok = await new Promise((resolve) => {
    let done = false;
    const w = fs.watch(dir, () => { if (!done) { done = true; clearTimeout(t); w.close(); resolve(true); } });
    const t = setTimeout(() => { if (!done) { done = true; w.close(); resolve(false); } }, 2000);
    fs.writeFileSync(path.join(dir, "probe-" + i + ".tmp"), String(Date.now()));
  });
  if (!ok) console.log("retry " + i);
}
fs.rmSync(dir, { recursive: true, force: true });
console.log("watcher " + (ok ? "ok" : "DEAD"));
process.exit(ok ? 0 : 1);
