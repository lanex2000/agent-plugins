#!/usr/bin/env node
/**
 * 做什么:budget-report.mjs —— 读当日 budget-<yyyymmdd>.jsonl 出四组水位读数(只读;p50/p90 最近秩法,cacheRead/prompt 总量相除)
 * 入口:summarize；CLI: node scripts/budget-report.mjs [--date YYYYMMDD | --file <path>] [--json] [--assert] [--max-first N]
 * 判据:node --check 本文件；空文件出 0 不出 NaN；--file 不存在退出码 2；--assert 超阈值或 cache 比值 <0.8 退出码 1
 * 变更:2026-10-28 补五段头；2026-12-01(Gemini 4 Neon) 去硬编码盘符路径改 env > ../_logs；2026-12-02(Gemini 4 Neon) 循环求 maxDelta；2026-12-20 增 --assert/--max-first
 * ⚠ 踩过:file:// + 反斜杠替换在 Windows 下对不上,主入口改用 pathToFileURL 比较
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// 2026-12-01(Gemini 4 Neon):按环境变量>相对包根../_logs推导,避免硬编码盘符
const HERE = dirname(fileURLToPath(import.meta.url));
const LOG_DIR = process.env.DSH_BUDGET_LOG_DIR || join(HERE, "..", "..", "_logs");
const arg = (a, k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : null; };
const dayStamp = (d = new Date()) => { const p = (n) => String(n).padStart(2, "0"); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`; };
const rank = (s, p) => (s.length ? s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))] : 0);

export function summarize(rows) {
  const prompts = rows.map((r) => Number(r.prompt) || 0);
  const sorted = [...prompts].sort((a, b) => a - b);
  const sumP = prompts.reduce((a, b) => a + b, 0);
  const sumC = rows.reduce((a, r) => a + (Number(r.cacheRead) || 0), 0);
  const comps = rows.map((r) => Number(r.completion) || 0);
  const deltas = prompts.slice(1).map((v, i) => v - prompts[i]);
  // 2026-12-02(Gemini 4 Neon):改循环求最大值防大数组spread栈溢出
  let maxDelta = 0;
  if (deltas.length) {
    maxDelta = deltas[0];
    for (let i = 1; i < deltas.length; i += 1) {
      if (deltas[i] > maxDelta) maxDelta = deltas[i];
    }
  }
  return {
    calls: rows.length,
    prompt: { first: prompts.length ? prompts[0] : 0, p50: rank(sorted, 0.5), p90: rank(sorted, 0.9), max: sorted.at(-1) ?? 0 },
    cache: { sum: sumC, ratio: sumP > 0 ? Number((sumC / sumP).toFixed(4)) : 0 },
    completion: { mean: comps.length ? Number((comps.reduce((a, b) => a + b, 0) / comps.length).toFixed(2)) : 0 },
    delta: {
      n: deltas.length,
      up: deltas.filter((d) => d > 0).length,
      mean: deltas.length ? Number((deltas.reduce((a, b) => a + b, 0) / deltas.length).toFixed(2)) : 0,
      max: maxDelta,
      last: deltas.length ? deltas.at(-1) : 0,
    },
  };
}

function main(argv) {
  const file = arg(argv, "--file") || join(LOG_DIR, `budget-${arg(argv, "--date") || dayStamp()}.jsonl`);
  if (!existsSync(file)) { console.error("没有这个日志文件：" + file); return 2; }
  const rows = [];
  let skippedLines = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const s = line.trim(); if (!s) continue;
    try { rows.push(JSON.parse(s)); } catch { skippedLines += 1; }
  }
  const s = summarize(rows);
  // 2026-12-20: --assert 预算断言(首轮 prompt.first 超阈值或 cache 比值异常返回非 0)
  const assertOn = argv.includes("--assert");
  const maxFirstIdx = argv.indexOf("--max-first");
  const maxFirst = maxFirstIdx >= 0 ? Number(argv[maxFirstIdx + 1]) : 0;
  if (maxFirstIdx >= 0 && (!Number.isFinite(maxFirst) || maxFirst < 0)) {
    console.error("非法的 --max-first 值：" + argv[maxFirstIdx + 1]);
    return 2;
  }
  const assertFail = assertOn && ((maxFirst > 0 && s.prompt.first > maxFirst) || (s.calls > 0 && s.cache.ratio < 0.8))
  if (argv.includes("--json")) { console.log(JSON.stringify(assertOn ? { ...s, skippedLines, assert: { ok: !assertFail, maxFirst } } : { ...s, skippedLines }, null, 2)); return assertFail ? 1 : 0; }
  console.log("文件：" + file);
  console.log(`① 调用次数：${s.calls}${skippedLines > 0 ? `（跳过坏行 ${skippedLines}）` : ""}`);
  console.log(`② prompt：first=${s.prompt.first}  p50=${s.prompt.p50}  p90=${s.prompt.p90}  max=${s.prompt.max}`);
  console.log(`③ cacheRead/prompt：${s.cache.ratio}（cache 合计 ${s.cache.sum}）`);
  console.log(`④ completion 均值：${s.completion.mean}｜delta：涨 ${s.delta.up}/${s.delta.n}  均值 ${s.delta.mean}  最大 ${s.delta.max}  末次 ${s.delta.last}`);
  if (assertOn && assertFail) { console.log('ASSERT FAIL: prompt.first=' + s.prompt.first + ' 或 cache.ratio=' + s.cache.ratio); return 1; }
  return 0;
}

// ⚠ 2026-10-27 实测：file:// + 反斜杠替换在Windows下对不上(真值是file:///E:/…)，
// 守卫不成立 ⇒ 脚本静默什么都不做；改用pathToFileURL比较
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
