#!/usr/bin/env node
/**
 * 做什么:git commit-msg钩子——强制 ①首行type(scope): 摘要 ②正文有「判据:」行。
 * 用法:由 .git/hooks/commit-msg调用，参数 1 是提交信息文件路径。
 * 判据:缺任一 → 退出码 1 并打印怎么改；红＝node --check失败或状态机断言不符
 * 入口:git commit-msg钩子:参数 1＝提交信息文件路径(由 .git/hooks/commit-msg调用)。
 * 变更:2026-10-30 补「入口」「变更」「⚠ 踩过」(行为未改)。
 * ⚠ 踩过:首行type(scope) 与正文「判据:」缺任一即rc=1；放宽等于闸静默消失。
 */
import { readFileSync } from 'node:fs';
const file = process.argv[2];
if (!file) { process.stderr.write('commitmsg: 需要提交信息文件路径\n'); process.exit(1); }
const msg = readFileSync(file, 'utf8');
const first = (msg.split('\n')[0] || '').trim();
// 2026-11-30(修):scope放行/与!,原来fix(core/kernel)与feat(core)!这类一律被拒
const typeRe = /^(feat|fix|docs|refactor|chore|test|perf|build|ci|style|revert)\([\w./-][-\w./]*\)!?: .+/;
const problems = [];
if (!typeRe.test(first)) problems.push('首行必须形如 fix(tools): 摘要（type 用 feat/fix/docs/refactor/chore/test/perf/build/ci/style/revert）');
// 2026-11-30(修):「# 判据:」注释行与空判据都放过了,改成必须行首判据且冒号后有内容
if (!/^\s*判据[：:]\s*\S/m.test(msg)) problems.push('正文必须有一行「判据：<命令或静态读法 + 读数>」');
if (problems.length) {
  process.stderr.write('maid-flow: 提交信息不合规\n');
  for (const p of problems) process.stderr.write('  - ' + p + '\n');
  process.exit(1);
}
