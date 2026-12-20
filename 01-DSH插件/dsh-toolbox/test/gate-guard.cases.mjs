/**
 * 做什么:test/gate-guard.cases.mjs —— 重门禁硬闸探针:三仓(AB/DSH/反重力)本地测试与门禁无逃生口硬拦、CI触发须真审批票、白名单放行、女仆子格一律硬拦、主格一次性审批票放行与jsonl留痕
 * 入口:node test/gate-guard.cases.mjs
 * 判据:末行CASES PASS且退出码0;红=三仓本地测试漏拦/可绕过/CI无票放行/误杀/子格逃生/裸填暗号放行/留痕缺失
 * 变更:2026-12-03(Gemini 4 Neon): 新建重门禁硬闸全量单测
 * 2026-12-12: 同步一次性票据契约、默认强制提问票、移除子格超限fail-open、补命令替换/yarn/bun/全局sid/heredoc回归
 * 2026-12-16: 同步三仓(AB/DSH/反重力/dsh-scratch)本地测试与门禁无逃生口硬拦、gh workflow run/dispatches审批票与py_compile白名单用例
 * ⚠ 踩过:DSH_GATE_MODES与GATE_GUARD_LOG_DIR须在动态import guards/index.js前设定
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dayStamp } from '../../_shared/core/obs-writer.mjs';
import * as gate from '../lib/components/gate-guard.js';

const LOG_DIR = mkdtempSync(join(tmpdir(), 'dsh-gate-guard-test-'));
const MODES_FILE = join(LOG_DIR, 'gate-modes.json');
process.env.GATE_GUARD_LOG_DIR = LOG_DIR;
writeFileSync(MODES_FILE, JSON.stringify({ 'dsh-guards': { 'gate-guard': 'block' } }), 'utf8');
process.env.DSH_GATE_MODES = MODES_FILE;
const idx = await import('../lib/guards/index.js');
const nx = idx.normalizeExec;

let bad = 0;
let total = 0;
function expect(label, got, want) {
  total += 1;
  const ok = got === want;
  if (!ok) { bad += 1; console.log('FAIL ' + label + ' 期望' + want + ' 实得' + got); }
  else console.log('PASS ' + label);
}

const leadCmd = (s, tool = 'ops_bash', extra = {}) => nx({ name: tool, arguments: { command: s, ...(extra.args || {}) }, sessionId: 'lead-s1', ...extra });
const subCmd = (s, extra = {}) => nx({ name: 'ops_bash', arguments: { command: s, ...(extra.args || {}) }, sessionId: 'sub-s1', agent: { isSubagent: true, preset: 'maid1', ...extra } });

try {
  gate.resetCounters();

  // 1.重门禁命令命中正例(非三仓重门禁,主格无票必拦)
  expect('HEAVY run-gates.mjs拦', Boolean(gate.check(leadCmd('node _gates/run-gates.mjs --full'))), true);
  expect('HEAVY run-gates.py拦', Boolean(gate.check(leadCmd('python -X utf8 _gates/run-gates.py'))), true);
  expect('HEAVY run-all-gates.py拦', Boolean(gate.check(leadCmd('python scripts/run-all-gates.py'))), true);
  expect('HEAVY plugin-lint.mjs拦', Boolean(gate.check(leadCmd('node _gates/plugin-lint.mjs .'))), true);
  expect('HEAVY textlint.mjs拦', Boolean(gate.check(leadCmd('node _gates/textlint.mjs other-pkg'))), true);
  expect('HEAVY npm run check拦', Boolean(gate.check(leadCmd('npm run check'))), true);
  expect('HEAVY yarn run check拦', Boolean(gate.check(leadCmd('yarn run check'))), true);
  expect('HEAVY bun run check拦', Boolean(gate.check(leadCmd('bun run check'))), true);
  expect('HEAVY yarn check拦', Boolean(gate.check(leadCmd('yarn check'))), true);
  expect('HEAVY bun check拦', Boolean(gate.check(leadCmd('bun check'))), true);
  expect('HEAVY ops_run_background拦', Boolean(gate.check(leadCmd('node _gates/run-gates.mjs', 'ops_run_background'))), true);

  const leadMsg = gate.check(leadCmd('node _gates/run-gates.mjs --full'))?.message || '';
  expect('MSG 主格提示含maid_ask与ask_user_question与GATE_RUN_OK=1', leadMsg.includes('maid_ask') && leadMsg.includes('ask_user_question') && leadMsg.includes('GATE_RUN_OK=1'), true);

  // 2.白名单与非门禁放行(白名单拒绝含$(或反引号的命令替换)
  expect('BLOCK node --check单文件硬拦(本地零检查)', Boolean(gate.check(leadCmd('node --check dsh-toolbox/lib/components/gate-guard.js'))), true);
  expect('BLOCK node --check检查cases文件硬拦(本地零检查)', Boolean(gate.check(leadCmd('node --check dsh-toolbox/test/gate-guard.cases.mjs'))), true);
  expect('BLOCK node --check检查run-gates本身硬拦(本地零检查)', Boolean(gate.check(leadCmd('node --check _gates/run-gates.mjs'))), true);
  expect('BLOCK python -m py_compile单文件硬拦(本地零检查)', Boolean(gate.check(leadCmd('python -m py_compile 02-AB侧/astrbot_plugin_foo/main.py'))), true);
  expect('BLOCK python3 -X utf8 -m py_compile单文件硬拦(本地零检查)', Boolean(gate.check(leadCmd('python3 -X utf8 -m py_compile astrbot_plugin_bar/app.py'))), true);
  expect('ALLOW gen-persona --write放行', gate.check(leadCmd('node maid-agent-team-dsh/scripts/gen-persona.mjs --write')), null);
  expect('ALLOW git commit消息含run-gates放行', gate.check(leadCmd('git commit -m "update run-gates.mjs"')), null);
  expect('ALLOW gh workflow list只读查询放行', gate.check(leadCmd('gh workflow list -R lanex2000/dsh-ab-plugins')), null);
  expect('ALLOW git add cases文件放行', gate.check(leadCmd('git add dsh-toolbox/test/gate-guard.cases.mjs')), null);
  expect('ALLOW git diff cases文件放行', gate.check(leadCmd('git diff dsh-toolbox/test/guards.cases.mjs')), null);
  expect('ALLOW git log check.mjs放行', gate.check(leadCmd('git log -n 5 -- dsh-toolbox/check.mjs')), null);
  expect('ALLOW git add pytest.ini放行', gate.check(leadCmd('git add 02-AB侧/astrbot_plugin_foo/pytest.ini')), null);
  expect('ALLOW git diff eslint.config.js放行', gate.check(leadCmd('git diff 01-DSH插件/eslint.config.js')), null);
  expect('ALLOW git diff vitest.config.ts放行', gate.check(leadCmd('git diff 04-Antigravity插件/vitest.config.ts')), null);
  expect('COMBO 白名单拼接重门禁仍拦', Boolean(gate.check(leadCmd('node --check a.js && node _gates/run-gates.mjs'))), true);
  expect('WL 含$()命令替换拒绝白名单并拦截', Boolean(gate.check(leadCmd('node --check $(node _gates/run-gates.mjs)'))), true);
  expect('WL 含反引号命令替换拒绝白名单并拦截', Boolean(gate.check(leadCmd('node --check `node _gates/run-gates.mjs`'))), true);

  // 2.5 三仓(AB / DSH / 反重力 / dsh-scratch)本地测试与门禁全硬拦,无任何逃生口
  expect('3REPO 单条cases.mjs硬拦', Boolean(gate.check(leadCmd('node dsh-toolbox/test/output-guard.cases.mjs'))), true);
  expect('3REPO selftest.mjs硬拦', Boolean(gate.check(leadCmd('node maid-agent-team-dsh/scripts/foo-selftest.mjs'))), true);
  expect('3REPO check.mjs硬拦', Boolean(gate.check(leadCmd('node dsh-toolbox/check.mjs'))), true);
  expect('3REPO check-surface.mjs硬拦', Boolean(gate.check(leadCmd('node maid-agent-team-dsh/scripts/check-surface.mjs --strict'))), true);
  expect('3REPO check-chain-pointer.mjs硬拦', Boolean(gate.check(leadCmd('node scripts/check-chain-pointer.mjs'))), true);
  expect('3REPO check-section-owners.mjs硬拦', Boolean(gate.check(leadCmd('node scripts/check-section-owners.mjs'))), true);
  expect('3REPO check-tool-hook-order.mjs硬拦', Boolean(gate.check(leadCmd('node maid-agent-team-dsh/scripts/check-tool-hook-order.mjs'))), true);
  expect('3REPO verify-sister-persona.mjs硬拦', Boolean(gate.check(leadCmd('node scripts/verify-sister-persona.mjs'))), true);
  expect('3REPO maid-check.mjs硬拦', Boolean(gate.check(leadCmd('node scripts/maid-check.mjs'))), true);
  expect('3REPO 反重力audit.mjs硬拦', Boolean(gate.check(leadCmd('node C:\\Users\\LANE\\.gemini\\config\\plugins\\context-guard\\scripts\\audit.mjs'))), true);
  expect('3REPO AB侧pytest路径硬拦', Boolean(gate.check(leadCmd('pytest -q 02-AB侧/astrbot_plugin_demo/tests'))), true);
  expect('3REPO AB侧pytest经cwd硬拦', Boolean(gate.check(leadCmd('pytest -q', 'ops_bash', { args: { cwd: 'C:\\Users\\LANE\\astrbot\\data\\plugins\\astrbot_plugin_foo' } }))), true);
  expect('3REPO AB侧unittest经cwd硬拦', Boolean(gate.check(leadCmd('python -m unittest discover', 'ops_bash', { args: { cwd: 'E:/Dev/02-AB侧/astrbot_plugin_foo' } }))), true);
  expect('3REPO DSH npm test经cwd硬拦', Boolean(gate.check(leadCmd('npm test', 'ops_bash', { args: { cwd: 'E:/Dev/DSH-Plugins/dsh-toolbox' } }))), true);
  expect('3REPO DSH pnpm test硬拦', Boolean(gate.check(leadCmd('pnpm --dir 01-DSH插件/dsh-toolbox test'))), true);
  expect('3REPO DSH pnpm check硬拦', Boolean(gate.check(leadCmd('pnpm -C dsh-toolbox check'))), true);
  expect('3REPO 反重力vitest经cwd硬拦', Boolean(gate.check(leadCmd('npx vitest run', 'ops_bash', { args: { cwd: 'E:/Dev/04-Antigravity插件/chief-partner' } }))), true);
  expect('3REPO 反重力jest硬拦', Boolean(gate.check(leadCmd('npx jest everything-search/test'))), true);
  expect('3REPO 反重力node --test硬拦', Boolean(gate.check(leadCmd('node --test Antigravity/context-guard/test.mjs'))), true);
  expect('3REPO DSH eslint硬拦', Boolean(gate.check(leadCmd('npx eslint dsh-ab-plugins/01-DSH插件'))), true);
  expect('3REPO dsh-scratch临时副本跑pytest硬拦', Boolean(gate.check(leadCmd('pytest -q E:/Dev/Cache/dsh-scratch/tmp-ab/tests'))), true);
  expect('3REPO dsh-scratch临时副本经cwd跑npm test硬拦', Boolean(gate.check(leadCmd('npm test', 'ops_bash', { args: { cwd: 'E:/Dev/Cache/dsh-scratch/20261216-copy' } }))), true);
  expect('3REPO for循环批量跑cases.mjs硬拦', Boolean(gate.check(leadCmd('for f in dsh-toolbox/test/*.cases.mjs; do node "$f"; done'))), true);
  expect('3REPO 带空格引号路径pnpm --dir test硬拦', Boolean(gate.check(leadCmd('pnpm --dir "E:/My Repo/01-DSH插件/dsh-toolbox" test'))), true);
  expect('3REPO npm t简写经cwd硬拦', Boolean(gate.check(leadCmd('npm t', 'ops_bash', { args: { cwd: 'E:/Dev/DSH-Plugins/dsh-toolbox' } }))), true);
  expect('3REPO pnpm t简写硬拦', Boolean(gate.check(leadCmd('pnpm --dir 01-DSH插件/dsh-toolbox t'))), true);
  expect('3REPO npm --prefix带空格引号t硬拦', Boolean(gate.check(leadCmd('npm --prefix "E:/My Repo/dsh-toolbox" t'))), true);

  // 三仓无任何逃生口:GATE_OK=1 / GATE_RUN_OK=1 / GATE_GUARD_OFF=1 / 审批票均不可绕过
  gate.markAskApproved('lead-s1', 'gate');
  const prevGateOk = process.env.GATE_OK;
  const prevGateRunOk = process.env.GATE_RUN_OK;
  const prevGateOff = process.env.GATE_GUARD_OFF;
  process.env.GATE_OK = '1';
  process.env.GATE_RUN_OK = '1';
  process.env.GATE_GUARD_OFF = '1';
  try {
    const hardHit1 = gate.check(leadCmd('GATE_OK=1 node dsh-toolbox/test/guards.cases.mjs'));
    const hardHit2 = gate.check(leadCmd('GATE_RUN_OK=1 node dsh-toolbox/check.mjs', 'ops_bash', { _requireAskTicket: false }));
    const hardHit3 = gate.check(leadCmd('GATE_GUARD_OFF=1 pytest -q astrbot_plugin_foo/tests'));
    const hardHit4 = gate.check(leadCmd('node .gemini/config/plugins/context-guard/scripts/audit.mjs'));
    expect('3REPO 带GATE_OK=1+审批票仍硬拦', Boolean(hardHit1 && hardHit1.message.includes('GitHub Actions CI')), true);
    expect('3REPO 带GATE_RUN_OK=1+_requireAskTicket:false仍硬拦', Boolean(hardHit2), true);
    expect('3REPO 带GATE_GUARD_OFF=1仍硬拦', Boolean(hardHit3), true);
    expect('3REPO 持审批票跑反重力audit.mjs仍硬拦', Boolean(hardHit4), true);
    const chainWithOff = idx.buildChain({}).find((c) => c.name === gate.NAME);
    expect('3REPO GATE_GUARD_OFF=1无法关闭gate-guard链挂载', Boolean(chainWithOff && chainWithOff.enabled === true), true);
  } finally {
    if (prevGateOk === undefined) delete process.env.GATE_OK; else process.env.GATE_OK = prevGateOk;
    if (prevGateRunOk === undefined) delete process.env.GATE_RUN_OK; else process.env.GATE_RUN_OK = prevGateRunOk;
    if (prevGateOff === undefined) delete process.env.GATE_GUARD_OFF; else process.env.GATE_GUARD_OFF = prevGateOff;
    gate.resetCounters();
  }

  // 2.55 no-backup-copy:禁止物理备份、before/目录与工作克隆(无逃生口),放行清理旧备份与git diff/stash/restore
  expect('BAK Copy-Item到before目录硬拦', Boolean(gate.check(leadCmd('Copy-Item E:\\Dev\\DSH-Plugins\\a.js E:\\Dev\\Cache\\before\\a.js'))), true);
  expect('BAK mkdir建before目录硬拦', Boolean(gate.check(leadCmd('mkdir E:\\Dev\\Cache\\before'))), true);
  expect('BAK cp .bak副本硬拦', Boolean(gate.check(leadCmd('cp a.js a.js.bak'))), true);
  expect('BAK Copy-Item -Recurse到dsh-scratch硬拦', Boolean(gate.check(leadCmd('Copy-Item -Recurse E:\\Dev\\DSH-Plugins E:\\Dev\\Cache\\dsh-scratch\\copy'))), true);
  expect('BAK git show HEAD导出到before硬拦', Boolean(gate.check(leadCmd('git show HEAD:README.md > E:\\Dev\\Cache\\before\\README.md'))), true);
  expect('BAK git clone本地工作克隆硬拦', Boolean(gate.check(leadCmd('git clone E:\\Dev\\DSH-Plugins E:\\Dev\\Cache\\dsh-scratch\\clone'))), true);
  expect('BAK 远程git clone https放行', gate.check(leadCmd('git clone https://github.com/lanex2000/dsh-ab-plugins.git')), null);
  expect('BAK 清理Remove-Item before目录放行', gate.check(leadCmd('Remove-Item E:\\Dev\\Cache\\before -Recurse -Force')), null);
  expect('BAK 清理rm -rf dsh-scratch放行', gate.check(leadCmd('rm -rf E:/Dev/Cache/dsh-scratch/old-backup')), null);
  expect('BAK git diff重定向patch/diff放行', gate.check(leadCmd('git diff > fix.diff')), null);
  expect('BAK git stash放行', gate.check(leadCmd('git stash')), null);
  expect('BAK git restore放行', gate.check(leadCmd('git restore a.js')), null);
  gate.markAskApproved('lead-s1', 'gate');
  const bakHard = gate.check(leadCmd('GATE_OK=1 cp a.js a.js.bak', 'ops_bash', { _requireAskTicket: false }));
  expect('BAK 带GATE_OK=1+审批票仍硬拦且提示git diff/stash/restore', Boolean(bakHard && bakHard.message.includes('git diff') && bakHard.message.includes('git stash') && bakHard.message.includes('git restore')), true);
  gate.resetCounters();

  // 2.56 no-dumb-diff:禁止git diff --no-index/Compare-Object/diff -rq/fc /b(无逃生口),标准git diff全放行
  expect('DIFF git diff --no-index硬拦', Boolean(gate.check(leadCmd('git diff --no-index dirA dirB'))), true);
  expect('DIFF Compare-Object硬拦', Boolean(gate.check(leadCmd('Compare-Object (Get-Content a.js) (Get-Content b.js)'))), true);
  expect('DIFF diff -rq硬拦', Boolean(gate.check(leadCmd('diff -rq dirA dirB'))), true);
  expect('DIFF diff -ru硬拦', Boolean(gate.check(leadCmd('diff -ru a/ b/'))), true);
  expect('DIFF fc /b硬拦', Boolean(gate.check(leadCmd('fc /b a.bin b.bin'))), true);
  expect('DIFF fc.exe硬拦', Boolean(gate.check(leadCmd('fc.exe /l a.txt b.txt'))), true);
  gate.markAskApproved('lead-s1', 'gate');
  expect('DIFF 带GATE_OK=1+审批票仍硬拦git diff --no-index', Boolean(gate.check(leadCmd('GATE_OK=1 git diff --no-index dirA dirB', 'ops_bash', { _requireAskTicket: false }))), true);
  gate.resetCounters();
  expect('DIFF 标准git diff放行', gate.check(leadCmd('git diff')), null);
  expect('DIFF 标准git diff HEAD放行', gate.check(leadCmd('git diff HEAD')), null);
  expect('DIFF 标准git diff --stat放行', gate.check(leadCmd('git diff --stat')), null);
  expect('DIFF 标准git diff > patch.diff放行', gate.check(leadCmd('git diff > patch.diff')), null);

  // 2.57 run_code 内 spawnSync/execFileSync/execSync 与 shell 同等受控
  expect('RC spawnSync git diff --no-index硬拦', Boolean(gate.check(nx({ name: 'run_code', sessionId: 'lead-s1', arguments: { code: 'cp.spawnSync("git", ["diff", "--no-index", "dirA", "dirB"], { timeout: 5000 })' } }))), true);
  expect('RC execSync cp .bak硬拦', Boolean(gate.check(nx({ name: 'run_code', sessionId: 'lead-s1', arguments: { code: 'cp.execSync("cp a.js a.js.bak", { timeout: 5000 })' } }))), true);
  expect('RC spawnSync node check.mjs硬拦', Boolean(gate.check(nx({ name: 'run_code', sessionId: 'lead-s1', arguments: { code: 'cp.spawnSync("node", ["dsh-toolbox/check.mjs"], { timeout: 5000 })' } }))), true);
  expect('RC spawnSync node --check单文件硬拦(本地零检查)', Boolean(gate.check(nx({ name: 'run_code', sessionId: 'lead-s1', arguments: { code: 'cp.spawnSync("node", ["--check", "dsh-toolbox/lib/guards/index.js"], { timeout: 5000 })' } }))), true);
  expect('RC spawnSync git diff --stat放行', gate.check(nx({ name: 'run_code', sessionId: 'lead-s1', arguments: { code: 'cp.spawnSync("git", ["diff", "--stat"], { timeout: 5000 })' } })), null);

  // 2.6 CI触发拦截:gh workflow run 与 gh api .../actions/workflows/.../dispatches 不可用GATE_OK=1绕过,须持真审批票
  expect('CI gh workflow run无票硬拦', Boolean(gate.check(leadCmd('gh workflow run checks.yml -R lanex2000/dsh-ab-plugins'))), true);
  expect('CI gh workflow run带GATE_OK=1仍拦', Boolean(gate.check(leadCmd('GATE_OK=1 gh workflow run checks.yml'))), true);
  expect('CI gh workflow run带GATE_RUN_OK=1仍拦', Boolean(gate.check(leadCmd('GATE_RUN_OK=1 gh workflow run checks.yml', 'ops_bash', { _requireAskTicket: false }))), true);
  expect('CI 复合命令前段heavy-gate不遮蔽后段gh workflow run', Boolean(gate.check(leadCmd('GATE_RUN_OK=1 node _gates/run-gates.mjs && gh workflow run checks.yml', 'ops_bash', { _requireAskTicket: false }))), true);
  expect('CI gh api dispatches无票硬拦', Boolean(gate.check(leadCmd('gh api -X POST repos/lanex2000/dsh-ab-plugins/actions/workflows/checks.yml/dispatches -f ref=main'))), true);
  expect('CI gh api dispatches带GATE_OK=1仍拦', Boolean(gate.check(leadCmd('GATE_OK=1 gh api -X POST repos/lanex2000/dsh-ab-plugins/actions/workflows/checks.yml/dispatches -f ref=main'))), true);
  gate.markAskApproved('lead-s1', 'gate');
  expect('CI gh workflow run持审批票仍硬拦(审批闸锁死)', Boolean(gate.check(leadCmd('gh workflow run checks.yml -R lanex2000/dsh-ab-plugins'))), true);
  expect('CI gh workflow run审批票一次性消费后二次硬拦', Boolean(gate.check(leadCmd('gh workflow run checks.yml -R lanex2000/dsh-ab-plugins'))), true);
  gate.markAskApproved('lead-s1', 'gate');
  expect('CI gh api dispatches持审批票仍硬拦(审批闸锁死)', Boolean(gate.check(leadCmd('gh api -X POST repos/lanex2000/dsh-ab-plugins/actions/workflows/checks.yml/dispatches -f ref=main'))), true);
  gate.markAskApproved('sub-s1', 'gate');
  expect('CI 子格即使持票也硬拦gh workflow run', Boolean(gate.check(subCmd('gh workflow run checks.yml'))), true);

  // 3.主格:默认强制提问票,裸填GATE_RUN_OK=1拒放行;获批后一次性消费;decide无副作用
  gate.resetCounters();
  expect('LEAD 裸填GATE_RUN_OK=1无票硬拦', Boolean(gate.check(leadCmd('GATE_RUN_OK=1 node _gates/run-gates.mjs --full'))), true);
  gate.markAskApproved('lead-s1', 'gate');
  expect('LEAD decide多次纯判定不消耗票', gate.decide(leadCmd('GATE_RUN_OK=1 node _gates/run-gates.mjs --full'))?.okToken === true && gate.hasRecentAsk('lead-s1', 'gate'), true);
  expect('LEAD 持票带GATE_RUN_OK=1首次放行', gate.check(leadCmd('GATE_RUN_OK=1 node _gates/run-gates.mjs --full')), null);
  expect('LEAD 一次性票消费后二次硬拦', Boolean(gate.check(leadCmd('GATE_RUN_OK=1 node _gates/run-gates.mjs --full'))), true);
  expect('LEAD 显式_requireAskTicket:false允许带GATE_RUN_OK=1放行', gate.check(leadCmd('GATE_RUN_OK=1 node _gates/run-gates.mjs', 'ops_bash', { _requireAskTicket: false })), null);

  // 4.女仆子格:绝不认GATE_RUN_OK=1,且移除超限fail-open(第1000次仍硬拦)
  expect('SUB preset命中assistant识别', gate.isSubagent({ agent: { preset: 'assistant' } }), true);
  expect('SUB name命中maid2识别', gate.isSubagent({ agent: { name: 'maid2' } }), true);
  expect('SUB name命中worker识别', gate.isSubagent({ agent: { name: 'worker-1' } }), true);
  expect('SUB 主格不误判为子格', gate.isSubagent({ agent: { name: 'lead', preset: 'maid-lead' } }), false);

  gate.resetCounters();
  const subHit1 = gate.check(subCmd('GATE_RUN_OK=1 node _gates/run-gates.mjs --full'));
  expect('SUB 带GATE_RUN_OK=1仍硬拦', Boolean(subHit1), true);
  expect('SUB 提示含女仆子格禁自跑重门禁', Boolean(subHit1 && subHit1.message.includes('女仆子格禁自跑重门禁')), true);

  let allBlockedUpTo1000 = true;
  for (let i = 2; i <= gate.SUBAGENT_BLOCK_LIMIT + 1; i += 1) {
    const h = gate.check(subCmd('GATE_RUN_OK=1 node _gates/run-gates.mjs'));
    if (!h) { allBlockedUpTo1000 = false; break; }
  }
  expect('SUB count=1000(>999)仍硬拦无fail-open', allBlockedUpTo1000 && gate.getSubagentCount('sub-s1') === 1000, true);

  // 5.jsonl留痕核验(使用UTC+8 dayStamp对齐obs-writer)
  const logFile = join(LOG_DIR, 'gate-guard-' + dayStamp() + '.jsonl');
  expect('LOG jsonl已落盘', existsSync(logFile), true);
  const rows = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  expect('LOG 含主格allow行', rows.some((r) => r.role === 'lead' && r.decision === 'allow' && r.okToken === true), true);
  expect('LOG 含主格block行', rows.some((r) => r.role === 'lead' && r.decision === 'block'), true);
  expect('LOG 含三仓hard-block行', rows.some((r) => r.kind === 'three-repo-test' && r.decision === 'hard-block'), true);
  expect('LOG 含子格block且无subagent-allow', rows.some((r) => r.role === 'subagent' && r.decision === 'subagent-block') && !rows.some((r) => r.decision === 'subagent-allow'), true);

  // 6.链挂载检查
  const entry = idx.buildChain({}).find((c) => c.name === gate.NAME);
  expect('CHAIN 已挂入guards拦截链', Boolean(entry) && entry.defaultMode === 'block', true);
} finally {
  try { rmSync(LOG_DIR, { recursive: true, force: true }); } catch { /* 可吞:清理临时目录失败不影响判据 */ }
}

