/**
 * 做什么:test/everything.cases.mjs —— dsh_find的纯函数、结构化输出与批量检索探针
 * 入口:node test/everything.cases.mjs
 * 判据:末行CASES PASS且退出码0
 * 变更:2026-12-03 新建(搜索闸白名单化配套):覆盖buildArgs上限/参数注入、renderRows、lineMatches、searchContent四类
 * 2026-12-02(Gemini 4 Neon): 清理spaceCJK空格并改用mkdtempSync临时目录防非Windows遗留空目录(DSH-P0-1)
 * 2026-12-03(Gemini 4 Neon): 增补paths多目录数组、不拆分号路径与多目录去重扫描断言
 * 2026-12-12: 增补单条结构化files[]、内容模式files[](mtime/line/preview)、queries[]批量去重与上限保护测试
 * ⚠ 踩过:样本目录必须自建自清,别落进仓
 */
import { apply, buildArgs, renderRows, normalizeQueries, BATCH_QUERIES_MAX } from '../lib/everything/index.js';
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

// renderRows + 结构化files[]
const FILETIME_SAMPLE = '133700000000000000';
const rows = renderRows(JSON.stringify([
  { filename: 'a.txt', size: 10, date_modified: FILETIME_SAMPLE },
  { filename: 'b.txt', size: 0 },
]), 10);
expect('RENDER 计数', rows.count, 2);
expect('RENDER 行数', rows.lines.length, 2);
expect('RENDER 结构化files长度', Array.isArray(rows.files) && rows.files.length, 2);
expect('RENDER 结构化files含path/size/mtime', rows.files[0].path === 'a.txt' && rows.files[0].size === 10 && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(rows.files[0].mtime), true);
expect('RENDER 零字节size保留0', rows.files[1].size === 0 && rows.files[1].mtime === undefined, true);
expect('RENDER 非JSON判负', renderRows('not json', 10).count, -1);

// normalizeQueries: 清洗与上限保护
expect('BATCH 非数组拒', normalizeQueries('foo').reason, 'invalid-args');
expect('BATCH 空数组拒', normalizeQueries(['', '  ']).reason, 'invalid-args');
const tooMany = Array.from({ length: BATCH_QUERIES_MAX + 1 }, (_, i) => 'q' + i);
expect('BATCH 超过上限拒', normalizeQueries(tooMany).reason, 'queries-limit');
const dedupQ = normalizeQueries([' alpha ', 'beta', 'alpha', '']);
expect('BATCH 查询词去重清洗', dedupQ.ok && dedupQ.queries.length === 2 && dedupQ.queries[0] === 'alpha' && dedupQ.queries[1] === 'beta', true);

// lineMatches
expect('MATCH 定串不区分大小写', lineMatches('Hello NEEDLE', 'needle', true, false), true);
expect('MATCH 定串区分大小写', lineMatches('Hello NEEDLE', 'needle', true, true), false);
expect('MATCH 正则', lineMatches('abc123', '[0-9]+', false, false), true);
expect('MATCH 非法正则不抛', lineMatches('abc', '[', false, false), false);

// searchContent:path/paths必填
expect('CONTENT 缺path拒', searchContent({ content: 'x' }).reason, 'path-required');

