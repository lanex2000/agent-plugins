#!/usr/bin/env node
/**
 * 做什么：禁止写死 Desktop 绝对路径（P-078）；白名单逐行放 desktop-abs-baseline.txt。
 * 入口：node _shared/core/check-no-desktop-abs.mjs
 * 判据：无越界 rc=0；人为造一条越界 rc=1（打印 + 行）。
 * 变更：2026-10-30 补五段头（行为未改）。
 * ⚠ 踩过：grep 无命中会非零退出并抛异常 ⇒ 必须取 e.stdout 当空结果，否则把「干净」判成崩溃。
 */

// 判据：node check-no-desktop-abs.mjs → 无越界 rc=0；人为造一条越界 → rc=1。
// 禁止写死 Desktop 绝对路径(P-078)。白名单行放 desktop-abs-baseline.txt(每行一个 相对路径:行号)。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
let out = "";
try { out = execFileSync("grep", ["-rn", "Desktop/", "--include=*.js", "--include=*.mjs", "--exclude=check-no-desktop-abs.mjs", "--exclude=desktop-abs-baseline.txt", ".", ], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }); } catch (e) { out = e.stdout || ""; }
const lines = out.split("\n").filter(Boolean);
const baseFile = path.join(here, "desktop-abs-baseline.txt");
const base = fs.existsSync(baseFile) ? fs.readFileSync(baseFile, "utf8").split("\n").filter(Boolean) : [];
const fresh = lines.filter((l) => !base.some((b) => l.includes(b)));
console.log("no-desktop-abs: 命中 " + lines.length + "，基线 " + base.length + "，新增 " + fresh.length);
for (const l of fresh.slice(0, 20)) console.log("  + " + l);
process.exit(fresh.length === 0 ? 0 : 1);