// 7.扩展覆盖:run_code/npm.cmd/pnpm/注释/PS引号/全局sid拒签/heredoc边界
expect('GG run_code内跑run-gates拦', Boolean(gate.decide(nx({ name: 'run_code', arguments: { code: 'exec("node _gates/run-gates.mjs")' } }))), true);
expect('GG npm --prefix run check拦', Boolean(gate.decide(nx({ name: 'bash', arguments: { command: 'npm --prefix dsh-toolbox run check' } }))), true);
expect('GG npm.cmd run check拦', Boolean(gate.decide(nx({ name: 'cmd', arguments: { command: 'npm.cmd run check' } }))), true);
expect('GG pnpm run check拦', Boolean(gate.decide(nx({ name: 'bash', arguments: { command: 'pnpm run check' } }))), true);
expect('GG 注释里写# GATE_RUN_OK=1不放行', gate.decide(nx({ name: 'bash', sessionId: 's_cmt', _requireAskTicket: false, arguments: { command: 'node _gates/run-gates.mjs # GATE_RUN_OK=1' } }))?.okToken, false);
expect('GG maid5判子格', gate.isSubagent({ agent: { name: 'maid5' } }), true);
expect('GG 支援1判子格', gate.isSubagent({ agent: { name: '支援1' } }), true);
expect('GG PS引号$env:GATE_RUN_OK="1"在_requireAskTicket:false下认', gate.decide(nx({ name: 'pwsh', _requireAskTicket: false, arguments: { command: '$env:GATE_RUN_OK="1"; node _gates/run-gates.mjs' } }))?.okToken, true);

