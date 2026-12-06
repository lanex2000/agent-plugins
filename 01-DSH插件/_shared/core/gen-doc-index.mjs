#!/usr/bin/env node
// scan-guard:allow 本件是文档索引生成器，按--root逐层读目录是其本职；找件不走这里
/**
 * 做什么：扫一棵文档树，生成或校验「盘面清单」段，默认写进 <root>/00-现状-文档索引.md
 * 入口：node gen-doc-index.mjs [--check|--write] [--root <dir>] [--index <文件名>]
 * 判据：先跑--write再跑--check，退出码0为过；盘上多一件而索引没刷新则退出码1，能红
 * 变更：2026-11-01 task-38 05-147/05-148 从归档件取回，改成可指定根
 * ⚠ 踩过：原版root写死成脚本上一级，树一搬就报ENOENT，05-148那条「--check跑不起来」就是它
 * scan-guard:allow 本件就是逐层读目录的生成器：按--root出盘面清单，不承担找件（找件走dsh_find）
 */
import fs from 'node:fs';
import path from 'node:path';

const BEG = '<!-- doc-index:begin -->';
const END = '<!-- doc-index:end -->';

function argOf(name, dflt) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

const root = path.resolve(argOf('--root', process.cwd()));
const idxName = argOf('--index', '00-现状-文档索引.md');
const idxPath = path.join(root, idxName);
const mode = process.argv.includes('--write') ? 'write' : 'check';

function walk(d, acc = []) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules' || e.name === '_logs') continue;
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p, acc);
    else acc.push(path.relative(root, p).replace(/\\/g, '/'));
  }
  return acc;
}

const files = walk(root).filter((f) => f !== idxName).sort();
const body =
  BEG +
  '\n| 文件（扫盘生成） |\n| --- |\n' +
  files.map((f) => '| `' + f + '` |').join('\n') +
  '\n' +
  END;

if (mode === 'write') {
  const cur = fs.existsSync(idxPath) ? fs.readFileSync(idxPath, 'utf8') : '';
  const next = cur.includes(BEG)
    ? cur.slice(0, cur.indexOf(BEG)) + body + cur.slice(cur.indexOf(END) + END.length)
    : cur.trimEnd() + (cur.trim() ? '\n\n' : '') + body + '\n';
  fs.writeFileSync(idxPath, next, 'utf8');
  console.log('doc-index: 写入 ' + files.length + ' 行 → ' + idxPath);
  process.exit(0);
}

if (!fs.existsSync(idxPath)) {
  console.error('doc-index: 缺索引文件 ' + idxPath + '（先跑 --write）');
  process.exit(1);
}
const cur = fs.readFileSync(idxPath, 'utf8');
const listed = cur.includes(BEG)
  ? (cur.slice(cur.indexOf(BEG), cur.indexOf(END)).match(/^\| `/gm) || []).length
  : 0;
console.log('doc-index: 盘上 ' + files.length + '，表内 ' + listed + '（根 ' + root + '）');
process.exit(listed === files.length ? 0 : 1);
