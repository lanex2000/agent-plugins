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
import { apply, buildArgs, renderRows, normalizeQueries, BATCH_QUERIES_MAX, BATCH_TIME_BUDGET_MS } from '../lib/everything/index.js';
import { searchContent, lineMatches, normalizeSearchDir, decodeTextBuffer, MAX_REGEX_LINE_LEN, MAX_MATCHES_TOTAL_CHARS } from '../lib/everything/content.js';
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
  const pathExtRes = await registeredTool.execute({ path: 'E:/Dev', ext: 'md', max: 5 });
  expect('PATH+EXT 无query放开且不再报搜索词为空', pathExtRes.ok === true && !/搜索词为空/.test(pathExtRes.note || '') && pathExtRes.reason !== 'invalid-args', true);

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

// 2026-12-16: content 8192字正文截断联动truncated与尾注
{
  const truncDir = mkdtempSync(join(tmpdir(), 'dsh-find-trunc-'));
  try {
    writeFileSync(join(truncDir, 'big.txt'), Array.from({ length: 50 }, () => 'NEEDLE ' + 'x'.repeat(193)).join('\n') + '\n');
    const tr = searchContent({ path: truncDir, content: 'NEEDLE', literal: true, max: 60 });
    expect('SCAN 6000截断联动truncated与尾注', tr.truncated === true && tr.lines.length > 6000 && tr.lines.length <= 6020 && tr.lines.endsWith('……（截断）'), true);
  } finally {
    rmSync(truncDir, { recursive: true, force: true });
  }
}

// 2026-12-07(Gemini 4 Neon): 非法正则立即返回 invalid-regex
{
  const badRe = searchContent({ path: process.cwd(), content: '[unclosed', literal: false });
  expect('SCAN 非法正则立即返回invalid-regex', badRe.ok === false && badRe.reason === 'invalid-regex', true);
}
// 2026-12-12(P1/P2): UNC前缀保留、Windows盘符大小写归一、UTF-16 BOM解码、单文件matches上限+matchCount+truncated、卸载清CACHE
{
  const uncArgs = buildArgs({ query: 'foo', paths: ['\\\\fileserver\\share\\docs', 'E:/Dev/a', 'e:/Dev/a', '/e/Dev/a'] });
  expect('PATH UNC前缀保留不被改坏为//', uncArgs.paths[0], '\\\\fileserver\\share\\docs');
  expect('PATH Windows盘符大小写归一去重', uncArgs.paths.length === 2 && uncArgs.paths[1] === 'E:/Dev/a', true);
  expect('CONTENT normalizeSearchDir保留UNC与盘符归一', normalizeSearchDir('\\\\srv\\share/sub') === '\\\\srv\\share\\sub' && normalizeSearchDir('e:\\Dev\\x') === 'E:/Dev/x', true);

  const utf16leBuf = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from('hello UTF16LE needle', 'utf16le')]);
  const utf16beBody = Buffer.from('hello UTF16BE needle', 'utf16le');
  utf16beBody.swap16();
  const utf16beBuf = Buffer.concat([Buffer.from([0xFE, 0xFF]), utf16beBody]);
  const binBuf = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x00, 0x01, 0x02]);
  expect('DECODE UTF-16LE BOM不被NUL误判跳过', decodeTextBuffer(utf16leBuf), 'hello UTF16LE needle');
  expect('DECODE UTF-16BE BOM正确解码', decodeTextBuffer(utf16beBuf), 'hello UTF16BE needle');
  expect('DECODE 普通含NUL二进制仍跳过', decodeTextBuffer(binBuf), null);

  const capDir = mkdtempSync(join(tmpdir(), 'dsh-find-cap-'));
  try {
    writeFileSync(join(capDir, 'many.txt'), Array.from({ length: 15 }, (_, i) => 'hit line ' + (i + 1)).join('\n'));
    writeFileSync(join(capDir, 'u16.txt'), utf16leBuf);
    const capRes = searchContent({ path: capDir, content: 'hit line', max: 20, maxMatchesPerFile: 5 });
    expect('SCAN 单文件matches受上限约束且matchCount准确联动truncated',
      capRes.ok && capRes.files.length === 1 && capRes.files[0].matches.length === 5 && capRes.files[0].matchCount === 15 && capRes.truncated === true && capRes.total === 1 && capRes.nextOffset === 1,
      true);
    const u16Res = searchContent({ path: capDir, content: 'UTF16LE', max: 10 });
    expect('SCAN UTF-16LE文件可被内容检索命中', u16Res.ok && u16Res.count === 1, true);
  } finally {
    rmSync(capDir, { recursive: true, force: true });
  }

  let esCalls = 0;
  let disposeEffect = null;
  let toolDef = null;
  apply({
    logger: { info() {}, warn() {} },
    tools: { register(def) { toolDef = def; return () => {}; } },
    effect(fn) { disposeEffect = fn(); },
  }, {
    esPath: 'mock-es-cache',
    runEs: async () => { esCalls += 1; return Buffer.from(JSON.stringify([{ filename: '/repo/c.js', size: 10 }]), 'utf8'); },
  });
  await toolDef.execute({ query: 'cachetest', max: 5 });
  await toolDef.execute({ query: 'cachetest', max: 5 });
  expect('CACHE 同参命中缓存仅调用es一次', esCalls, 1);
  disposeEffect();
  await toolDef.execute({ query: 'cachetest', max: 5 });
  expect('CACHE 卸载effect清空CACHE后重查再次调es', esCalls, 2);
}

