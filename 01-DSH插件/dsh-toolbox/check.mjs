/**
 * 做什么：check.mjs —— dsh-toolbox无副作用自检: 对lib下全部js/mjs跑node --check并汇总
 * 入口：(node) check.mjs
 * 判据：全过退出0并打印PASS汇总; 任一语法错退出1并列文件名与stderr
 * 变更：2026-11-04 新建(task-5): 补无副作用check入口
 * ⚠ 踩过：(无)
 */
import { opendirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const LIB = fileURLToPath(new URL('./lib/', import.meta.url));

function walk(dir, out) {
  const d = opendirSync(dir);
  try {
    let e;
    while ((e = d.readSync())) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p, out);
      else if (/\.(js|mjs)$/.test(e.name)) out.push(p);
    }
  } finally { d.closeSync(); }
  return out;
}

const files = walk(LIB, []).sort();
let failed = 0;
for (const f of files) {
  const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  if (r.status !== 0) { failed += 1; console.log('FAIL ' + f + '\n' + String(r.stderr || '').trim()); }
}
// 2026-11-29:语法过不等于能加载——对exports里的js子路径做真实import，堵住改名漏改引用的盲区
const pk = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const entries = Object.entries(pk.exports || {}).filter(([, v]) => typeof v === 'string' && /\.(js|mjs)$/.test(v));
for (const [k, v] of entries) {
  try {
    await import(new URL(v, import.meta.url).href);
    console.log('PASS import ' + k + ' -> ' + v);
  } catch (e) {
    failed += 1;
    console.log('FAIL import ' + k + ' -> ' + v + '\n' + String((e && e.message) || e));
  }
}
console.log((failed ? 'FAIL' : 'PASS') + ' files=' + files.length + ' failed=' + failed);
process.exit(failed ? 1 : 0);
