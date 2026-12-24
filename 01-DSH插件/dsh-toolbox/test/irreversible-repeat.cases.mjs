/**
 * 做什么:test/irreversible-repeat.cases.mjs——不可逆闸与重复闸的探针(该拦必拦,该放必放)
 * 入口:node test/irreversible-repeat.cases.mjs
 * 判据:全PASS且退出码0;红=任一用例与期望不符
 * 变更:2026-11-25建(两道新闸入库自带探针)
 * 2026-12-12: 同步一次性提问票契约(禁裸填IRREVERSIBLE_OK),补续行符/管道删库/fs.rm/fs.unlink/heredoc边界与defaultMode回归
 * 2026-12-22(Gemini 4 Neon): 新增严格模式未修改文件同区间/子区间重复读回归用例(真实临时文件,5min窗,>=2次block,禁repeat_ok绕过,写/删/改盘失效)
 * 2026-12-22(Gemini 4 Neon): 补全6类红队绕过与4类防误伤/防崩溃/PTC边界回归用例(跨片拼接/EOF扩界/view归一/symlink归一/ops_read_files夹带不污染/空ops_batch不清缓存/同size+同mtime sha1放行/跨会话失效/decide(null)/非法limit/PTC内层豁免)
 * ⚠ 踩过:探针必须在同一进程里逐例reset,否则重复闸的连续计数会串味
 */
import { mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
expect('IRR 通用gate票不绕过irreversible', irr.check(cmd('DROP TABLE msg', 'irr-s2')), true);
expect('IRR 只读检索接安全管道放行', irr.decide(cmd('rg "DELETE FROM" a.log | head -n 5')), false);
expect('IRR 非SQL语境裸vacuum放行', irr.decide(cmd('echo cleanup vacuum cleaner')), false);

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

// 2026-12-22(Gemini 4 Neon): 严格模式未修改文件同区间/子区间重复读取硬拦截(5min窗,>=2次直接block,禁repeat_ok绕过)
const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-rep-strict-'));
try {
  const fileA = join(tmpDir, 'docA.md');
  const fileB = join(tmpDir, 'docB.md');
  const mkLines = (tag) => Array.from({ length: 160 }, (_, i) => tag + '-line-' + (i + 1)).join('\n');
  writeFileSync(fileA, mkLines('A'));
  writeFileSync(fileB, mkLines('B'));

  // 1) A1-A2-A3-B1-B2-B3 多片交替循环:第1轮全部放行,第2轮全部直接block
  const sidLoop = 'read-strict-loop';
  rep.reset(sidLoop);
  const slices = [
    { file_path: fileA, offset: 1, limit: 50 },
    { file_path: fileA, offset: 51, limit: 50 },
    { file_path: fileA, offset: 101, limit: 50 },
    { file_path: fileB, offset: 1, limit: 50 },
    { file_path: fileB, offset: 51, limit: 50 },
    { file_path: fileB, offset: 101, limit: 50 },
  ];
  let r1AnyHit = false;
  for (let i = 0; i < slices.length; i += 1) {
    if (rep.check(nx({ name: 'read', sessionId: sidLoop, _ts: 1000 + i * 100, arguments: slices[i] }))) {
      r1AnyHit = true;
    }
  }
  expect('REP strict A1-A2-A3-B1-B2-B3 第1轮不重叠分片零误伤', r1AnyHit, false);

  let r2AllBlock = true;
  for (let i = 0; i < slices.length; i += 1) {
    const res = rep.check(nx({ name: 'read', sessionId: sidLoop, _ts: 2000 + i * 100, arguments: slices[i] }));
    if (!(res && res.source === 'repeat-guard' && res.action === 'block' && res.detail.includes('BLOCK read-unchanged-repeat'))) {
      r2AllBlock = false;
    }
  }
  expect('REP strict A1-A2-A3-B1-B2-B3 第2轮同区间直接block', r2AllBlock, true);

  // 2) 微调子区间(先读 1-100,再读 10-80)直接block
  const sidSub = 'read-strict-sub';
  rep.reset(sidSub);
  expect('REP strict 先读1-100首次放行', rep.check(nx({ name: 'read', sessionId: sidSub, _ts: 1000, arguments: { file_path: fileA, offset: 1, limit: 100 } })), false);
  const subHit = rep.check(nx({ name: 'read', sessionId: sidSub, _ts: 2000, arguments: { file_path: fileA, start_line: 10, end_line: 80 } }));
  expect('REP strict 微调子区间10-80直接block', subHit?.action === 'block' && subHit?.detail?.includes('10-80'), true);

  // 3) repeat_ok: true 与 REPEAT_OK=1 对未修改真实文件无法绕过
  const okArgHit = rep.check(nx({ name: 'read', sessionId: sidSub, _ts: 3000, arguments: { file_path: fileA, offset: 1, limit: 100, repeat_ok: true } }));
  expect('REP strict repeat_ok:true无法绕过未修改重复读', okArgHit?.action === 'block', true);
  const prevEnv = process.env.REPEAT_OK;
  process.env.REPEAT_OK = '1';
  try {
    const okEnvHit = rep.check(nx({ name: 'read', sessionId: sidSub, _ts: 4000, arguments: { file_path: fileA, offset: 1, limit: 100 } }));
    expect('REP strict REPEAT_OK=1无法绕过未修改重复读', okEnvHit?.action === 'block', true);
  } finally {
    if (prevEnv === undefined) delete process.env.REPEAT_OK;
    else process.env.REPEAT_OK = prevEnv;
  }

  // 4) 超5分钟(300_000ms)窗口过期放行
  expect('REP strict 超5分钟窗口后允许重读', rep.check(nx({ name: 'read', sessionId: sidSub, _ts: 305_000, arguments: { file_path: fileA, offset: 1, limit: 100 } })), false);

  // 5) edit/write_file 写事件立即失效放行(即使磁盘未真改)
  rep.check(nx({ name: 'edit', sessionId: sidSub, _ts: 306_000, arguments: { file_path: fileA, old_string: 'x', new_string: 'y' } }));
  expect('REP strict edit写事件后重读立即失效放行', rep.check(nx({ name: 'read', sessionId: sidSub, _ts: 306_500, arguments: { file_path: fileA, offset: 1, limit: 100 } })), false);

  // 6) 磁盘文件真实修改(mtime/size改变)后重读放行
  expect('REP strict 未改盘二次重读仍block', rep.check(nx({ name: 'read', sessionId: sidSub, _ts: 307_000, arguments: { file_path: fileA, offset: 1, limit: 100 } }))?.action === 'block', true);
  writeFileSync(fileA, mkLines('A') + '\nmodified-tail\n');
  const future = new Date(Date.now() + 2000);
  utimesSync(fileA, future, future);
  expect('REP strict 磁盘修改后重读立即放行', rep.check(nx({ name: 'read', sessionId: sidSub, _ts: 308_000, arguments: { file_path: fileA, offset: 1, limit: 100 } })), false);

  // 7) ops_read_files 批量:任意项命中即整批拦(any-hit block),且未命中的新文件不写入缓存
  const sidBatch = 'read-strict-batch';
  rep.reset(sidBatch);
  expect('REP strict ops_read_files首读fileA放行', rep.check(nx({ name: 'read', sessionId: sidBatch, _ts: 1000, arguments: { file_path: fileA, offset: 1, limit: 50 } })), false);
  const baitHit = rep.check(nx({ name: 'ops_read_files', sessionId: sidBatch, _ts: 2000, arguments: { files: [{ path: fileA, offset: 1, limit: 50 }, { path: fileB, offset: 1, limit: 50 }] } }));
  expect('REP strict ops_read_files夹带已读项直接block', baitHit?.action === 'block' && baitHit?.message?.includes('doca.md'), true);
  expect('REP strict ops_read_files被拦后未读fileB未污染缓存仍可单读', rep.check(nx({ name: 'read', sessionId: sidBatch, _ts: 2500, arguments: { file_path: fileB, offset: 1, limit: 50 } })), false);
  const dirtyBatchHit = rep.check(nx({ name: 'ops_read_files', sessionId: sidBatch, _ts: 3000, arguments: { files: ['', null, { path: fileA, offset: 1, limit: 50 }] } }));
  expect('REP strict ops_read_files含空/无效项不绕过已读项拦截', dirtyBatchHit?.action === 'block', true);

  // 8) 跨片拼接绕过: [1,100] + [101,200] 合并为 [1,200], 再读 [50,150] 必拦
  const fileLong = join(tmpDir, 'long.md');
  writeFileSync(fileLong, Array.from({ length: 240 }, (_, i) => 'L-' + (i + 1)).join('\n'));
  const sidMerge = 'read-strict-merge';
  rep.reset(sidMerge);
  expect('REP strict 跨片首读1-100放行', rep.check(nx({ name: 'read', sessionId: sidMerge, _ts: 1000, arguments: { file_path: fileLong, offset: 1, limit: 100 } })), false);
  expect('REP strict 跨片邻接读101-200放行', rep.check(nx({ name: 'read', sessionId: sidMerge, _ts: 1500, arguments: { file_path: fileLong, offset: 101, limit: 100 } })), false);
  expect('REP strict 跨片拼接后读50-150直接block', rep.check(nx({ name: 'read', sessionId: sidMerge, _ts: 2000, arguments: { file_path: fileLong, offset: 50, limit: 101 } }))?.action === 'block', true);

  // 9) 微调扩界绕过(EOF钳制): 150行文件先读[1,200], 再读[1,201]或无limit全量均直接block
  const file150 = join(tmpDir, 'eof150.md');
  writeFileSync(file150, Array.from({ length: 150 }, (_, i) => 'E-' + (i + 1)).join('\n'));
  const sidEof = 'read-strict-eof';
  rep.reset(sidEof);
  expect('REP strict EOF钳制150行文件首读1-200放行', rep.check(nx({ name: 'read', sessionId: sidEof, _ts: 1000, arguments: { file_path: file150, offset: 1, limit: 200 } })), false);
  expect('REP strict EOF钳制扩界1-201直接block', rep.check(nx({ name: 'read', sessionId: sidEof, _ts: 2000, arguments: { file_path: file150, offset: 1, limit: 201 } }))?.action === 'block', true);
  expect('REP strict EOF钳制无limit全量读直接block', rep.check(nx({ name: 'read', sessionId: sidEof, _ts: 3000, arguments: { file_path: file150 } }))?.action === 'block', true);

  // 10) view/mode 白名单归一: custom1/default/text 统一归默认桶 '', 白名单 outline 独立
  const sidView = 'read-strict-view';
  rep.reset(sidView);
  expect('REP strict view默认首读放行', rep.check(nx({ name: 'read', sessionId: sidView, _ts: 1000, arguments: { file_path: file150, offset: 1, limit: 50 } })), false);
  expect('REP strict mode:custom1归一默认桶直接block', rep.check(nx({ name: 'read', sessionId: sidView, _ts: 1500, arguments: { file_path: file150, offset: 1, limit: 50, mode: 'custom1' } }))?.action === 'block', true);
  expect('REP strict view:text归一默认桶直接block', rep.check(nx({ name: 'read', sessionId: sidView, _ts: 2000, arguments: { file_path: file150, offset: 1, limit: 50, view: 'text' } }))?.action === 'block', true);
  expect('REP strict 白名单view:outline独立放行', rep.check(nx({ name: 'read', sessionId: sidView, _ts: 2500, arguments: { file_path: file150, offset: 1, limit: 50, view: 'outline' } })), false);

  // 11) 符号链接路径归一: link -> target 命中同一规范键
  const fileLink = join(tmpDir, 'docA-link.md');
  let symlinkOk = false;
  try {
    symlinkSync(fileA, fileLink);
    symlinkOk = true;
  } catch {
    symlinkOk = false;
  }
  if (symlinkOk) {
    const sidSym = 'read-strict-symlink';
    rep.reset(sidSym);
    expect('REP strict symlink原文件首读放行', rep.check(nx({ name: 'read', sessionId: sidSym, _ts: 1000, arguments: { file_path: fileA, offset: 1, limit: 50 } })), false);
    expect('REP strict symlink经软链重读直接block', rep.check(nx({ name: 'read', sessionId: sidSym, _ts: 1500, arguments: { file_path: fileLink, offset: 1, limit: 50 } }))?.action === 'block', true);
    rep.check(nx({ name: 'edit', sessionId: sidSym, _ts: 2000, arguments: { file_path: fileLink, old_string: 'x', new_string: 'y' } }));
    expect('REP strict symlink经软链edit失效原文件放行', rep.check(nx({ name: 'read', sessionId: sidSym, _ts: 2500, arguments: { file_path: fileA, offset: 1, limit: 50 } })), false);
  }

  // 12) 空/只读 ops_batch 不清空全局 readSlices; 含写操作且有路径仅失效目标路径
  const sidOps = 'read-strict-ops';
  rep.reset(sidOps);
  expect('REP strict ops_batch测试首读fileA放行', rep.check(nx({ name: 'read', sessionId: sidOps, _ts: 1000, arguments: { file_path: fileA, offset: 1, limit: 50 } })), false);
  expect('REP strict ops_batch测试首读fileB放行', rep.check(nx({ name: 'read', sessionId: sidOps, _ts: 1100, arguments: { file_path: fileB, offset: 1, limit: 50 } })), false);
  rep.check(nx({ name: 'ops_batch', sessionId: sidOps, _ts: 1200, arguments: { ops: [] } }));
  expect('REP strict 空ops_batch后重读fileA仍block', rep.check(nx({ name: 'read', sessionId: sidOps, _ts: 1300, arguments: { file_path: fileA, offset: 1, limit: 50 } }))?.action === 'block', true);
  rep.check(nx({ name: 'ops_batch', sessionId: sidOps, _ts: 1400, arguments: { ops: [{ type: 'read', path: fileA }] } }));
  expect('REP strict 只读ops_batch后重读fileA仍block', rep.check(nx({ name: 'read', sessionId: sidOps, _ts: 1500, arguments: { file_path: fileA, offset: 1, limit: 50 } }))?.action === 'block', true);
  rep.check(nx({ name: 'ops_batch', sessionId: sidOps, _ts: 1600, arguments: { ops: [{ type: 'edit', path: fileA, old_string: 'a', new_string: 'b' }] } }));
  expect('REP strict 含写ops_batch仅失效目标fileA放行', rep.check(nx({ name: 'read', sessionId: sidOps, _ts: 1700, arguments: { file_path: fileA, offset: 1, limit: 50 } })), false);
  expect('REP strict 含写ops_batch不误清无关fileB仍block', rep.check(nx({ name: 'read', sessionId: sidOps, _ts: 1800, arguments: { file_path: fileB, offset: 1, limit: 50 } }))?.action === 'block', true);

  // 13) 同 size + 同 mtime 改写防误拦(sha1 内容指纹)
  const fileSame = join(tmpDir, 'same-size.txt');
  writeFileSync(fileSame, '你好');
  const fixedStat = statSync(fileSame);
  const sidSha = 'read-strict-sha1';
  rep.reset(sidSha);
  expect('REP strict 同size同mtime首读你好放行', rep.check(nx({ name: 'read', sessionId: sidSha, _ts: 1000, arguments: { file_path: fileSame } })), false);
  expect('REP strict 同size同mtime未改重读block', rep.check(nx({ name: 'read', sessionId: sidSha, _ts: 1500, arguments: { file_path: fileSame } }))?.action === 'block', true);
  writeFileSync(fileSame, '再见');
  utimesSync(fileSame, fixedStat.atime, fixedStat.mtime);
  expect('REP strict 同size同mtime改写再见sha1变化放行', rep.check(nx({ name: 'read', sessionId: sidSha, _ts: 2000, arguments: { file_path: fileSame } })), false);

  // 14) 跨会话写失效: maid2 编辑 fileA 后 maid1 重读立即放行
  const sidM1 = 'read-strict-m1';
  const sidM2 = 'read-strict-m2';
  rep.reset(sidM1);
  rep.reset(sidM2);
  expect('REP strict maid1首读fileA放行', rep.check(nx({ name: 'read', sessionId: sidM1, _ts: 1000, arguments: { file_path: fileA, offset: 1, limit: 50 } })), false);
  rep.check(nx({ name: 'edit', sessionId: sidM2, _ts: 1500, arguments: { file_path: fileA, old_string: 'x', new_string: 'y' } }));
  expect('REP strict maid2 edit后maid1重读fileA放行', rep.check(nx({ name: 'read', sessionId: sidM1, _ts: 2000, arguments: { file_path: fileA, offset: 1, limit: 50 } })), false);

  // 15) PTC run_code 内部读(exec.parent!=null)豁免严拦,保 read-cache 非破坏性契约
  const sidPtc = 'read-strict-ptc';
  rep.reset(sidPtc);
  expect('REP strict PTC内层首读放行', rep.check(nx({ name: 'read', sessionId: sidPtc, parent: { id: 'rc-1' }, _ts: 1000, arguments: { file_path: fileA, offset: 1, limit: 50 } })), false);
  expect('REP strict PTC内层重复读不走硬拦(交read-cache处理)', rep.check(nx({ name: 'read', sessionId: sidPtc, parent: { id: 'rc-1' }, _ts: 1500, arguments: { file_path: fileA, offset: 1, limit: 50 } })), false);

  // 16) 空值与脏参数防崩溃/防误杀
  expect('REP decide(null)不崩溃返回null', rep.decide(null), false);
  rep.noteOutcome(null, {});
  expect('REP bash _cmd=undefined不崩溃', rep.decide({ _tool: 'bash', sessionId: 'dirty-bash', arguments: {} }), false);
  const sidDirty = 'read-strict-dirty';
  rep.reset(sidDirty);
  expect('REP strict 非法负数limit跳过记录不误杀', rep.check(nx({ name: 'read', sessionId: sidDirty, _ts: 1000, arguments: { file_path: fileA, offset: 1, limit: -5 } })), false);
  expect('REP strict 非法NaN limit跳过记录不误杀', rep.check(nx({ name: 'read', sessionId: sidDirty, _ts: 1200, arguments: { file_path: fileA, offset: 1, limit: 'abc' } })), false);
  expect('REP strict 非法limit后正常分片仍放行', rep.check(nx({ name: 'read', sessionId: sidDirty, _ts: 1500, arguments: { file_path: fileA, offset: 1, limit: 50 } })), false);
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}

console.log(bad === 0 ? 'CASES PASS' : 'CASES FAIL ' + bad);
process.exit(bad === 0 ? 0 : 1);
