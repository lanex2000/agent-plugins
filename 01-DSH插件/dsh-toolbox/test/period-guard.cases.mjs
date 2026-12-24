/**
 * 做什么:test/period-guard.cases.mjs —— 句号硬闸探针:.md/.txt全角句号拦截、代码/豁免目录放行、edit净新增比对、围栏/行内代码/引用行/URL豁免、一次性提问票与..穿越/Move to回归
 * 入口:node test/period-guard.cases.mjs
 * 判据:末行CASES PASS且退出码0;红=正文漏拦、老文件编辑误拦、裸填PERIOD_OK=1绕过、..穿越或Move to漏拦
 * 变更:2026-12-03(Gemini 4 Neon): 新建句号硬闸全量单测
 * 2026-12-12: 同步一次性提问票契约(禁裸填参数PERIOD_OK=1),补..路径穿越与apply_patch Move to回归
 * ⚠ 踩过:测试字符串用转义拼装全角句号,避免测试件自身引入多余句号
 */
import * as gate from '../lib/components/gate-guard.js';
import * as pg from '../lib/components/period-guard.js';
import { buildChain, normalizeExec as nx } from '../lib/guards/index.js';

const P = '\u3002';

let bad = 0;
let total = 0;
function expect(label, got, want) {
  total += 1;
  const ok = got === want;
  if (!ok) { bad += 1; console.log('FAIL ' + label + ' 期望' + want + ' 实得' + got); }
  else console.log('PASS ' + label);
}

const wr = (path, content, extra = {}, sid = 'pg-s0') => nx({ name: 'write_file', sessionId: sid, arguments: { file_path: path, content, ...extra } });
const ed = (path, oldStr, newStr, tool = 'ops_edit_file') => nx({ name: tool, sessionId: 'pg-s0', arguments: { file_path: path, old_string: oldStr, new_string: newStr } });

gate.resetCounters();

// 1.正文写入正例拦截与行号报告
const h1 = pg.check(wr('docs/readme.md', '第一行干净\n第二行带句号' + P + '\n第三行'));
expect('WRITE .md正文带句号拦', Boolean(h1), true);
expect('WRITE 报首个命中行号2', Boolean(h1 && h1.message.includes('第2行')), true);
expect('WRITE .txt正文带句号拦', Boolean(pg.check(wr('notes/todo.txt', '待办' + P))), true);

// 2.扩展名与目录豁免放行
expect('ALLOW .js代码放行', pg.check(wr('dsh-toolbox/lib/foo.js', 'const s = "测试' + P + '";')), null);
expect('ALLOW .mjs放行', pg.check(wr('scripts/a.mjs', '// 注释' + P)), null);
expect('ALLOW .py放行', pg.check(wr('scripts/a.py', '# 注释' + P)), null);
expect('ALLOW .json放行', pg.check(wr('config.json', '{"a":"句号' + P + '"}')), null);
expect('ALLOW docs/归档放行', pg.check(wr('docs/归档/old.md', '归档原文' + P)), null);
expect('ALLOW 第三方目录放行', pg.check(wr('第三方/pkg/README.md', '上游文档' + P)), null);
expect('ALLOW dsh-ops目录放行', pg.check(wr('dsh-ops/README.md', '上游文档' + P)), null);
expect('ALLOW test目录放行', pg.check(wr('dsh-toolbox/test/fixture.md', '测试样本' + P)), null);
expect('ALLOW spec目录放行', pg.check(wr('spec/plan.md', '规格' + P)), null);

// 3.围栏代码块、行内代码、引用行、URL剥离放行
const exemptBody = [
  '干净标题',
  '> 引用行带句号' + P,
  '行内代码`句号' + P + '`放行',
  '链接 https://example.com/a' + P + 'b 放行',
  '```text',
  '围栏内带句号' + P,
  '```',
  '收尾干净',
].join('\n');
expect('EXEMPT 围栏/行内代码/引用行/URL全放行', pg.check(wr('docs/clean.md', exemptBody)), null);

// 4.edit净新增比对:改老文件未净新增句号放行,净新增才拦
expect('EDIT 老文件未新增句号放行', pg.check(ed('docs/old.md', '旧行A' + P + '\n旧行B', '旧行A' + P + '\n新行B')), null);
expect('EDIT 老文件减少句号放行', pg.check(ed('docs/old.md', '旧行A' + P + '\n旧行B' + P, '旧行A' + P + '\n新行B')), null);
const hEdit = pg.check(ed('docs/old.md', '旧行A' + P + '\n旧行B', '旧行A' + P + '\n新增带句号' + P, 'ops_replace'));
expect('EDIT 净新增句号必拦', Boolean(hEdit), true);
expect('EDIT 报新增句号所在第2行', Boolean(hEdit && hEdit.message.includes('第2行')), true);

// 5.环境变量逃生 + 一次性提问票(禁止模型裸填参数PERIOD_OK=1)
process.env.PERIOD_OK = '1';
expect('ESCAPE env PERIOD_OK=1放行', pg.check(wr('docs/a.md', '逃生' + P)), null);
delete process.env.PERIOD_OK;
expect('TICKET 裸填参数PERIOD_OK=1无票仍拦', Boolean(pg.check(wr('docs/a.md', '逃生' + P, { PERIOD_OK: '1' }, 'pg-s1'))), true);
gate.markAskApproved('pg-s1', 'period');
expect('TICKET 持period票首次放行', pg.check(wr('docs/a.md', '获批写入' + P, {}, 'pg-s1')), null);
expect('TICKET period票一次性消费后二次仍拦', Boolean(pg.check(wr('docs/a.md', '二次写入' + P, {}, 'pg-s1'))), true);
gate.markAskApproved('pg-s2', 'gate');
expect('TICKET 兼容通用gate票一次性放行', pg.check(wr('docs/a.md', '通用审批' + P, {}, 'pg-s2')), null);
expect('TICKET 通用gate票核销后二次仍拦', Boolean(pg.check(wr('docs/a.md', '二次' + P, {}, 'pg-s2'))), true);

