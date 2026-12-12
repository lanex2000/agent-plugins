/**
 * 做什么:test/irreversible-repeat.cases.mjs——不可逆闸与重复闸的探针(该拦必拦,该放必放)
 * 入口:node test/irreversible-repeat.cases.mjs
 * 判据:全PASS且退出码0;红＝任一用例与期望不符
 * 变更:2026-11-25建(两道新闸入库自带探针)
 * 2026-12-01(Gemini 4 Neon): 第二阶段收口——同步更新repeat阈值5与run_code普通rmSync/unlink/rmtree放行断言,保留删.db硬拦
 * 2026-12-03(Gemini 4 Neon): 同步job_output移出永久EXEMPT改为B轨空轮询硬闸(1-2次warn/第3次block/新输出清零),保留maid_ask豁免
 * 2026-12-12(Gemini 4 Neon): 补充# IRREVERSIBLE_OK=1与//注释绕过硬拦用例及REPEAT_OK注释不绕过校验
 * ⚠ 踩过:探针必须在同一进程里逐例reset,否则重复闸的连续计数会串味
 */
import * as irr from '../lib/components/irreversible-guard.js';
import * as rep from '../lib/components/repeat-guard.js';
import { normalizeExec as nx } from '../lib/guards/index.js';

let bad = 0;
function expect(label, got, want) {
  const ok = Boolean(got) === want;
  if (!ok) { bad += 1; console.log('FAIL ' + label + ' 期望' + want + ' 实得' + Boolean(got)); }
  else console.log('PASS ' + label);
}

const cmd = (s) => nx({ name: 'pwsh', arguments: { command: s } });

expect('IRR DELETE FROM', irr.decide(cmd('sqlite3 a.db "DELETE FROM sessions"')), true);
expect('IRR VACUUM', irr.decide(cmd('VACUUM;')), true);
expect('IRR DROP TABLE', irr.decide(cmd('DROP TABLE msg')), true);
expect('IRR 删库文件', irr.decide(cmd("Remove-Item 'D:\\x\\msg.db' -Force")), true);
expect('IRR 普通删目录放行', irr.decide(cmd('rm -rf build')), false);
expect('IRR 显式放行', irr.decide(cmd('DELETE FROM t -- IRREVERSIBLE_OK=清测试库')), false);
// 2026-12-01(Gemini 4 Neon): 放行单测teardown与普通临时清理脚本,仅守住删库文件(.db/.sqlite)与SQL/清盘
expect('IRR run_code 普通fs.rmSync放行', irr.decide(nx({ name: 'run_code', arguments: { code: 'fs.rmSync("/tmp/a", { recursive: true })' } })), false);
expect('IRR run_code 普通unlinkSync放行', irr.decide(nx({ name: 'run_code', arguments: { code: 'unlinkSync("a.txt")' } })), false);
expect('IRR ops_bash 普通shutil.rmtree放行', irr.decide(nx({ name: 'ops_bash', arguments: { command: 'python3 -c "import shutil; shutil.rmtree(\'x\')"' } })), false);
expect('IRR run_code 删.db库文件仍拦', irr.decide(nx({ name: 'run_code', arguments: { code: 'fs.rmSync("/data/app.sqlite")' } })), true);
expect('IRR 非执行工具maid_ask放行', irr.decide(nx({ name: 'maid_ask', arguments: { text: '别跑 fs.rmSync 或 DROP TABLE' } })), false);
expect('IRR run_code 删库显式放行', irr.decide(nx({ name: 'run_code', arguments: { code: 'const IRREVERSIBLE_OK = "清理";\nfs.rmSync("/data/app.db")' } })), false);
// 2026-12-12(Gemini 4 Neon): 注释绕过硬拦(# 与 // 注释内的 IRREVERSIBLE_OK 无效)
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
// 2026-12-07(Gemini 4 Neon): 宿主信封解包空轮询 + Track B warn 不吞 Track A block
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

// 2026-12-08(Gemini 4 Neon): hasRepeatOk 支持非 shell 工具 args.repeat_ok / args.REPEAT_OK
rep.reset('repeat-ok-arg');
const sameRead = nx({ name: 'read', sessionId: 'repeat-ok-arg', arguments: { file_path: 'a.js', repeat_ok: true } });
for (let i = 0; i < 4; i += 1) rep.decide(sameRead);
expect('REP 非shell工具args.repeat_ok=true第5次放行', rep.decide(sameRead), false);

// 2026-12-12(Gemini 4 Neon): 注释内 REPEAT_OK=1 不绕过重复闸
rep.reset('repeat-comment-bypass');
const cmtCmd = nx({ name: 'bash', sessionId: 'repeat-comment-bypass', arguments: { command: '# REPEAT_OK=1\necho hi' } });
for (let i = 0; i < 4; i += 1) rep.decide(cmtCmd);
expect('REP 注释内REPEAT_OK=1不绕过第5次拦', rep.decide(cmtCmd)?.action === 'block', true);

// 2026-12-12(P1): 同会话并发 PTC 调用按 callId 隔离 undo,前序失败不得误回滚后序状态
rep.reset('concurrent-undo');
const c1 = nx({ name: 'dsh_find', callId: 'call-1', sessionId: 'concurrent-undo', _turnId: 't1', arguments: { path: 'E:/Dev', query: 'alpha' } });
const c2 = nx({ name: 'dsh_find', callId: 'call-2', sessionId: 'concurrent-undo', _turnId: 't1', arguments: { path: 'E:/Dev', query: 'beta' } });
const c3 = nx({ name: 'dsh_find', callId: 'call-3', sessionId: 'concurrent-undo', _turnId: 't1', arguments: { path: 'E:/Dev', query: 'gamma' } });
expect('REP 并发c1首次放行', rep.decide(c1), false);
expect('REP 并发c2换词warn', rep.decide(c2)?.action === 'warn', true);
// c1 晚于 c2 返回失败:不得把 c2 推进的状态误回滚掉
rep.noteOutcome(c1, { ok: false, error: new Error('late c1 fail') });
const hit3 = rep.decide(c3);
expect('REP 并发c1晚败不误回滚c2(c3计为第3次warn)', hit3?.action === 'warn' && hit3?.count === 3, true);
// c3 自身失败(最新写入者)可正常回滚
rep.noteOutcome(c3, { ok: false, error: new Error('c3 fail') });
const c4 = nx({ name: 'dsh_find', callId: 'call-4', sessionId: 'concurrent-undo', _turnId: 't1', arguments: { path: 'E:/Dev', query: 'delta' } });
const hit4 = rep.decide(c4);
expect('REP 并发最新调用c3失败正确回滚(c4仍计第3次)', hit4?.action === 'warn' && hit4?.count === 3, true);

console.log(bad === 0 ? 'CASES PASS' : 'CASES FAIL ' + bad);
process.exit(bad === 0 ? 0 : 1);