// 2026-12-12: 批量共享时间预算、ReDoS超长行跳过与matches总字符上限回归
{
  // ReDoS 防护: literal:false 跳过 >8192 字符超长行,不卡死且标 truncated:true
  const evilLine = 'a'.repeat(MAX_REGEX_LINE_LEN + 2000) + 'c';
  const t0 = Date.now();
  expect('REDOS lineMatches跳过超长行正则', lineMatches(evilLine, '(a+)+b', false, false), false);
  const redosDir = mkdtempSync(join(tmpdir(), 'dsh-find-redos-'));
  try {
    writeFileSync(join(redosDir, 'min.js'), evilLine + '\nshort_hit_token\n');
    const rNested = searchContent({ path: redosDir, content: '(a+)+b|short_hit_token', literal: false, max: 10 });
    expect('REDOS searchContent编前拒嵌套量词', rNested.ok, false);
    const rRedos = searchContent({ path: redosDir, content: 'a+b|short_hit_token', literal: false, max: 10 });
    const elapsed = Date.now() - t0;
    expect('REDOS searchContent跳过超长行不卡死且仍命中短行并标truncated',
      rRedos.ok && rRedos.count === 1 && rRedos.truncated === true && elapsed < 1000,
      true);

    // files[].matches 总字符上限(16_000)触顶置 truncated:true
    const bigLines = Array.from({ length: 120 }, (_, i) => 'MATCH_' + String(i).padStart(3, '0') + '_' + 'x'.repeat(180)).join('\n');
    writeFileSync(join(redosDir, 'big1.txt'), bigLines);
    writeFileSync(join(redosDir, 'big2.txt'), bigLines);
    const rCap = searchContent({ path: redosDir, content: 'MATCH_', max: 128, maxMatchesPerFile: 200 });
    const totalChars = rCap.files.reduce((sum, f) => sum + (f.matches || []).reduce((s, m) => s + String(m.text || '').length, 0), 0);
    expect('CAP files[].matches总字符不超MAX_MATCHES_TOTAL_CHARS且标truncated',
      rCap.ok && totalChars > 0 && totalChars <= MAX_MATCHES_TOTAL_CHARS && rCap.truncated === true,
      true);
  } finally {
    rmSync(redosDir, { recursive: true, force: true });
  }

  // queries[] 批量共享总时间预算: 透传剩余预算给 searchContent, 耗尽后跳过后续查询并标 truncated:true
  const seenBudgets = [];
  let budgetTool = null;
  apply({
    logger: { info() {}, warn() {} },
    tools: { register(def) { budgetTool = def; return () => {}; } },
  }, {
    esPath: 'mock-es-budget',
    batchTimeBudgetMs: 40,
    searchContent: (a) => {
      seenBudgets.push(a.timeBudgetMs);
      // 模拟首条查询消耗完预算(忙等45ms)
      const end = Date.now() + 45;
      while (Date.now() < end) { /* wait */ }
      return { ok: true, count: 1, total: 1, lines: '', files: [{ path: '/tmp/' + a.content + '.js', line: 1, preview: a.content }], truncated: false, nextOffset: 1, note: '', reason: '' };
    },
  });
  const budgetRes = await budgetTool.execute({ queries: ['q1', 'q2', 'q3'], mode: 'content', path: '/tmp', max: 10 });
  expect('BATCH 共享时间预算透传并耗尽早停标truncated',
    BATCH_TIME_BUDGET_MS === 10_000
      && budgetRes.ok
      && seenBudgets.length === 1
      && seenBudgets[0] <= 40
      && budgetRes.batch.length === 3
      && budgetRes.batch[1].truncated === true
      && Boolean(budgetRes.batch[1].error)
      && budgetRes.truncated === true,
    true);
}