gate.resetCounters();
expect('GG 缺失真实sid拒签global共享票', gate.markAskApproved('', 'gate') === false && gate.markAskApproved('global', 'gate') === false, true);
expect('GG 缺失真实sid拒消费global共享票', gate.consumeAskApproved('global', 'gate') === false && gate.consumeAskApproved('', 'gate') === false, true);
expect('GG 未经提问自填GATE_RUN_OK=1默认拒放行', gate.decide(nx({ name: 'bash', sessionId: 's_noask', arguments: { command: 'GATE_RUN_OK=1 node _gates/run-gates.mjs' } }))?.okToken, false);
gate.markAskApproved('s_noask');
expect('GG 经提问批准后带GATE_RUN_OK=1放行', gate.decide(nx({ name: 'bash', sessionId: 's_noask', arguments: { command: 'GATE_RUN_OK=1 node _gates/run-gates.mjs' } }))?.okToken, true);

expect('GG 写md的heredoc正文引用run-gates放行', gate.decide(nx({ name: 'ops_bash', arguments: { command: "cat <<'EOF' > report.md\nnode _gates/run-gates.mjs\nEOF" } })), null);
expect('GG run_code写md正文引用run-gates放行', gate.decide(nx({ name: 'run_code', arguments: { code: "writeFileSync('report.md', 'node _gates/run-gates.mjs')" } })), null);
expect('GG 注释内heredoc不触发吞行仍拦run-gates', Boolean(gate.decide(nx({ name: 'ops_bash', arguments: { command: "# cat <<'EOF' > report.md\nnode _gates/run-gates.mjs" } }))), true);
expect('GG 引号内heredoc不触发吞行仍拦run-gates', Boolean(gate.decide(nx({ name: 'ops_bash', arguments: { command: 'echo "cat <<EOF > report.md"\nnode _gates/run-gates.mjs' } }))), true);
expect('GG 未闭合heredoc fail-closed仍拦run-gates', Boolean(gate.decide(nx({ name: 'ops_bash', arguments: { command: "cat <<'EOF' > report.md\nnode _gates/run-gates.mjs" } }))), true);

