/**
 * 做什么:test/everything.cases.mjs —— dsh_find的纯函数与内容检索探针
 * 入口:node test/everything.cases.mjs
 * 判据:末行CASES PASS且退出码0
 * 变更:2026-12-03 新建(搜索闸白名单化配套):覆盖buildArgs上限/参数注入、renderRows、lineMatches、searchContent四类
 * 2026-12-02(Gemini 4 Neon): 清理spaceCJK空格并改用mkdtempSync临时目录防非Windows遗留空目录(DSH-P0-1)
 * 2026-12-03(Gemini 4 Neon): 增补paths多目录数组、不拆分号路径与多目录去重扫描断言
 * ⚠ 踩过:样本目录必须自建自清,别落进仓
 */
import { buildArgs, renderRows } from '../lib/everything/index.js';
import { searchContent, lineMatches } from '../lib/everything/content.js';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let bad = 0;
function expect(label, got, want) {
  const ok = typeof want === 'boolean' ? Boolean(got) === want : got === want;
  if (!ok) { bad += 1; console.log('FAIL ' + label + ' 期望' + want + ' 实得' + got); }
  else console.log('PASS ' + label);
}

// buildArgs:上限、paths多目录与开关注入
expect('ARGS max上限裁到128', buildArgs({ query: 'x', max: 999 }).argv.includes('128'), true);
expect('ARGS max下限至少1', buildArgs({ query: 'x', max: 0 }).argv.includes('1'), true);
expect('ARGS path拒绝开关注入', (() => { try { buildArgs({ query: 'x', path: '-foo' }); return false; } catch { return true; } })(), true);
expect('ARGS paths拒绝开关注入', (() => { try { buildArgs({ query: 'x', paths: ['E:/Dev', '-evil'] }); return false; } catch { return true; } })(), true);
expect('ARGS query拒绝开关注入', (() => { try { buildArgs({ query: '-recurse x' }); return false; } catch { return true; } })(), true);
const multiArgs = buildArgs({ query: 'foo|bar', paths: ['E:/Dev/a', 'E:/Dev/b;c'] });
expect('ARGS paths保留多目录且不拆分号', multiArgs.paths.length === 2 && multiArgs.paths[1] === 'E:/Dev/b;c', true);

// renderRows
const rows = renderRows(JSON.stringify([{ filename: 'a.txt', size: 10 }, { filename: 'b.txt', size: 20 }]), 10);
expect('RENDER 计数', rows.count, 2);
expect('RENDER 行数', rows.lines.length, 2);
expect('RENDER 非JSON判负', renderRows('not json', 10).count, -1);

// lineMatches
expect('MATCH 定串不区分大小写', lineMatches('Hello NEEDLE', 'needle', true, false), true);
expect('MATCH 定串区分大小写', lineMatches('Hello NEEDLE', 'needle', true, true), false);
expect('MATCH 正则', lineMatches('abc123', '[0-9]+', false, false), true);
expect('MATCH 非法正则不抛', lineMatches('abc', '[', false, false), false);

// searchContent:path/paths必填
expect('CONTENT 缺path拒', searchContent({ content: 'x' }).reason, 'path-required');

// searchContent:临时目录与多目录paths实扫
const dir = mkdtempSync(join(tmpdir(), 'dsh-find-cases-'));
const dir2 = mkdtempSync(join(tmpdir(), 'dsh-find-cases2-'));
const semiDir = join(dir, 'sub;keep');
try {
  writeFileSync(join(dir, 'a.md'), 'needle here\nsecond line');
  writeFileSync(join(dir, 'b.ts'), 'NEEDLE upper');
  writeFileSync(join(dir, 'c.md'), 'nothing');
  mkdirSync(semiDir);
  writeFileSync(join(semiDir, 's.md'), 'semi_needle hit');
  writeFileSync(join(dir2, 'd.md'), 'needle in dir2');

  const r1 = searchContent({ path: dir, content: 'needle', max: 10 });
  expect('SCAN 找到条数', r1.ok && r1.count, 3);
  expect('SCAN 大小写敏感', searchContent({ path: dir, content: 'needle', caseSensitive: true, max: 10 }).count, 2);
  expect('SCAN ext过滤', searchContent({ path: dir, content: 'needle', ext: 'md', max: 10 }).count, 2);
  const r4 = searchContent({ path: dir, content: 'needle', max: 1, offset: 1 });
  expect('SCAN 翻页', r4.files.length, 1);
  expect('SCAN 有nextOffset', typeof r4.nextOffset, 'number');

  // paths多目录数组并查与去重
  const rMulti = searchContent({ paths: [dir, dir2, dir], content: 'needle', max: 10 });
  expect('SCAN paths多目录并查去重', rMulti.ok && rMulti.count, 4);
  // 含分号路径不拆分
  const rSemi = searchContent({ paths: [semiDir], content: 'semi_needle', max: 10 });
  expect('SCAN 含分号路径不拆分', rSemi.ok && rSemi.count, 1);
} finally {
  rmSync(dir, { recursive: true, force: true });
  rmSync(dir2, { recursive: true, force: true });
}

// 2026-12-07(Gemini 4 Neon): 非法正则立即返回 invalid-regex
{
  const badRe = searchContent({ path: process.cwd(), content: '[unclosed', literal: false });
  expect('SCAN 非法正则立即返回invalid-regex', badRe.ok === false && badRe.reason === 'invalid-regex', true);
}
console.log(bad === 0 ? 'CASES PASS' : 'CASES FAIL ' + bad);
process.exit(bad === 0 ? 0 : 1);
