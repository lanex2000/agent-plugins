/**
 * 做什么:test/irreversible-repeat.cases.mjs——不可逆闸与重复闸的探针(该拦必拦,该放必放)
 * 入口:node test/irreversible-repeat.cases.mjs
 * 判据:全PASS且退出码0;红=任一用例与期望不符
 * 变更:2026-11-25建(两道新闸入库自带探针)
 * 2026-12-12: 同步一次性提问票契约(禁裸填IRREVERSIBLE_OK),补续行符/管道删库/fs.rm/fs.unlink/heredoc边界与defaultMode回归
 * ⚠ 踩过:探针必须在同一进程里逐例reset,否则重复闸的连续计数会串味
 */
import * as gate from '../lib/components/gate-guard.js';
import * as irr from '../lib/components/irreversible-guard.js';
import * as rep from '../lib/components/repeat-guard.js';
import { normalizeExec as nx } from '../lib/guards/index.js';

let bad = 0;
function expect(label, got, want) {
  const ok = Boolean(got) === want;
  if (!ok) { bad += 1; console.log('FAIL ' + label + ' 期望' + want + ' 实得' + Boolean(got)); }
  else console.log('PASS ' + label);
}

const cmd = (s, sid = 'irr-s0') => nx({ name: 'pwsh', sessionId: sid, arguments: { command: s } });

gate.resetCounters();
expect('IRR defaultMode为block', irr.defaultMode === 'block', true);
expect('IRR DELETE FROM', irr.decide(cmd('sqlite3 a.db "DELETE FROM sessions"')), true);
expect('IRR VACUUM', irr.decide(cmd('VACUUM;')), true);
expect('IRR DROP TABLE', irr.decide(cmd('DROP TABLE msg')), true);
expect('IRR 删库文件', irr.decide(cmd("Remove-Item 'D:\\x\\msg.db' -Force")), true);
expect('IRR 普通删目录放行', irr.decide(cmd('rm -rf build')), false);
expect('IRR 裸填IRREVERSIBLE_OK无票仍拦', irr.check(cmd('DELETE FROM t -- IRREVERSIBLE_OK=清测试库', 'irr-s1')), true);
gate.markAskApproved('irr-s1', 'irreversible');
expect('IRR 持irreversible票首次放行', irr.check(cmd('DELETE FROM t', 'irr-s1')), false);
expect('IRR 一次性票消费后二次仍拦', irr.check(cmd('DELETE FROM t', 'irr-s1')), true);
gate.markAskApproved('irr-s2', 'gate');
expect('IRR 兼容通用gate票一次性放行', irr.check(cmd('DROP TABLE msg', 'irr-s2')), false);
expect('IRR 通用gate票核销后二次仍拦', irr.check(cmd('DROP TABLE msg', 'irr-s2')), true);

expect('IRR run_code 普通fs.rmSync放行', irr.decide(nx({ name: 'run_code', arguments: { code: 'fs.rmSync("/tmp/a", { recursive: true })' } })), false);
expect('IRR run_code 普通unlinkSync放行', irr.decide(nx({ name: 'run_code', arguments: { code: 'unlinkSync("a.txt")' } })), false);
expect('IRR ops_bash 普通shutil.rmtree放行', irr.decide(nx({ name: 'ops_bash', arguments: { command: 'python3 -c "import shutil; shutil.rmtree(\'x\')"' } })), false);
expect('IRR run_code 删.db库文件仍拦', irr.decide(nx({ name: 'run_code', arguments: { code: 'fs.rmSync("/data/app.sqlite")' } })), true);
expect('IRR run_code fs.rm删库拦', irr.decide(nx({ name: 'run_code', arguments: { code: 'fs.rm("/data/app.db", () => {})' } })), true);
expect('IRR run_code fs.promises.unlink删库拦', irr.decide(nx({ name: 'run_code', arguments: { code: 'await fs.promises.unlink("/data/app.sqlite3")' } })), true);
expect('IRR 续行符折叠rm \\\\n app.db拦', irr.decide(cmd('rm \\\n app.db')), true);
expect('IRR 续行符折叠DROP \\\\n TABLE拦', irr.decide(cmd('DROP \\\n TABLE users')), true);
expect('IRR 管道删库Get-Item|Remove-Item拦', irr.decide(cmd('Get-Item app.db | Remove-Item -Force')), true);
expect('IRR 管道删库xargs rm拦', irr.decide(cmd('ls *.sqlite | xargs rm -f')), true);
expect('IRR find -delete删库拦', irr.decide(cmd('find . -name "app.db" -delete')), true);
expect('IRR 非执行工具maid_ask放行', irr.decide(nx({ name: 'maid_ask', arguments: { text: '别跑 fs.rmSync 或 DROP TABLE' } })), false);
expect('IRR run_code 裸填IRREVERSIBLE_OK无票仍拦', irr.check(nx({ name: 'run_code', sessionId: 'irr-rc1', arguments: { code: 'const IRREVERSIBLE_OK = "清理";\nfs.rmSync("/data/app.db")' } })), true);
gate.markAskApproved('irr-rc1', 'irreversible');
expect('IRR run_code 持票放行一次', irr.check(nx({ name: 'run_code', sessionId: 'irr-rc1', arguments: { code: 'fs.rmSync("/data/app.db")' } })), false);
expect('IRR # 注释IRREVERSIBLE_OK=1不绕过', irr.decide(cmd('# IRREVERSIBLE_OK=1\nsqlite3 a.db "DELETE FROM sessions"')), true);
expect('IRR // 注释IRREVERSIBLE_OK不绕过', irr.decide(nx({ name: 'run_code', arguments: { code: '// IRREVERSIBLE_OK=清理\nfs.rmSync("/data/app.db")' } })), true);

