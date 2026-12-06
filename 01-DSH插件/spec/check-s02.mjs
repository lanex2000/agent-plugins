#!/usr/bin/env node
/** 做什么：S-02 判据——技能目录内不许有 bin/ 与生成物 *.json
 *  入口：node spec/check-s02.mjs [待检目录]
 *  判据：rc=0 干净；rc=1 有违规。默认扫四插件的 skills/*；给目录时只扫该目录（反例用）
 *  变更：2026-11-02 07-231 新建（裁决记录第 3 行，取 A）
 *  变更：2026-11-29(deepseek) 包名单换现役
 */
import { readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// 2026-11-29(deepseek): 旧四包名单已退役，现役只有 maid-agent-team-dsh 带 skills 目录
const PLUGINS = ['maid-agent-team-dsh'];
const arg = process.argv[2];
const targets = arg ? [arg] : PLUGINS.map((p) => join(ROOT, p, 'skills')).filter((d) => existsSync(d));

function walk(dir, out) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out); else out.push(p);
  }
}
const bad = [];
for (const base of targets) {
  for (const name of readdirSync(base)) {
    const dir = join(base, name);
    if (!statSync(dir).isDirectory()) continue;
    if (existsSync(join(dir, 'bin'))) bad.push(relative(ROOT, dir) + '：有 bin/');
    const files = [];
    walk(dir, files);
    for (const f of files) if (f.endsWith('.json')) bad.push(relative(ROOT, f) + '：生成物 json');
  }
}
for (const b of bad) console.log('RED ' + b);
console.log('S-02 ' + (bad.length ? 'FAIL ' + bad.length : 'PASS') + ' 扫描 ' + targets.length + ' 个根');
process.exit(bad.length ? 1 : 0);