// 8.v10 P0-4(Gemini 4 Neon): 反引号模板串、run_code写文档不误拦、tools.bash/ops_bash仍硬拦、dsh-scratch豁免与orig裸词不误伤
expect('GG v10 反引号execSync cp .bak硬拦', Boolean(gate.check(nx({ name: 'run_code', sessionId: 'lead-v10', arguments: { code: 'cp.execSync(`cp a.js a.js.bak`, { timeout: 5000 })' } }))), true);
expect('GG v10 反引号spawnSync check.mjs硬拦', Boolean(gate.check(nx({ name: 'run_code', sessionId: 'lead-v10', arguments: { code: 'cp.spawnSync("node", [`dsh-toolbox/check.mjs`], { timeout: 5000 })' } }))), true);
expect('GG v10 run_code tools.write文档提run-gates与check.mjs放行', gate.decide(nx({ name: 'run_code', sessionId: 'lead-v10', arguments: { code: 'await tools.write({ path: "notes.md", content: "禁止本地运行 node _gates/run-gates.mjs 或 dsh-toolbox/check.mjs" });' } })), null);
expect('GG v10 run_code tools.edit文档提cp .bak放行', gate.decide(nx({ name: 'run_code', sessionId: 'lead-v10', arguments: { code: 'await tools.edit({ path: "guide.md", old_string: "a", new_string: "不要用 cp a.js a.js.bak" });' } })), null);
expect('GG v10 run_code tools.bash跑check.mjs硬拦', Boolean(gate.check(nx({ name: 'run_code', sessionId: 'lead-v10', arguments: { code: 'await tools.bash({ command: "node dsh-toolbox/check.mjs" });' } }))), true);
expect('GG v10 no-backup-copy豁免dsh-scratch临时缓存写与整理', gate.check(nx({ name: 'pwsh', sessionId: 'lead-v10', arguments: { command: 'Copy-Item -Recurse E:\\Dev\\Cache\\dsh-scratch\\s1 E:\\Dev\\Cache\\dsh-scratch\\s2' } })), null);
expect('GG v10 no-backup-copy豁免dsh-scratch建子目录', gate.check(nx({ name: 'pwsh', sessionId: 'lead-v10', arguments: { command: 'mkdir E:\\Dev\\Cache\\dsh-scratch\\before' } })), null);
expect('GG v10 no-backup-copy不误伤含orig普通文件名', gate.check(nx({ name: 'bash', sessionId: 'lead-v10', arguments: { command: 'cp src/original.js dist/origin.js' } })), null);
expect('GG v10 .orig扩展名备份仍硬拦', Boolean(gate.check(nx({ name: 'bash', sessionId: 'lead-v10', arguments: { command: 'cp a.js a.js.orig' } }))), true);