// v10 P1(Gemini 4 Neon): 单查 OUT_MAX=8192 正文截断联动 truncated:true、Schema 补齐 4 字段、runBatch 透传 remainingBatchMs 给 runEs
{
  let v10Tool = null;
  const esTimeouts = [];
  apply({
    logger: { info() {}, warn() {} },
    tools: { register(def) { v10Tool = def; return () => {}; } },
  }, {
    esPath: 'mock-es-v10',
    batchTimeBudgetMs: 1200,
    runEs: async (_es, argv, timeoutMs) => {
      if (timeoutMs !== undefined) esTimeouts.push(timeoutMs);
      if (argv.includes('huge_single')) {
        const rows = Array.from({ length: 15 }, (_, idx) => ({
          filename: 'E:/Dev/' + 'very_long_segment_'.repeat(35) + idx + '.js',
          size: 1024,
        }));
        return Buffer.from(JSON.stringify(rows), 'utf8');
      }
      return Buffer.from(JSON.stringify([{ filename: 'E:/Dev/a.js', size: 10 }]), 'utf8');
    },
  });
  const props = v10Tool?.parameters?.properties || {};
  expect('SCHEMA v10 dsh_find补齐depth/maxMatchesPerFile/maxMatchesChars/timeBudgetMs',
    Boolean(props.depth && props.maxMatchesPerFile && props.maxMatchesChars && props.timeBudgetMs), true);

  const singleHuge = await v10Tool.execute({ query: 'huge_single', max: 50 });
  expect('SINGLE v10 OUT_MAX=8192正文截断联动truncated:true',
    singleHuge.ok && singleHuge.count === 15 && singleHuge.lines.includes('……（截断）') && singleHuge.truncated === true, true);

  const batchEsRes = await v10Tool.execute({ queries: ['alpha', 'beta'], max: 10, timeBudgetMs: 900 });
  expect('BATCH v10 runBatch透传remainingBatchMs给runEs',
    batchEsRes.ok && esTimeouts.length === 2 && esTimeouts.every((t) => t > 0 && t <= 900), true);

  // holistic-review(Gemini 4 Neon): 单查透传 timeBudgetMs + 多目录循环按绝对 deadline 早停并返回部分结果
  const singleTimeoutSeen = [];
  let hrTool = null;
  apply({
    logger: { info() {}, warn() {} },
    tools: { register(def) { hrTool = def; return () => {}; } },
  }, {
    esPath: 'mock-es-hr-deadline',
    runEs: async (_es, argv, timeoutMs) => {
      singleTimeoutSeen.push({ argv, timeoutMs });
      if (argv.includes('slow_multi')) {
        await new Promise((r) => setTimeout(r, 60));
        return Buffer.from(JSON.stringify([{ filename: 'E:/Dev/dir1/hit.js', size: 42 }]), 'utf8');
      }
      return Buffer.from(JSON.stringify([{ filename: 'E:/Dev/single.js', size: 12 }]), 'utf8');
    },
  });
  const singleBudgetRes = await hrTool.execute({ query: 'single_budget', max: 5, timeBudgetMs: 1234 });
  expect('SINGLE holistic-review透传timeBudgetMs给runEs',
    singleBudgetRes.ok && singleTimeoutSeen.length === 1 && singleTimeoutSeen[0].timeoutMs === 1234, true);

  singleTimeoutSeen.length = 0;
  const multiBudgetRes = await hrTool.execute({ query: 'slow_multi', paths: ['E:/Dev/dir1', 'E:/Dev/dir2', 'E:/Dev/dir3'], max: 10, timeBudgetMs: 120 });
  expect('MULTI holistic-review按deadline耗尽早停返回部分结果并标truncated',
    multiBudgetRes.ok && singleTimeoutSeen.length >= 1 && multiBudgetRes.count >= 1 && multiBudgetRes.truncated === true && /时间预算/.test(multiBudgetRes.note),
    true);

  // 2026-12-23(小Neon-3): 仅传 path 不再报「搜索词为空」，全空参仍报错；content.js 默认超时预算为 10000ms
  singleTimeoutSeen.length = 0;
  const pathOnlyRes = await hrTool.execute({ path: 'E:/Dev/dir1' });
  expect('PATHONLY dsh_find仅传path不报搜索词为空且正常调es',
    pathOnlyRes.ok === true && singleTimeoutSeen.length === 1, true);
  const allEmptyRes = await hrTool.execute({});
  expect('EMPTY dsh_find全空参仍报搜索词为空且invalid-args',
    allEmptyRes.ok === false && allEmptyRes.reason === 'invalid-args' && /搜索词为空/.test(allEmptyRes.note), true);

  const { readFileSync } = await import('node:fs');
  const contentSrc = readFileSync(new URL('../lib/everything/content.js', import.meta.url), 'utf8');
  expect('CONTENT 默认超时预算为10000ms', /const\s+DEFAULT_TIME_BUDGET_MS\s*=\s*10000\s*;/.test(contentSrc), true);
  expect('CONTENT 无过时6000ms注释', !contentSrc.includes('默认 6000ms'), true);

  // 2026-12-23(小Neon-A): 批量 queries 原生受控并发执行并保持原始顺序 + 触顶分批翻页提示
  let inFlight = 0;
  let maxInFlight = 0;
  let concTool = null;
  apply({
    tools: {
      register(def) { concTool = def; return () => {}; },
    },
    logger: { info() {}, warn() {} },
  }, {
    esPath: 'mock-es',
    runEs: async (_es, argv) => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;
      const q = argv[argv.length - 1];
      return Buffer.from(JSON.stringify([
        { filename: `E:\\Dev\\${q}-1.js`, size: 10, date_modified: '133500000000000000' },
        { filename: `E:\\Dev\\${q}-2.js`, size: 20, date_modified: '133500000000000000' },
      ]), 'utf8');
    },
  });
  const concRes = await concTool.execute({ queries: ['alpha', 'beta', 'gamma', 'delta'], max: 40 });
  expect('CONC 批量queries真正并发且保持原始顺序',
    concRes.ok && maxInFlight >= 2 && concRes.batch.map((b) => b.query).join(',') === 'alpha,beta,gamma,delta',
    true);
  const capRes = await concTool.execute({ query: 'captest', max: 2 });
  expect('CAP 单查触顶note包含offset分批翻页提示',
    capRes.ok && capRes.truncated === true && /offset=2/.test(capRes.note),
    true);
}

console.log(bad === 0 ? 'CASES PASS' : 'CASES FAIL ' + bad);
process.exit(bad === 0 ? 0 : 1);