const call = nx({ name: 'dsh_find', arguments: { query: 'x', path: 'E:/Dev', max: 20 } });
rep.reset();
expect('REP 第1次放行', rep.decide(call), false);
expect('REP 第2次放行', rep.decide(call), false);
expect('REP 第3次放行', rep.decide(call), false);
expect('REP 第4次放行', rep.decide(call), false);
expect('REP 第5次拦', rep.decide(call), true);

rep.reset();
rep.decide(call);
rep.decide(nx({ name: 'read', arguments: { file_path: 'a' } }));
expect('REP 中间插别的调用则不计', rep.decide(call), false);

rep.reset();
const maid = nx({ name: 'maid_ask', arguments: { text: 'ping' } });
rep.decide(maid); rep.decide(maid); rep.decide(maid); rep.decide(maid);
expect('REP maid_ask豁免', rep.decide(maid), false);

rep.reset();
const job = nx({ name: 'job_output', arguments: { job_id: 'j1', wait: false } });
expect('REP job_output首次放行', rep.decide(job), false);
rep.noteOutcome(job, { status: 'running', stdout: '' });
expect('REP job_output第2次空轮询warn', rep.decide(job)?.action === 'warn', true);
rep.noteOutcome(job, { status: 'running', stdout: '' });
expect('REP job_output第3次空轮询block', rep.decide(job)?.action === 'block', true);
rep.noteOutcome(job, { status: 'running', stdout: 'new output' });
expect('REP job_output有新输出清零', rep.decide(job), false);

expect('IRR 写md的heredoc正文引用SQL放行', Boolean(irr.check(nx({ name: 'ops_bash', arguments: { command: "cat <<'EOF' > diag.md\nDELETE FROM users;\nEOF" } }))), false);
expect('IRR run_code写md正文引用SQL放行', Boolean(irr.check(nx({ name: 'run_code', arguments: { code: "writeFileSync('diag.md', 'DELETE FROM users;')" } }))), false);
expect('IRR 注释heredoc不吞行仍拦SQL', Boolean(irr.check(nx({ name: 'ops_bash', arguments: { command: "# cat <<'EOF' > diag.md\nDELETE FROM users;" } }))), true);
expect('IRR 未闭合heredoc fail-closed仍拦SQL', Boolean(irr.check(nx({ name: 'ops_bash', arguments: { command: "cat <<'EOF' > diag.md\nDELETE FROM users;" } }))), true);

rep.reset('env-job');
const envJob = nx({ name: 'ops_job_output', sessionId: 'env-job', arguments: { job_id: 'j-env' } });
expect('REP 宿主信封首查放行', rep.decide(envJob), false);
rep.noteOutcome(envJob, { isError: false, value: { status: 'running', stdout: '' }, content: [{ type: 'text', text: '{"status":"running"}' }] });
expect('REP 宿主信封第2次空轮询warn', rep.decide(envJob)?.action === 'warn', true);
rep.noteOutcome(envJob, { isError: false, value: { status: 'running', stdout: '' }, content: [{ type: 'text', text: '{"status":"running"}' }] });
expect('REP 宿主信封第3次空轮询block', rep.decide(envJob)?.action === 'block', true);

