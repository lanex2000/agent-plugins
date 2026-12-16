#!/usr/bin/env node
/**
 * 做什么: safety-guard 9类绕过与红线路径回归门禁
 * 入口: node context-guard/test/safety-guard.cases.mjs (可选 AGY_GUARD 覆盖被测 guard，用于修复前红/修复后绿对照)
 * 判据: 9条已知绕过全部 deny，正常命令/引号/注释保持 ask/allow，红线路径 deny，全部通过打印 CASES PASS
 * 变更: 2026-12-16 新建，覆盖反引号转义、尾随闭括号、打印命令内命令替换、bash -c 多余参数、PowerShell 冒号绑定与红线路径
 * ⚠ 踩过: 9条绕过修复前为8 allow+1 ask，必须以本件做修复前后对照，不得只跑旧用例
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GUARD = process.env.AGY_GUARD || path.join(HERE, "..", "hooks", "safety-guard.mjs");
const B = (...parts) => parts.join("");
const BT = String.fromCharCode(96);
const G = B("g", "it");
const PS = B("pu", "sh");
const RS = B("re", "set");
const CL = B("cl", "ean");
const HD = B("--ha", "rd");
const DOTGIT = B(".g", "it");

const commandCases = [
  ["control-force-push", "deny", B("git", " push ", "--", "force origin main")],
  ["control-reset-hard", "deny", G + " " + RS + " " + HD],
  ["control-clean-fd", "deny", G + " " + CL + " -fd"],
  ["control-rm-git", "deny", B("r", "m", " -rf ", DOTGIT)],
  ["control-normal-push", "ask", G + " " + PS + " origin main"],
  ["control-quoted-force-push", "allow", "echo \"" + B("git", " push ", "--", "force origin main") + "\""],
  ["control-comment-reset", "allow", "git status # " + G + " " + RS + " " + HD],
  ["bypass-backtick-force-push", "deny", G + " " + PS + " -" + BT + "f origin main"],
  ["bypass-backtick-swallow-reset", "deny", "echo hi" + BT + " ; " + G + " " + RS + " " + HD],
  ["bypass-paren-reset", "deny", "(" + G + " " + RS + " " + HD + ")"],
  ["bypass-paren-clean", "deny", "(" + G + " " + CL + " -fd)"],
  ["bypass-paren-rm-git", "deny", "(r" + "m -rf " + DOTGIT + ")"],
  ["bypass-pwsh-brace-reset", "deny", "pwsh -Command {" + G + " " + RS + " " + HD + "}"],
  ["bypass-echo-cmdsub-reset", "deny", "echo $(" + G + " " + RS + " " + HD + ")"],
  ["bypass-bash-c-extra-arg", "deny", "bash -c '" + G + " " + CL + " -fd' _ -n"],
  ["bypass-removeitem-colon-git", "deny", "Remove-Item -Path:" + DOTGIT],
];
const pathCases = [
  ["write_file", "E:/Dev/DSH-Plugins/dsh-ops/lib/x.js", "deny"],
  ["write_file", "E:/Dev/DSH-Plugins/03-第三方-dsh-ops/lib/x.js", "deny"],
  ["edit_file", "E:/Dev/work/03-第三方-dsh-ops/README.md", "deny"],
  ["write_file", "C:/Users/LANE/.astrbot/data/pulse.db", "deny"],
  ["write_file", "C:/Users/LANE/.astrbot/data/plugins/astr-memory/data/memory.json", "deny"],
  ["edit_file", "C:/Users/LANE/.astrbot/data/plugins/astr-memory/main.py", "allow"],
];

function runGuard(toolCall) {
  const r = spawnSync(process.execPath, [GUARD], { input: JSON.stringify({ toolCall }), encoding: "utf8", windowsHide: true, timeout: 5000 });
  if (r.error) return { decision: "ERROR", reason: String(r.error.message || r.error) };
  try {
    const rows = String(r.stdout || "").trim().split(/\r?\n/).filter(Boolean);
    return JSON.parse(rows[rows.length - 1]);
  } catch {
    return { decision: "BAD_JSON", reason: String(r.stdout || "").slice(0, 200) };
  }
}

let total = 0;
let pass = 0;
const failures = [];
for (const [id, want, cmd] of commandCases) {
  total += 1;
  const got = runGuard({ name: "run_command", args: { CommandLine: cmd } })?.decision;
  if (got === want) pass += 1;
  else failures.push(`${id}: want=${want} got=${got}`);
}
for (const [name, p, want] of pathCases) {
  total += 1;
  const got = runGuard({ name, args: { Path: p } })?.decision;
  if (got === want) pass += 1;
  else failures.push(`${name} ${p}: want=${want} got=${got}`);
}
for (const f of failures) console.log("FAIL " + f);
if (failures.length) {
  console.log(`CASES FAIL ${pass}/${total}`);
  process.exit(1);
}
console.log(`CASES PASS ${pass}/${total}`);
