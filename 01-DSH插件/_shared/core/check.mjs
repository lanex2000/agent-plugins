#!/usr/bin/env node
/**
 * 做什么：三层闸的统一入口——快闸（<3s，供 pre-commit/随手跑）／慢闸（按批跑全部固定件）／重启闸（跑不到就标「未验」）
 * 入口：node _shared/core/check.mjs [--fast|--slow|--restart]；缺省＝--fast
 * 判据：①--fast 八条静态件全 PASS 且整批 <3s（实测 1.6s）；②拆掉任一快闸件 → exit 1；
 *       ③--restart 在无新一轮重启记录时打 [未验] 并 exit 2（未验 ≠ 失败，不许混成 PASS）
 * 变更：2026-11-01 建（执行-2 08-287）：原先三层各有件、无统一入口；命名用 check.mjs 而非 check.sh——本机 bash 不在 PATH，.sh 跑不起来
 * ⚠ 踩过：退出码要分三档：0 通过／1 失败／2 未验。把「未验」混进 0 就是假绿，混进 1 会让真失败淹在噪声里
 */
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const arg = process.argv.slice(2).find((a) => a.startsWith('--')) || '--fast';

/** 快闸只收实测 ≤0.3s 的纯静态件（2026-11-01 逐条计时） */
// 2026-12-02(Gemini 4 Neon):更新旧名stream:selfcheck为toolbox:selfcheck
const FAST = ['maid:inject', 'maid:ledger', 'sister:persona', 'sister:chain', 'toolbox:selfcheck', 'shared:no-desktop-abs', 'shared:exception-due', 'shared:watcher'];

const runNode = (script, args) => spawnSync(process.execPath, [script, ...args], { cwd: HERE, encoding: 'utf8', timeout: 300000 });

let rc;
let out;
const t0 = Date.now();
if (arg === '--restart') {
  const r = runNode('post-restart-check.mjs', []);
  out = (r.stdout || '') + (r.stderr || '');
  rc = r.status;
  if (rc !== 0) {
    console.log('[check] [未验] 重启闸未过：' + (out.trim().split('\n').filter(Boolean).slice(-3).join(' | ') || '无输出'));
    console.log('[check] 先把宿主重启一轮，再跑 node _shared/core/check.mjs --restart');
    process.exit(2);
  }
} else {
  const args = arg === '--slow' ? [] : ['--only=' + FAST.join(',')];
  const r = runNode('fixed-checks.mjs', args);
  out = (r.stdout || '') + (r.stderr || '');
  rc = r.status;
}
const dt = ((Date.now() - t0) / 1000).toFixed(1);
process.stdout.write(out);
console.log('[check] ' + arg + ' rc=' + rc + ' ' + dt + 's');
process.exit(rc);
