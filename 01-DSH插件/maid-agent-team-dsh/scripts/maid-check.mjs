#!/usr/bin/env node
/**
 * maid-check.mjs —— 收口前强制跑分闸(G-136 H3)
 * 做什么：收口前跑一次maid-lint，分数低于 --min直接退 1，并往台账追一行，收口才有据
 * 入口：node maid-check.mjs [--root <目录>] [--min 0.8] [--out <台账jsonl>] [--selftest]
 * 默认根：脚本所在的maid-agent-team-dsh仓根，不是cwd
 * 判据：正常跑输出MAID_CHECK: PASS/FAIL与score；--selftest用假分数验阈值两端，必须一绿一红
 * 变更：2026-11-01 建(三审G-136)；同日修：默认根改脚本所在仓、超时 64s→30s、超时/解析失败出FAIL读数不裸抛
 * 踩过：①ROOT取process.cwd() 时，从E:/Dev裸跑会扫全盘 64 秒超时，execFileSync直接ETIMEDOUT崩、退出 1 却没读数(闸默认不可用)
 * ②别把 --strict交给maid-lint——那样本脚本拿不到读数就没法记账；分数自己比，退出码自己给
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// 2026-12-02(Gemini 4 Neon):去硬编码盘符路径,改环境变量优先并回退相对路径,缺外置脚本明确降级
const HERE = dirname(realpathSync(fileURLToPath(import.meta.url)));
const REPO = dirname(HERE);
const LINT = process.env.MAID_LINT_SCRIPT || resolve(REPO, "..", "_scripts", "dsh", "maid-lint.mjs");
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const ROOT = argOf("--root", REPO);
const MIN = Number(argOf("--min", "0.8"));
const OUT = argOf("--out", process.env.MAID_CHECK_LEDGER || join(REPO, "..", "_logs", "maid-agent-team-dsh", "maid-check.jsonl"));
const TIMEOUT_MS = 30000;

function lint(root) {
  let out = "";
  try {
    out = execFileSync(process.execPath, [LINT, "--root", root, "--min", String(MIN)], { encoding: "utf8", timeout: TIMEOUT_MS });
  } catch (e) {
    const timedOut = !!(e && (e.killed || e.code === "ETIMEDOUT" || e.signal === "SIGTERM"));
    const rc = e && e.status != null ? e.status : "?";
    return { err: timedOut ? "maid-lint 超过 " + TIMEOUT_MS / 1000 + " 秒未返回（root=" + root + "，多半扫得太宽）"
                           : "maid-lint 退出码 " + rc + "（root=" + root + "）" };
  }
  const line = out.trim().split(String.fromCharCode(10)).find((x) => x.trim().startsWith("{"));
  if (!line) return { err: "maid-lint 没吐 JSON 读数（root=" + root + "）" };
  try { return JSON.parse(line); } catch (e) { return { err: "maid-lint 读数解析失败：" + String(e && e.message).slice(0, 80) }; }
}

function verdict(score, min) { return score >= min ? "PASS" : "FAIL"; }

function ledger(rec) {
  try {
    mkdirSync(dirname(OUT), { recursive: true });
    appendFileSync(OUT, JSON.stringify(rec) + String.fromCharCode(10), "utf8");
  } catch (e) { console.error("台账没写成：" + String(e && e.message).slice(0, 80)); }
}

if (argv.includes("--selftest")) {
  const a = verdict(0.81, 0.8);
  const b = verdict(0.79, 0.8);
  const ok = a === "PASS" && b === "FAIL";
  console.log("SELFTEST 0.81→" + a + "｜0.79→" + b);
  console.log("MAID_CHECK_SELFTEST: " + (ok ? "OK" : "RED"));
  process.exit(ok ? 0 : 1);
}

if (!existsSync(LINT)) {
  const reason = "外置脚本maid-lint.mjs不存在(路径=" + LINT + ",可用MAID_LINT_SCRIPT覆盖),本项降级跳过";
  ledger({ ts: new Date().toISOString(), root: ROOT, min: MIN, verdict: "SKIP", reason });
  console.log("MAID_CHECK: SKIP｜原因=" + reason);
  process.exit(0);
}

const r = lint(ROOT);
if (r.err) {
  ledger({ ts: new Date().toISOString(), root: ROOT, min: MIN, verdict: "FAIL", reason: r.err });
  console.log("MAID_CHECK: FAIL｜原因=" + r.err);
  process.exit(1);
}
const score = Number(r.score ?? 0);
const v = verdict(score, MIN);
ledger({ ts: new Date().toISOString(), root: ROOT, score, min: MIN, verdict: v, counts: r.counts || {} });
console.log("MAID_CHECK: " + v + "｜score=" + score + "｜min=" + MIN + "｜root=" + ROOT);
process.exit(v === "PASS" ? 0 : 1);