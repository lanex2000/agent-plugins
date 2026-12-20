#!/usr/bin/env node
/**
 * 做什么: 只读漂移检查——对比Antigravity侧content.mjs/core.mjs关键函数与DSH正本是否同源(供verify-agy-plugins.mjs调用)
 * 入口: node scripts/sync-check-dsh.mjs --check (退出码0=无漂移,1=有漂移)
 * 判据: 无漂移时全部PASS且exit 0;任一文件/函数缺失或不一致打印FAIL且exit 1
 * 变更: 2026-12-14架构升级新建;2026-12-17 P0-9:默认优先同仓SIBLING_DSH_ROOT,仅显式指定DSH_EVERYTHING_ROOT时覆盖
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// === 路径常量与目标函数 ===
const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, "..", "server");
const WIN_DSH_ROOT = "E:/Dev/DSH-Plugins/dsh-toolbox/lib/everything";
const SIBLING_DSH_ROOT = join(HERE, "..", "..", "..", "01-DSH插件", "dsh-toolbox", "lib", "everything");
const DSH_ROOT = process.env.DSH_EVERYTHING_ROOT || (existsSync(SIBLING_DSH_ROOT) ? SIBLING_DSH_ROOT : WIN_DSH_ROOT);
const DSH_CONTENT = process.env.DSH_EVERYTHING_CONTENT || join(DSH_ROOT, "content.js");
const DSH_INDEX = process.env.DSH_EVERYTHING_INDEX || join(DSH_ROOT, "index.js");
const KEY_FUNCTIONS = ["buildArgs", "decode", "parseRows", "formatRows", "normalizeQueries"];

// === 文本归一与函数提取 ===
function normalizeNewlines(s) {
  return String(s || "").replace(/\r\n?/g, "\n");
}

function stripLeadingHeader(s) {
  return normalizeNewlines(s).replace(/^\s*\/\*\*[\s\S]*?\*\/\s*/, "").trim();
}

function extractTopFunction(source, name) {
  const lines = normalizeNewlines(source).split("\n");
  const startRe = new RegExp("^(?:export\\s+)?(?:async\\s+)?function\\s+" + name + "\\s*\\(");
  const start = lines.findIndex((l) => startRe.test(l));
  if (start < 0) return null;
  let end = start;
  while (end < lines.length && lines[end].trimEnd() !== "}") end += 1;
  if (end >= lines.length) return null;
  const out = lines.slice(start, end + 1).join("\n");
  return out.replace(/^export\s+/, "").trim();
}

function firstDiff(a, b) {
  const la = String(a || "").split("\n");
  const lb = String(b || "").split("\n");
  const n = Math.max(la.length, lb.length);
  for (let i = 0; i < n; i += 1) {
    if (la[i] !== lb[i]) return { line: i + 1, ours: String(la[i] ?? "<缺>").slice(0, 120), dsh: String(lb[i] ?? "<缺>").slice(0, 120) };
  }
  return null;
}

// === 漂移比对主入口 ===
function main() {
  const failures = [];
  const checks = [];
  const ourContentPath = join(SERVER, "content.mjs");
  const ourCorePath = join(SERVER, "core.mjs");
  if (!existsSync(DSH_CONTENT) || !existsSync(DSH_INDEX)) {
    console.log(`FAIL DSH_SOURCE_MISSING content=${existsSync(DSH_CONTENT)} index=${existsSync(DSH_INDEX)} root=${DSH_ROOT}`);
    return 1;
  }
  const ourContent = readFileSync(ourContentPath, "utf8");
  const dshContent = readFileSync(DSH_CONTENT, "utf8");
  const ca = stripLeadingHeader(ourContent);
  const cb = stripLeadingHeader(dshContent);
  if (ca === cb) checks.push("PASS content.mjs == DSH content.js");
  else {
    const d = firstDiff(ca, cb);
    failures.push(`FAIL content.mjs drifted at line ${d?.line}: ours=${JSON.stringify(d?.ours)} dsh=${JSON.stringify(d?.dsh)}`);
  }
  const ourCore = readFileSync(ourCorePath, "utf8");
  const dshIndex = readFileSync(DSH_INDEX, "utf8");
  for (const name of KEY_FUNCTIONS) {
    const a = extractTopFunction(ourCore, name);
    const b = extractTopFunction(dshIndex, name);
    if (!a) { failures.push(`FAIL core.mjs missing function ${name}`); continue; }
    if (!b) { failures.push(`FAIL DSH index.js missing function ${name}`); continue; }
    if (a === b) checks.push(`PASS core.mjs ${name} == DSH`);
    else {
      const d = firstDiff(a, b);
      failures.push(`FAIL core.mjs ${name} drifted at line ${d?.line}: ours=${JSON.stringify(d?.ours)} dsh=${JSON.stringify(d?.dsh)}`);
    }
  }
  for (const line of checks) console.log(line);
  for (const line of failures) console.log(line);
  console.log(`SYNC_CHECK: ${checks.length}/${checks.length + failures.length} matched`);
  return failures.length === 0 ? 0 : 1;
}

const argv = process.argv.slice(2);
if (!argv.includes("--check")) {
  console.log("用法: node scripts/sync-check-dsh.mjs --check");
  process.exit(2);
}
process.exit(main());