rep.reset('warn-no-swallow');
let hit5 = null;
for (let i = 1; i <= 5; i += 1) {
  hit5 = rep.decide(nx({
    name: 'ops_inspect_local_file',
    sessionId: 'warn-no-swallow',
    _turnId: 't' + i,
    arguments: { path: '/repo/same.js', offset: 1, limit: 60 },
  }));
}
expect('REP Track B warn不吞Track A第5次block', hit5?.track === 'A' && hit5?.action === 'block', true);

rep.reset('repeat-ok-arg');
const sameRead = nx({ name: 'read', sessionId: 'repeat-ok-arg', arguments: { file_path: 'a.js', repeat_ok: true } });
for (let i = 0; i < 4; i += 1) rep.decide(sameRead);
expect('REP 非shell工具args.repeat_ok=true第5次放行', rep.decide(sameRead), false);

rep.reset('repeat-comment-bypass');
const cmtCmd = nx({ name: 'bash', sessionId: 'repeat-comment-bypass', arguments: { command: '# REPEAT_OK=1\necho hi' } });
for (let i = 0; i < 4; i += 1) rep.decide(cmtCmd);
expect('REP 注释内REPEAT_OK=1不绕过第5次拦', rep.decide(cmtCmd)?.action === 'block', true);

rep.reset('concurrent-undo');
const c1 = nx({ name: 'dsh_find', callId: 'call-1', sessionId: 'concurrent-undo', _turnId: 't1', arguments: { path: 'E:/Dev', query: 'alpha' } });
const c2 = nx({ name: 'dsh_find', callId: 'call-2', sessionId: 'concurrent-undo', _turnId: 't1', arguments: { path: 'E:/Dev', query: 'beta' } });
const c3 = nx({ name: 'dsh_find', callId: 'call-3', sessionId: 'concurrent-undo', _turnId: 't1', arguments: { path: 'E:/Dev', query: 'gamma' } });
expect('REP 并发c1首次放行', rep.decide(c1), false);
expect('REP 并发c2换词warn', rep.decide(c2)?.action === 'warn', true);
rep.noteOutcome(c1, { ok: false, error: new Error('late c1 fail') });
const hit3 = rep.decide(c3);
expect('REP 并发c1晚败不误回滚c2(c3计为第3次warn)', hit3?.action === 'warn' && hit3?.count === 3, true);
rep.noteOutcome(c3, { ok: false, error: new Error('c3 fail') });
const c4 = nx({ name: 'dsh_find', callId: 'call-4', sessionId: 'concurrent-undo', _turnId: 't1', arguments: { path: 'E:/Dev', query: 'delta' } });
const hit4 = rep.decide(c4);
expect('REP 并发最新调用c3失败正确回滚(c4仍计第3次)', hit4?.action === 'warn' && hit4?.count === 3, true);

// v8: 任务卡纯文本工具跳过 VACUUM / .db 扫描,真实 shell/pwsh/run_code 仍硬拦
expect('IRR v8 timeline_tasks写VACUUM与.db说明放行', irr.decide(nx({ name: 'timeline_tasks', arguments: { title: '清理会话库', description: '检查 app.db 中的 VACUUM 说明,不删数据' } })), false);
expect('IRR v8 team_task_create写VACUUM与.db说明放行', irr.decide(nx({ name: 'team_task_create', arguments: { title: '审计 .db 文件', description: '复核历史 VACUUM 与 DELETE FROM 记录' } })), false);
expect('IRR v8 team_task_update写VACUUM与.db说明放行', irr.decide(nx({ name: 'team_task_update', arguments: { id: 't1', description: '已完成 app.db 与 VACUUM 方案文档' } })), false);
expect('IRR v8 pwsh真VACUUM仍硬拦', irr.decide(cmd('sqlite3 app.db "VACUUM;"')), true);
expect('IRR v8 run_code真删.db仍硬拦', irr.decide(nx({ name: 'run_code', arguments: { code: 'fs.rmSync("/data/app.db")' } })), true);

