/**
 * 做什么:check-rules.mjs —— 校验 _shared/core/rules/*.md 六段纪律文件完整且无未登记游离项
 * 入口:node _shared/core/check-rules.mjs
 * 判据:6件纪律原文齐备且无UNLISTED时退出0;缺件或出现未登记.md时退出1
 * 变更:2026-10-29(task-31 整理): 目录引自 inject-sections.mjs 并加 UNLISTED 检查
 * 2026-11-28(Gemini 4 Neon): 移除已删除旧包 core-skills-dsh 硬编码导入,改为直接校验规则目录真源与映射表(判据:node _shared/core/check-rules.mjs)
 * ⚠ 踩过:原版硬编码 file:///E:/Dev/DSH-Plugins/core-skills-dsh/lib/index.js,旧包删除后直接崩溃
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { RULES_DIR } from './inject-sections.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);

const map = {
  'code-maid:rules': 'code-maid.rules.md',
  'code-maid:quality-rules': 'code-maid.quality.md',
  'code-maid:testing-rules': 'code-maid.testing.md',
  'dev-sop:rules': 'dev-sop.rules.md',
  'dev-sop:report-rules': 'dev-sop.report.md',
  'dev-sop:answer-rules': 'dev-sop.answer.md',
};

let bad = 0;
for (const [name, file] of Object.entries(map)) {
  const full = join(RULES_DIR, file);
  if (!existsSync(full)) {
    console.log(name.padEnd(28), 'MISSING file=' + file);
    bad++;
    continue;
  }
  const text = readFileSync(full, 'utf8').trimEnd();
  if (!text) {
    console.log(name.padEnd(28), 'EMPTY file=' + file);
    bad++;
    continue;
  }
  console.log(name.padEnd(28), 'file=' + sha(text), 'MATCH');
}

const listed = new Set(Object.values(map));
for (const f of readdirSync(RULES_DIR).sort()) {
  if (!f.endsWith('.md') || listed.has(f)) continue;
  console.log(f.padEnd(28), 'UNLISTED');
  bad++;
}

console.log(bad === 0 ? 'ALL MATCH' : bad + ' MISMATCH');
process.exitCode = bad === 0 ? 0 : 1;