// 6.链挂载检查
const entry = buildChain({}).find((c) => c.name === pg.NAME);
expect('CHAIN 已挂入guards拦截链', Boolean(entry) && entry.defaultMode === 'block', true);

// 7.ops_batch、apply_patch、围栏边界、..穿越与Move to回归
expect('PG ops_batch写入md句号拦', Boolean(pg.decide(nx({ name: 'ops_batch', arguments: { operations: [{ path: 'README.md', new_string: '测试一句' + P }] } }))), true);
expect('PG apply_patch新增行含句号拦', Boolean(pg.decide(nx({ name: 'apply_patch', arguments: { patch: '*** Update File: README.md\n+新增一行带句号' + P + '\n' } }))), true);
expect('PG apply_patch仅删行不拦', Boolean(pg.decide(nx({ name: 'apply_patch', arguments: { patch: '*** Update File: README.md\n-旧行带句号' + P + '\n+新行无句号\n' } }))), false);
expect('PG 单行三反引号后的正文句号不漏拦', Boolean(pg.decide(nx({ name: 'write', arguments: { path: 'README.md', content: '```code```\n下一行带句号' + P } }))), true);
expect('PG 4反引号内3反引号不提前闭合', pg.decide(nx({ name: 'write', arguments: { path: 'README.md', content: '````md\n```\n内部带句号' + P + '\n````' } })), null);
expect('PG 4反引号闭合后句号拦', Boolean(pg.decide(nx({ name: 'write', arguments: { path: 'README.md', content: '````md\n```\n````\n外部句号' + P } }))), true);
expect('PG apply_patch Delete File重置状态', Boolean(pg.decide(nx({ name: 'apply_patch', arguments: { patch: '*** Add File: a.md\n+```js\n*** Delete File: b.md\n*** Update File: c.md\n+正文句号' + P + '\n' } }))), true);
expect('PG normPath消解..防docs/归档/../../README.md绕过', Boolean(pg.check(wr('docs/归档/../../README.md', '穿越' + P))), true);
expect('PG normPath消解..防test/../docs/readme.md绕过', Boolean(pg.check(wr('test/../docs/readme.md', '穿越' + P))), true);
expect('PG apply_patch跟踪Move to从豁免目录移出仍拦', Boolean(pg.decide(nx({ name: 'apply_patch', arguments: { patch: '*** Update File: test/draft.md\n*** Move to: docs/final.md\n+移出豁免目录带句号' + P + '\n' } }))), true);

const hMulti = pg.check(wr('docs/multi.md', '第一行' + P + '\n第二行\n第三行' + P));
expect('PG 多行命中一次报齐行号', Boolean(hMulti && hMulti.message.includes('第1、3行')), true);
// 8.v8 原始聊天记录/会话导出归档豁免,项目正文与..穿越仍严拦
expect('PG v8 私聊会话归档md豁免', pg.check(wr('docs/私聊会话-20261217.md', '原始对话' + P)), null);
expect('PG v8 会话导出归档txt豁免', pg.check(wr('exports/会话导出/log-01.txt', '导出原文' + P)), null);
expect('PG v8 chat-log归档md豁免', pg.check(wr('archive/chat-log-20261217.md', 'raw log' + P)), null);
expect('PG v8 chatlog归档txt豁免', pg.check(wr('logs/chatlog.txt', 'raw log' + P)), null);
expect('PG v8 项目正文md仍严拦', Boolean(pg.check(wr('docs/guide.md', '项目正文' + P))), true);
expect('PG v8 normPath消解..防私聊会话/../../README.md绕过', Boolean(pg.check(wr('docs/私聊会话/../../README.md', '穿越' + P))), true);

// 9.v10/v7: 真实 dsh-scratch/ 临时缓存目录豁免, 假子串与..穿越严拦
const { getDshScratch } = await import('../../_shared/core/dsh-paths.mjs');
const realScratchDir = getDshScratch().replace(/\\/g, '/');
expect('PG v10 dsh-scratch目录md豁免', pg.check(wr(realScratchDir + '/tmp-note.md', '临时记录' + P)), null);
expect('PG v10 dsh-scratch目录txt豁免', pg.check(wr(realScratchDir + '/out.txt', '临时输出' + P)), null);
expect('PG v7 假dsh-scratch子串仍严拦', Boolean(pg.check(wr('E:/Dev/Cache/dsh-scratch/tmp-note.md', '假临时' + P))), true);
expect('PG v10 normPath消解..防dsh-scratch/../../README.md绕过', Boolean(pg.check(wr('dsh-scratch/../../README.md', '穿越' + P))), true);
// v7: 未闭合围栏 fail-closed + 多反引号行内代码
expect('PG v7 未闭合围栏不吞后续正文句号', Boolean(pg.check(wr('docs/open-fence.md', '```js\nconst a = 1;\n正文漏出' + P))), true);
expect('PG v7 双反引号行内代码豁免', pg.check(wr('docs/ticks.md', '示例 ``a' + P + '`b`` 完成')), null);

console.log(bad ? 'CASES FAIL bad=' + bad + '/' + total : 'CASES PASS total=' + total);
process.exit(bad ? 1 : 0);
