/**
 * 做什么:ask-selftest.mjs——maid_ask面板的四步自测(开→答→查→收),重点验"答了一半也能取回"
 * 入口:node maid-agent-team-dsh/scripts/ask-selftest.mjs
 * 判据:打印ASK SELFTEST PASS且退出码0;红＝任一步不符或取不回已答项
 * 变更:2026-11-25新建(大人令:提问工具超时不回交已答项)
 * 2026-12-12 补充 prune 按 7 天/500 行截断 _events.jsonl 用例
 * ⚠ 踩过:数据根必须在import之前改env,paths.js在模块加载时读env
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'maid-ask-'));
process.env.MAID_TEAM_LOG_DIR = dir;
const ask = await import('../lib/modules/ask.js');

const st = ask.openAsk([
  { id: 'q1', question: '第一批问题?', options: ['是', '否'] },
  { id: 'q2', question: '第二批问题?' },
]);
if (!st.id) throw new Error('open 没返回面板号');

ask.answerAsk(st.id, { q1: { selected: ['是'] } });
const s = ask.statusAsk(st.id);
if (s.answered.join(',') !== 'q1') throw new Error('已答项取不回:' + JSON.stringify(s.answered));
if (s.remaining.join(',') !== 'q2') throw new Error('未答项不对:' + JSON.stringify(s.remaining));
if (!ask.renderAsk(s.state).includes('是')) throw new Error('渲染缺答案');

ask.answerAsk(st.id, { q2: '否' });
const s2 = ask.statusAsk(st.id);
if (s2.remaining.length !== 0) throw new Error('第二答后仍有未答:' + s2.remaining.join(','));
ask.closeAsk(st.id);

const file = join(dir, 'ask', st.id + '.json');
if (!existsSync(file)) throw new Error('面板文件没落盘');
if (existsSync(file + '.tmp')) throw new Error('留了临时件,原子写没收尾');
JSON.parse(readFileSync(file, 'utf8'));
const kept = ask.prune();
if (kept < 1) throw new Error('过期清理把当天的面板也清了');
const after = ask.statusAsk(st.id);
if (after.answered.length !== 2) throw new Error('清理后取不回答案');

// 并发开面板:索引按全局锁串行,每个面板都要出现在_index.json,不能互相覆盖
const opened = await Promise.all(Array.from({ length: 5 }, (_, i) => Promise.resolve()
  .then(() => ask.openAsk([{ id: 'q1', question: '并发面板' + i }]))));
const idx = JSON.parse(readFileSync(join(dir, 'ask', '_index.json'), 'utf8'));
for (const p of opened) {
  if (!idx.some((e) => e.id === p.id)) throw new Error('并发open丢索引:' + p.id);
}

// 并发回答同一面板:每题都要落盘,后答者不能拿旧快照覆盖前答者
const multi = ask.openAsk(['a', 'b', 'c', 'd'].map((q) => ({ id: q, question: q + '?' })));
await Promise.all(['a', 'b', 'c', 'd'].map((q, i) => Promise.resolve()
  .then(() => ask.answerAsk(multi.id, { [q]: '答案' + i }))));
const ms = ask.statusAsk(multi.id);
if (ms.answered.length !== 4) throw new Error('并发answer丢答案:' + JSON.stringify(ms.answered));
if (ms.remaining.length !== 0) throw new Error('并发answer后仍有未答:' + JSON.stringify(ms.remaining));

// M1:五题型校验、跳过语义、事件流、去重键、答案版本文件
const typed = ask.openAsk([
  { id: 'a1', kind: 'approval', title: '删库确认' },
  { id: 'm1', kind: 'multi', title: '挡哪几类', options: ['x', 'y', 'z'], maxSelect: 2 },
  { id: 'f1', kind: 'fill', title: '写口径', maxLen: 4 },
  { id: 'c1', kind: 'choice_extra', title: '重启时间', options: ['now', 'other'], extraRequiredWhen: 'other', optional: true },
], { dedupeKey: 'k-approval-1', author: { kind: 'maid', name: '女仆长' } });

const mustThrow = (fn, why) => { try { fn(); } catch { return; } throw new Error('该拒未拒:' + why); };
mustThrow(() => ask.answerAsk(typed.id, { a1: { choice: ['go'] } }), '审批缺verdict');
mustThrow(() => ask.answerAsk(typed.id, { m1: { choice: ['x', 'y', 'z'] } }), '多选超上限');
mustThrow(() => ask.answerAsk(typed.id, { f1: { text: '超出四个字' } }), '填空超长');
mustThrow(() => ask.answerAsk(typed.id, { c1: { choice: ['other'] } }), '选其他没填补充');
mustThrow(() => ask.skipAsk(typed.id, ['a1']), '必答题被跳过');

ask.answerAsk(typed.id, { a1: { verdict: 'deny' } });
ask.answerAsk(typed.id, { m1: { choice: ['x', 'y'] }, c1: { choice: ['other'], text: '23点后' } });
ask.skipAsk(typed.id, ['f1']);
const ts = ask.statusAsk(typed.id);
if (ts.answered.join(',') !== 'a1,m1,c1') throw new Error('五题型已答不对:' + JSON.stringify(ts.answered));
if (ts.skipped.join(',') !== 'f1') throw new Error('跳过没单独记:' + JSON.stringify(ts.skipped));

const dup = ask.openAsk([{ id: 'a1', kind: 'approval', title: '删库确认' }], { dedupeKey: 'k-approval-1' });
if (dup.id !== typed.id) throw new Error('同去重键开了第二张卡');
if (Number(dup.triggerCount) !== 2) throw new Error('去重卡没累加触发次数:' + dup.triggerCount);

const evts = ask.readEvents(0);
const types = evts.map((e) => e.type);
for (const t of ['open', 'answer', 'skip', 'dedupe']) {
  if (!types.includes(t)) throw new Error('事件流缺' + t);
}
const seqs = evts.map((e) => e.seq);
if (seqs.some((v, i) => i > 0 && v <= seqs[i - 1])) throw new Error('事件seq没有严格递增');
if (ask.readEvents(seqs[seqs.length - 1]).length !== 0) throw new Error('sinceSeq没截断');

if (!existsSync(join(dir, 'ask', typed.id + '.rev1.answer.json'))) throw new Error('答案版本文件没落盘');

const opt = ask.openAsk([
  { id: 'need', kind: 'approval', title: '必答题' },
  { id: 'opt', kind: 'single', title: '可选题', options: ['A'], optional: true },
]);
ask.skipAsk(opt.id, []);
const os = ask.statusAsk(opt.id);
if (os.skipped.join(',') !== 'opt') throw new Error('空items跳过了必答题:' + JSON.stringify(os.skipped));
if (os.remaining.join(',') !== 'need') throw new Error('空items把必答也算成已处理:' + JSON.stringify(os.remaining));

ask.noteReject(opt.id, '测试拒答');
const revs = ask.readEvents(0).filter((e) => e.type === 'reject');
if (!revs.length) throw new Error('拒答没有事件');

const quick = ask.openAsk([{ id: 'g1', kind: 'approval', title: '确认执行run-gates --full?' }]);
if (!ask.renderAsk(quick).includes('Y/同意')) throw new Error('approval缺默认快捷选项');
const qAns = ask.answerAsk(quick.id, { g1: 'Y' });
if (qAns.answers.g1.verdict !== 'approve') throw new Error('approval快捷Y未映射approve');

const vPanel = ask.openAsk([
  { id: 's1', kind: 'single', title: '单选', options: ['A', 'B'] },
  { id: 'm1', kind: 'multi', title: '多选', options: ['x', 'y'] },
  { id: 'f1', kind: 'fill', title: '填空', minLen: 2 },
]);
mustThrow(() => ask.answerAsk(vPanel.id, ['bad']), 'answers为数组未拒');
mustThrow(() => ask.answerAsk(vPanel.id, { s1: { choice: ['A', 'B'] } }), '单选多值未拒');
mustThrow(() => ask.answerAsk(vPanel.id, { s1: { choice: ['C'] } }), '单选非法值未拒');
mustThrow(() => ask.answerAsk(vPanel.id, { m1: { choice: [] } }), '多选空数组未拒');
mustThrow(() => ask.answerAsk(vPanel.id, { f1: { text: '   ' } }), '填空纯空白未拒');
mustThrow(() => ask.answerAsk(vPanel.id, { f1: { text: ' a ' } }), '填空trim后不足minLen未拒');
ask.answerAsk(vPanel.id, { s1: 'A', m1: { choice: ['x'] }, f1: { text: ' ok ' } });

const clashFile = join(dir, 'ask', vPanel.id + '.rev2.answer.json');
writeFileSync(clashFile, JSON.stringify({ panelId: vPanel.id, rev: 2, answers: {} }), 'utf8');
const winState = ask.answerAsk(vPanel.id, { s1: 'B' });
if (winState.rev !== 1 || winState.answers.s1.choice[0] !== 'A') {
  throw new Error('EEXIST未重读磁盘胜出态:' + JSON.stringify({ rev: winState.rev, s1: winState.answers.s1 }));
}

// prune 无过期项不重写 _index.json,且按 500 行上限与 7 天窗口截断 _events.jsonl
const idxPath = join(dir, 'ask', '_index.json');
const mtimeBefore = statSync(idxPath).mtimeMs;
ask.prune(Date.now());
if (statSync(idxPath).mtimeMs !== mtimeBefore) throw new Error('无过期项时prune重写了_index.json');

const evtPath = join(dir, 'ask', '_events.jsonl');
const nowMs = Date.now();
const bulk = Array.from({ length: 550 }, (_, i) => JSON.stringify({ seq: 1000 + i, at: new Date(nowMs).toISOString(), panelId: 'p', rev: 0, type: 'open' }));
writeFileSync(evtPath, bulk.join('\n') + '\n', 'utf8');
ask.prune(nowMs);
const afterCap = readFileSync(evtPath, 'utf8').trim().split('\n');
if (afterCap.length !== 500) throw new Error('prune未按500行截断_events.jsonl:' + afterCap.length);

unlinkSync(join(dir, 'ask', vPanel.id + '.json'));
const orphanSidecar = join(dir, 'ask', vPanel.id + '.rev1.answer.json');
if (!existsSync(orphanSidecar)) throw new Error('侧车文件不存在,无法测孤立清理');
ask.prune(nowMs + 8 * 24 * 3600 * 1000);
if (existsSync(orphanSidecar) || existsSync(clashFile)) throw new Error('主文件已删时孤立侧车未清理');
if (readFileSync(evtPath, 'utf8').trim() !== '') throw new Error('超过7天的_events.jsonl未清空');

// 2026-12-12 精修用例:fileOf 拒收非法字符、dedupeKey 并发去重、multi/choice_extra 去重与选项校验
mustThrow(() => ask.statusAsk('../evil'), 'fileOf含../未拒');
mustThrow(() => ask.statusAsk('a/b'), 'fileOf含斜杠未拒');
mustThrow(() => ask.statusAsk('a b'), 'fileOf含空格未拒');
mustThrow(() => ask.statusAsk(''), 'fileOf空id未拒');

const concDedupe = await Promise.all(Array.from({ length: 4 }, () => Promise.resolve()
  .then(() => ask.openAsk([{ id: 'd1', kind: 'approval', title: '并发去重' }], { dedupeKey: 'conc-dedupe-1' }))));
if (new Set(concDedupe.map((p) => p.id)).size !== 1) throw new Error('并发同dedupeKey开出多张卡:' + concDedupe.map((p) => p.id).join(','));

const strictPanel = ask.openAsk([
  { id: 'm2', kind: 'multi', title: '多选校验', options: ['a', 'b', 'c'], maxSelect: 2 },
  { id: 'c2', kind: 'choice_extra', title: '附加校验', options: ['x', 'other'], extraRequiredWhen: 'other' },
]);
mustThrow(() => ask.answerAsk(strictPanel.id, { m2: { choice: ['a', 'bad'] } }), '多选非法选项未拒');
mustThrow(() => ask.answerAsk(strictPanel.id, { c2: { choice: ['bad'] } }), 'choice_extra非法选项未拒');
const dedupedAns = ask.answerAsk(strictPanel.id, {
  m2: { choice: ['a', 'a', 'b'] },
  c2: { choice: ['x', 'x'] },
});
if (dedupedAns.answers.m2.choice.join(',') !== 'a,b') throw new Error('multi未去重:' + JSON.stringify(dedupedAns.answers.m2.choice));
if (dedupedAns.answers.c2.choice.join(',') !== 'x') throw new Error('choice_extra未去重:' + JSON.stringify(dedupedAns.answers.c2.choice));

// 2026-12-12: isTeamPanel 与 openedTurnSeq 同轮自答硬拒回归
const teamPanel = ask.openAsk(
  [{ id: 'maid_team_confirm', kind: 'approval', title: '确认开团?' }],
  { dedupeKey: 'maid_team_confirm', turnSeq: 7 },
);
if (!ask.isTeamPanel(teamPanel)) throw new Error('maid_team 面板未被 isTeamPanel 识别');
if (ask.isTeamPanel(strictPanel)) throw new Error('非 maid_team 面板被误判为 isTeamPanel');
mustThrow(() => ask.answerAsk(teamPanel.id, { maid_team_confirm: 'Y' }, undefined, { turnSeq: 7 }), '同轮自答未拒');
const crossTurnAns = ask.answerAsk(teamPanel.id, { maid_team_confirm: 'Y' }, undefined, { turnSeq: 8 });
if (ask.summarizeApproval(crossTurnAns) !== 'approve') throw new Error('跨轮回填审批未通过');

rmSync(dir, { recursive: true, force: true });
console.log('ASK SELFTEST PASS ' + JSON.stringify({ answered: s.answered, remaining: s.remaining, concurrentPanels: opened.length, concurrentAnswers: ms.answered.length }));
