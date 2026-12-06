#!/usr/bin/env node
/**
 * 做什么：例外到期日检查（P-009）：每条例外必须带 due=YYYY-MM-DD 且不早于今天。
 * 入口：node _shared/core/check-exception-due.mjs [--file <exceptions.json>]（缺省读同目录 exceptions.json）。
 * 判据：全过 rc=0 并打印「N 条，红 0」；造一条过期 rc=1；文件读不了/JSON 坏 rc=2。
 * 变更：2026-10-30 补五段头（行为未改）。
 * ⚠ 踩过：文件读不了必须以 rc=2 报出，别当成「0 条」静默放过。
 */

// 例外到期日检查（P-009）：每条例外必须带 due=YYYY-MM-DD 且 >= 今天。
// 用法：node check-exception-due.mjs [--file <exceptions.json>]
// 退出码：0=全过；1=有缺 due 或过期；2=文件读不了/格式不对
// 判据：node check-exception-due.mjs → 打印「N 条，红 0」rc=0；造一条过期(--file exc-past.json)→ rc=1。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const i = process.argv.indexOf('--file');
const file = i > -1 ? process.argv[i + 1] : path.join(here, 'exceptions.json');
let doc;
try { doc = JSON.parse(fs.readFileSync(file, "utf8")); }
catch (e) { console.error("exception-due: 读不了 " + file + "：" + e.message); process.exit(2); }
const list = Array.isArray(doc.exceptions) ? doc.exceptions : [];
const today = new Date().toISOString().slice(0, 10);
let bad = 0;
for (const it of list) {
  const id = it.id || "(no-id)";
  const due = it.due;
  if (!due || !/^\d{4}-\d{2}-\d{2}$/.test(due)) { console.log("FAIL " + id + " 缺到期日"); bad++; continue; }
  if (due < today) { console.log("FAIL " + id + " 已于 " + due + " 过期"); bad++; continue; }
  console.log("ok   " + id + " due " + due);
}
console.log("exception-due: " + list.length + " 条，红 " + bad + " 条（today " + today + "）");
process.exit(bad === 0 ? 0 : 1);