// searchContent + dsh_find 端到端:临时目录、多目录paths、结构化files[]与queries[]批量检索
const dir = mkdtempSync(join(tmpdir(), 'dsh-find-cases-'));
const dir2 = mkdtempSync(join(tmpdir(), 'dsh-find-cases2-'));
const semiDir = join(dir, 'sub;keep');
try {
  writeFileSync(join(dir, 'a.md'), 'needle here\nalpha only line');
  writeFileSync(join(dir, 'b.ts'), 'NEEDLE upper\nbeta marker');
  writeFileSync(join(dir, 'c.md'), 'nothing\nbeta and alpha shared');
  mkdirSync(semiDir);
  writeFileSync(join(semiDir, 's.md'), 'semi_needle hit');
  writeFileSync(join(dir2, 'd.md'), 'needle in dir2');

  const r1 = searchContent({ path: dir, content: 'needle', max: 10 });
  expect('SCAN 找到条数', r1.ok && r1.count, 3);
  const f0 = r1.files[0];
  expect('SCAN 内容模式files含path/size/mtime/line/preview', Boolean(f0 && f0.path && typeof f0.size === 'number' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(f0.mtime) && f0.line === 1 && typeof f0.preview === 'string' && f0.preview.length > 0), true);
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

  // 端到端注册 dsh_find + 跨平台 runEs 注入(兼容 Windows/Linux，不依赖 POSIX shebang)测试结构化 files[] 与 queries[] 批量检索
  const mockDb = {
    foo: [
      { filename: '/repo/a.js', size: 120, date_modified: FILETIME_SAMPLE },
      { filename: '/repo/shared.js', size: 240, date_modified: FILETIME_SAMPLE },
    ],
    bar: [
      { filename: '/repo/shared.js', size: 240, date_modified: FILETIME_SAMPLE },
      { filename: '/repo/b.js', size: 360, date_modified: FILETIME_SAMPLE },
    ],
    baz: [
      { filename: '/repo/c.js', size: 480, date_modified: FILETIME_SAMPLE },
    ],
  };

  let registeredTool = null;
  const mockCtx = {
    logger: { info() {}, warn() {} },
    tools: {
      register(def) { registeredTool = def; return () => {}; },
    },
  };
  apply(mockCtx, {
    esPath: 'mock-es',
    runEs: async (_es, argv) => Buffer.from(JSON.stringify(mockDb[argv[argv.length - 1] || ''] || []), 'utf8'),
  });
  expect('TOOL 注册成功且schema含queries与batch', Boolean(registeredTool && registeredTool.parameters.properties.queries && registeredTool.output.schema.properties.batch), true);

  // 单条文件名模式结构化 files[]
  const singleRes = await registeredTool.execute({ query: 'foo', max: 10 });
  expect('SINGLE 文件名模式返回files[]', singleRes.ok && Array.isArray(singleRes.files) && singleRes.files.length === 2, true);
  expect('SINGLE files可直接map出path', JSON.stringify(singleRes.files.map((f) => f.path)), JSON.stringify(['/repo/a.js', '/repo/shared.js']));
  expect('SINGLE files带size与mtime', singleRes.files[0].size === 120 && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(singleRes.files[0].mtime), true);

  // 批量文件名模式 queries[] 去重 + batch[] 统计
  const batchFileRes = await registeredTool.execute({ queries: ['foo', 'bar'], max: 10 });
  expect('BATCH 文件名去重count为3', batchFileRes.ok && batchFileRes.count === 3 && batchFileRes.total === 3, true);
  expect('BATCH 文件名files平铺去重', JSON.stringify(batchFileRes.files.map((f) => f.path)), JSON.stringify(['/repo/a.js', '/repo/shared.js', '/repo/b.js']));
  expect('BATCH 文件名batch分组统计', Array.isArray(batchFileRes.batch) && batchFileRes.batch.length === 2 && batchFileRes.batch[0].count === 2 && batchFileRes.batch[1].count === 2, true);

  // 批量条数上限约束 (max: 2 时截断并标 truncated: true)
  const batchCapRes = await registeredTool.execute({ queries: ['foo', 'bar', 'baz'], max: 2 });
  expect('BATCH 受max条数上限约束', batchCapRes.ok && batchCapRes.files.length === 2 && batchCapRes.total === 4 && batchCapRes.truncated === true, true);

  // 批量 queries 超过上限保护
  const batchLimitRes = await registeredTool.execute({ queries: tooMany });
  expect('BATCH execute超过queries上限拒', batchLimitRes.ok === false && batchLimitRes.reason === 'queries-limit', true);

  // 批量内容模式 queries[] (mode: 'content') 去重 + batch[]
  const batchContentRes = await registeredTool.execute({ queries: ['alpha', 'beta'], mode: 'content', path: dir, max: 10 });
  expect('BATCH 内容模式去重count为3', batchContentRes.ok && batchContentRes.count === 3 && batchContentRes.total === 3, true);
  expect('BATCH 内容模式files均含line与preview', batchContentRes.files.every((f) => typeof f.line === 'number' && typeof f.preview === 'string' && f.preview.length > 0), true);
  expect('BATCH 内容模式batch统计正确', batchContentRes.batch.length === 2 && batchContentRes.batch[0].query === 'alpha' && batchContentRes.batch[0].count === 2 && batchContentRes.batch[1].query === 'beta' && batchContentRes.batch[1].count === 2, true);

  // 批量内容模式 content: 前缀写法
  const batchPrefixRes = await registeredTool.execute({ queries: ['content:alpha', 'content:beta'], path: dir, max: 10 });
  expect('BATCH content:前缀批量内容去重', batchPrefixRes.ok && batchPrefixRes.count === 3 && batchPrefixRes.batch.length === 2, true);

  // 单条内容检索空词拦截: /^content:/i 或 mode:'content' 空词直接报 invalid-args,不透传 es.exe
  const emptyPrefixRes = await registeredTool.execute({ query: 'content:   ', path: dir });
  const emptyModeRes = await registeredTool.execute({ mode: 'content', query: '   ', path: dir });
  expect('SINGLE 内容模式空词拒不跌落es', emptyPrefixRes.ok === false && emptyPrefixRes.reason === 'invalid-args' && emptyModeRes.ok === false && emptyModeRes.reason === 'invalid-args', true);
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