// 9.holistic-review 回归(Gemini 4 Neon): 三引号fail-closed、JS正则字面量、拼接折叠、git show先于scratch、三仓cp -r到scratch、AB脚本硬拦
expect('GG 未闭合三引号fail-closed仍拦run_code后续命令', Boolean(gate.check(nx({ name: 'run_code', sessionId: 'lead-hr', arguments: { code: 'const x = """unclosed\nnode dsh-toolbox/check.mjs' } }))), true);
expect("GG JS正则内单引号/don't/g不吞后续命令", Boolean(gate.check(nx({ name: 'run_code', sessionId: 'lead-hr', arguments: { code: 'const re = /don\x27t/g;\nnode dsh-toolbox/check.mjs' } }))), true);
expect('GG collectSimpleStringBindings支持+拼接折叠', Boolean(gate.check(nx({ name: 'run_code', sessionId: 'lead-hr', arguments: { code: "const a = 'node ' + 'test/guards.cases.mjs'; execSync(a);" } }))), true);
expect('GG execSync参数+拼接折叠硬拦', Boolean(gate.check(nx({ name: 'run_code', sessionId: 'lead-hr', arguments: { code: "execSync('node ' + 'test/guards.cases.mjs');" } }))), true);
expect('GG execSync数组.join拼接折叠硬拦', Boolean(gate.check(nx({ name: 'run_code', sessionId: 'lead-hr', arguments: { code: "execSync(['node','test/guards.cases.mjs'].join(' '));" } }))), true);
expect('GG tools.bash属性+拼接回落表达式折叠硬拦', Boolean(gate.check(nx({ name: 'run_code', sessionId: 'lead-hr', arguments: { code: "const f = 'test/guards.cases.mjs'; await tools.bash({ command: 'node ' + f });" } }))), true);
expect('GG git show重定向到dsh-scratch备份仍硬拦', Boolean(gate.check(nx({ name: 'bash', sessionId: 'lead-hr', arguments: { command: 'git show HEAD:a.js > E:/Dev/Cache/dsh-scratch/a.bak' } }))), true);
expect('GG 三仓cwd内cp -r .到dsh-scratch仍硬拦', Boolean(gate.check(nx({ name: 'bash', sessionId: 'lead-hr', cwd: 'E:/Dev/dsh-ab-plugins/01-DSH插件', arguments: { command: 'cp -r . E:/Dev/Cache/dsh-scratch/bak' } }))), true);
expect('GG 三仓cwd内Copy-Item -Recurse ./lib到dsh-scratch仍硬拦', Boolean(gate.check(nx({ name: 'pwsh', sessionId: 'lead-hr', cwd: 'E:/Dev/dsh-ab-plugins/01-DSH插件', arguments: { command: 'Copy-Item -Recurse ./lib E:/Dev/Cache/dsh-scratch/bak' } }))), true);
expect('GG 三仓cwd内dsh-scratch内部互拷仍放行', gate.check(nx({ name: 'bash', sessionId: 'lead-hr', cwd: 'E:/Dev/dsh-ab-plugins/01-DSH插件', arguments: { command: 'cp -r E:/Dev/Cache/dsh-scratch/s1 E:/Dev/Cache/dsh-scratch/s2' } })), null);
expect('GG ab-smoke.py本地执行硬拦', Boolean(gate.check(nx({ name: 'bash', sessionId: 'lead-hr', arguments: { command: 'python3 02-AB侧/运行插件/scripts/ab-smoke.py' } }))), true);
expect('GG ab-cli.py selftest本地执行硬拦', Boolean(gate.check(nx({ name: 'bash', sessionId: 'lead-hr', arguments: { command: 'python3 02-AB侧/运行插件/scripts/ab-cli.py selftest' } }))), true);