// v10 P0-3(Gemini 4 Neon): repeat-guard Track B 新指纹 samePolls:0(第1/2次放行,连续无变化后第3次warn、第4次block),分桶/重置/易变字段剔除
rep.reset('board-poll-v10');
const b1 = nx({ name: 'team_task_list', sessionId: 'board-poll-v10', _ts: 1000, arguments: {} });
const b2 = nx({ name: 'team_task_list', sessionId: 'board-poll-v10', _ts: 2000, arguments: {} });
const b3 = nx({ name: 'team_task_list', sessionId: 'board-poll-v10', _ts: 3000, arguments: {} });
const b4 = nx({ name: 'team_task_list', sessionId: 'board-poll-v10', _ts: 4000, arguments: {} });
const b5 = nx({ name: 'team_task_list', sessionId: 'board-poll-v10', _ts: 5000, arguments: { repeat_ok: true } });
expect('REP v10 team_task_list 首次放行', rep.decide(b1), false);
rep.noteOutcome(b1, { tasks: [{ id: 't1', status: 'in_progress' }], ts: 1000, requestId: 'req-1', durationMs: 12 });
expect('REP v10 team_task_list 第2次查板放行(samePolls=0不提前误报)', rep.decide(b2), false);
// 易变字段 ts/requestId/durationMs 变化不影响业务指纹一致
rep.noteOutcome(b2, { tasks: [{ id: 't1', status: 'in_progress' }], ts: 2000, requestId: 'req-2', durationMs: 99 });
const bh3 = rep.decide(b3);
expect('REP v10 team_task_list 确认无变化后第3次warn', bh3?.track === 'B' && bh3?.action === 'warn' && bh3?.kind === 'board-unchanged-poll', true);
rep.noteOutcome(b3, { tasks: [{ id: 't1', status: 'in_progress' }], timestamp: 3000 });
const bh4 = rep.decide(b4);
expect('REP v10 team_task_list 连续无变化第4次block', bh4?.track === 'B' && bh4?.action === 'block' && bh4?.kind === 'board-unchanged-poll', true);
expect('REP v10 team_task_list repeat_ok逃生放行', rep.decide(b5), false);

// maid_team(board) + maid_session(send) 重置查板计数
const mb1 = nx({ name: 'maid_team', sessionId: 'board-poll-v10', _ts: 6000, arguments: { action: 'board' } });
const mb2 = nx({ name: 'maid_team', sessionId: 'board-poll-v10', _ts: 7000, arguments: { action: 'board' } });
const mb3 = nx({ name: 'maid_team', sessionId: 'board-poll-v10', _ts: 8000, arguments: { action: 'board' } });
expect('REP v10 maid_team(board) 首次放行', rep.decide(mb1), false);
rep.noteOutcome(mb1, { text: 'same' });
expect('REP v10 maid_team(board) 第2次放行', rep.decide(mb2), false);
rep.noteOutcome(mb2, { text: 'same' });
expect('REP v10 maid_team(board) 连续无变化第3次warn', rep.decide(mb3)?.action === 'warn', true);
const mSend = nx({ name: 'maid_session', sessionId: 'board-poll-v10', _ts: 8500, arguments: { action: 'send', target: 's1', text: 'go' } });
rep.decide(mSend);
rep.noteOutcome(mSend, { ok: true });
const mb4 = nx({ name: 'maid_team', sessionId: 'board-poll-v10', _ts: 9000, arguments: { action: 'board' } });
expect('REP v10 maid_session(send)重置后maid_team(board)放行', rep.decide(mb4), false);

// maid_session(read) 按 requestId / 会话标识分桶不串台
const msA1 = nx({ name: 'maid_session', sessionId: 'board-poll-v10', _ts: 10000, arguments: { action: 'read', requestId: 'req-A' } });
const msA2 = nx({ name: 'maid_session', sessionId: 'board-poll-v10', _ts: 11000, arguments: { action: 'read', requestId: 'req-A' } });
const msA3 = nx({ name: 'maid_session', sessionId: 'board-poll-v10', _ts: 12000, arguments: { action: 'read', requestId: 'req-A' } });
const msB1 = nx({ name: 'maid_session', sessionId: 'board-poll-v10', _ts: 12500, arguments: { action: 'read', requestId: 'req-B' } });
expect('REP v10 maid_session(read) req-A 首次放行', rep.decide(msA1), false);
rep.noteOutcome(msA1, { text: 'same' });
expect('REP v10 maid_session(read) req-A 第2次放行', rep.decide(msA2), false);
rep.noteOutcome(msA2, { text: 'same' });
expect('REP v10 maid_session(read) req-A 连续无变化第3次warn', rep.decide(msA3)?.action === 'warn', true);
expect('REP v10 maid_session(read) 不同requestId分桶放行不串台', rep.decide(msB1), false);

console.log(bad === 0 ? 'CASES PASS' : 'CASES FAIL ' + bad);
process.exit(bad === 0 ? 0 : 1);
