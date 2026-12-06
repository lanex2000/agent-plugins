#!/usr/bin/env node
/**
 * 做什么：固定测试清单的唯一执行入口：只按 fixed-checks.json 跑既有固定件，本件不加判据。
 * 入口：node _shared/core/fixed-checks.mjs [--list] [--only=<id,id>]
 * 判据：--list 打印清单；默认跑 defaultRun 项并逐条打印 [fixed:<id>] PASS/FAIL，任一 FAIL ⇒ exit 1；把某条 cmd 改坏后 --only 必须 exit 1。
 * 变更：2026-10-30 补五段头（行为未改）。
 * ⚠ 踩过：spawn 失败时 status=null，曾打出「rc=null」看不出所以然 ⇒ 已补 timeout 与失败分支（2026-10-28 复核 C 组）。
 */

// fixed-checks.mjs —— 固定测试清单的唯一执行入口（2026-10-28）
// 判据：--list 打印清单；默认跑 defaultRun=true 的项，逐条打印 [fixed:<id>] PASS/FAIL；任一条 FAIL 则本进程 exit 1。
//      反证：把任一条的 cmd 改成一个必然失败的路径，--only <id> 必须 exit 1(清单本身不含判据，只做编排)。
// 口径(大人令 2026-10-28)：**不许在这里加判据**。本件只按 fixed-checks.json 跑既有固定件；
//      新判据必须先写进清单并经大人批，再谈跑。批量改动一律末尾跑一次
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DSH = resolve(HERE, '..', '..');            // E:/Dev/DSH-Plugins
const AB = '<USERPROFILE>/.astrbot/data/plugins';  // AB 侧插件根(ab:acceptance 在 AB 侧文档仓)
const AB_DOC = process.env.AB_DOC || fileURLToPath(new URL(['..','..','..','Desktop','AB侧文档'].join('/'), import.meta.url));
const REG = JSON.parse(readFileSync(join(HERE, 'fixed-checks.json'), 'utf8'));

const arg = process.argv.slice(2);
const only = (arg.find((a) => a.startsWith('--only=')) || '').split('=')[1];
if (arg.includes('--list')) {
  for (const c of REG.checks) console.log(`${c.defaultRun ? '[默认]' : '[手动]'} ${c.id.padEnd(18)} ${c.what}`);
  process.exit(0);
}
const picked = REG.checks.filter((c) => (only ? only.split(',').includes(c.id) : c.defaultRun));
if (!picked.length) { console.error('[fixed] 没有选中任何项'); process.exit(2); }

const baseOf = (c) => c.repo === 'ab' ? (c.cwd === '.' ? AB : join(AB_DOC, c.cwd)) : (c.cwd === '.' ? DSH : join(DSH, c.cwd));
const rows = [];
for (const c of picked) {
  const t0 = Date.now();
  // 2026-10-28 复核 C 组补：①给每条 timeout(卡死不许拖住整批)②处理 spawn 失败(命令缺失时 status 是 null，
  //   原来会打出「rc=null」看不出所以然)
  const TIMEOUT_MS = Number(c.timeoutMs) > 0 ? Number(c.timeoutMs) : 120000;
  const r = spawnSync(c.cmd[0], c.cmd.slice(1), { cwd: baseOf(c), encoding: 'utf8', timeout: TIMEOUT_MS });
  const dt = ((Date.now() - t0) / 1000).toFixed(1);
  const spawnErr = r.error ? String(r.error.code || r.error.message) : null;
  const ok = !spawnErr && r.status === 0;
  const rcText = r.error ? 'spawn-error(' + spawnErr + ')' : (r.signal ? 'signal(' + r.signal + ')' : String(r.status));
  rows.push({ id: c.id, ok, rc: r.status, dt });
  console.log(`[fixed:${c.id}] ${ok ? 'PASS' : 'FAIL'} rc=${rcText} ${dt}s`);
  if (!ok) {
    const tail = (r.stderr || r.stdout || '').trim().split('\n').slice(-4).join('\n  ');
    if (tail) console.log('  ' + tail);
  }
}
const bad = rows.filter((r) => !r.ok);
console.log(`\n[fixed] ${rows.length - bad.length}/${rows.length} PASS`);
process.exit(bad.length ? 1 : 0);