// 2026-12-20: READONLY_VIEW_RE 单反斜杠修复后 git grep/show/Get-Content 只读查看放行, 真执行拦截
expect('GG 只读 git grep test/cases 放行', gate.decide(nx({ name: 'bash', sessionId: 'lead-ro', arguments: { command: 'git grep -n foo -- test/guards.cases.mjs' } })), null);
expect('GG 只读 git show test/cases 放行', gate.decide(nx({ name: 'bash', sessionId: 'lead-ro', arguments: { command: 'git show HEAD:test/guards.cases.mjs' } })), null);
expect('GG 只读 Get-Content test/cases 放行', gate.decide(nx({ name: 'pwsh', sessionId: 'lead-ro', arguments: { command: 'Get-Content test/guards.cases.mjs' } })), null);
expect('GG 真执行 node test/cases 拦截', Boolean(gate.check(nx({ name: 'bash', sessionId: 'lead-ro', arguments: { command: 'node test/guards.cases.mjs' } }))), true);
expect('GG bash -c 包 node test/cases 拦截', Boolean(gate.check(nx({ name: 'bash', sessionId: 'lead-ro', arguments: { command: 'bash -c "node ' + 'test/guards.cases.mjs' + '"' } }))), true);

// 2026-12-20 gemini8: 本地零检查总闸与CI审批闸双面断言
expect('LOCAL node --check硬拦', Boolean(gate.check(leadCmd('node --check a.js'))), true);
expect('LOCAL python -m py_compile硬拦', Boolean(gate.check(leadCmd('python -m py_compile a.py'))), true);
expect('LOCAL eslint硬拦', Boolean(gate.check(leadCmd('eslint a.js'))), true);
expect('LOCAL 只读 git grep test文件放行', gate.decide(nx({ name: 'bash', arguments: { command: 'git grep -n x -- test/guards.cases.mjs' } })), null);
expect('LOCAL 只读 git show test文件放行', gate.decide(nx({ name: 'bash', arguments: { command: 'git show HEAD:test/guards.cases.mjs' } })), null);
expect('LOCAL 只读 Get-Content test文件放行', gate.decide(nx({ name: 'pwsh', arguments: { command: 'Get-Content test/guards.cases.mjs' } })), null);
expect('CI审批闸 gh workflow run硬拦', Boolean(gate.check(leadCmd('gh workflow run checks.yml'))), true);
expect('CI审批闸 gh api dispatches硬拦', Boolean(gate.check(leadCmd('gh api -X POST repos/x/y/actions/workflows/c.yml/dispatches -f ref=main'))), true);

console.log(bad ? 'CASES FAIL bad=' + bad + '/' + total : 'CASES PASS total=' + total);
process.exit(bad ? 1 : 0);
