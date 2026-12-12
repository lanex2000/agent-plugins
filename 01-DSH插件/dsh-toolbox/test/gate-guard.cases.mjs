/**
 * 做什么:test/gate-guard.cases.mjs —— 重门禁硬闸探针:重门禁拦截、白名单放行、女仆子格999硬拦不认GATE_RUN_OK=1与>999放行、主格确认放行与jsonl留痕
 * 入口:node test/gate-guard.cases.mjs
 * 判据:末行CASES PASS且退出码0;红=漏拦/误杀/子格逃生/留痕缺失
 * 变更:2026-12-03(Gemini 4 Neon): 新建重门禁硬闸全量单测(判据:run-gates --full)
 * ⚠ 踩过:DSH_GATE_MODES与GATE_GUARD_LOG_DIR须在动态import guards/index.js前设定
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

const leadCmd = (s, tool = 'ops_bash') => nx({ name: tool, arguments: { command: s }, sessionId: 'lead-s1' });
const subCmd = (s, extra = {}) => nx({ name: 'ops_bash', arguments: { command: s }, sessionId: 'sub-s1', agent: { isSubagent: true, preset: 'maid1', ...extra } });

try {
  gate.resetCounters();

  // 1.重门禁命令命中正例(主格无GATE_RUN_OK=1必拦)
  expect('HEAVY run-gates.mjs拦', Boolean(gate.check(leadCmd('node _gates/run-gates.mjs --full'))), true);
  expect('HEAVY run-gates.py拦', Boolean(gate.check(leadCmd('python -X utf8 _gates/run-gates.py'))), true);
  expect('HEAVY run-all-gates.py拦', Boolean(gate.check(leadCmd('python scripts/run-all-gates.py'))), true);
  expect('HEAVY plugin-lint.mjs拦', Boolean(gate.check(leadCmd('node _gates/plugin-lint.mjs .'))), true);
  expect('HEAVY textlint.mjs拦', Boolean(gate.check(leadCmd('node _gates/textlint.mjs dsh-toolbox'))), true);
  expect('HEAVY npm run check拦', Boolean(gate.check(leadCmd('npm run check'))), true);
  expect('HEAVY ops_run_background拦', Boolean(gate.check(leadCmd('node _gates/run-gates.mjs', 'ops_run_background'))), true);

  const leadMsg = gate.check(leadCmd('node _gates/run-gates.mjs --full'))?.message || '';
  expect('MSG 主格提示含maid_ask与ask_user_question与GATE_RUN_OK=1', leadMsg.includes('maid_ask') && leadMsg.includes('ask_user_question') && leadMsg.includes('GATE_RUN_OK=1'), true);

  // 2.白名单与非门禁放行
  expect('ALLOW node --check单文件放行', gate.check(leadCmd('node --check dsh-toolbox/lib/components/gate-guard.js')), null);
  expect('ALLOW node --check检查run-gates本身放行', gate.check(leadCmd('node --check _gates/run-gates.mjs')), null);
  expect('ALLOW gen-persona --write放行', gate.check(leadCmd('node maid-agent-team-dsh/scripts/gen-persona.mjs --write')), null);
  expect('ALLOW 单条定向用例放行', gate.check(leadCmd('node dsh-toolbox/test/output-guard.cases.mjs')), null);
  expect('ALLOW git commit消息含run-gates放行', gate.check(leadCmd('git commit -m "update run-gates.mjs"')), null);
  expect('COMBO 白名单拼接重门禁仍拦', Boolean(gate.check(leadCmd('node --check a.js && node _gates/run-gates.mjs'))), true);

  // 3.主格带GATE_RUN_OK=1放行并留痕
  expect('LEAD 带GATE_RUN_OK=1放行', gate.check(leadCmd('GATE_RUN_OK=1 node _gates/run-gates.mjs --full')), null);

  // 4.女仆子格:绝不认GATE_RUN_OK=1,且count<=999一律硬拦,仅>999放行
  expect('SUB preset命中assistant识别', gate.isSubagent({ agent: { preset: 'assistant' } }), true);
  expect('SUB name命中maid2识别', gate.isSubagent({ agent: { name: 'maid2' } }), true);
  expect('SUB name命中worker识别', gate.isSubagent({ agent: { name: 'worker-1' } }), true);
  expect('SUB 主格不误判为子格', gate.isSubagent({ agent: { name: 'lead', preset: 'maid-lead' } }), false);

  gate.resetCounters();
  const subHit1 = gate.check(subCmd('GATE_RUN_OK=1 node _gates/run-gates.mjs --full'));
  expect('SUB 带GATE_RUN_OK=1仍硬拦', Boolean(subHit1), true);
  expect('SUB 提示含女仆子格禁自跑重门禁', Boolean(subHit1 && subHit1.message.includes('女仆子格禁自跑重门禁')), true);

  let allBlockedUpTo999 = true;
  for (let i = 2; i <= gate.SUBAGENT_BLOCK_LIMIT; i += 1) {
    const h = gate.check(subCmd('GATE_RUN_OK=1 node _gates/run-gates.mjs'));
    if (!h) { allBlockedUpTo999 = false; break; }
  }
  expect('SUB count<=999全硬拦', allBlockedUpTo999 && gate.getSubagentCount('sub-s1') === 999, true);
  expect('SUB count=1000(>999)放行', gate.check(subCmd('node _gates/run-gates.mjs')), null);

  // 5.jsonl留痕核验
  const day = new Date();
  const stamp = '' + day.getFullYear() + String(day.getMonth() + 1).padStart(2, '0') + String(day.getDate()).padStart(2, '0');
  const logFile = join(LOG_DIR, 'gate-guard-' + stamp + '.jsonl');
  expect('LOG jsonl已落盘', existsSync(logFile), true);
  const rows = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  expect('LOG 含主格allow行', rows.some((r) => r.role === 'lead' && r.decision === 'allow' && r.okToken === true), true);
  expect('LOG 含主格block行', rows.some((r) => r.role === 'lead' && r.decision === 'block'), true);
  expect('LOG 含子格block与allow行', rows.some((r) => r.role === 'subagent' && r.decision === 'subagent-block') && rows.some((r) => r.role === 'subagent' && r.decision === 'subagent-allow'), true);

  // 6.链挂载检查
  const entry = idx.buildChain({}).find((c) => c.name === gate.NAME);
  expect('CHAIN 已挂入guards拦截链', Boolean(entry) && entry.defaultMode === 'block', true);
} finally {
  try { rmSync(LOG_DIR, { recursive: true, force: true }); } catch { /* 可吞:清理临时目录失败不影响判据 */ }
}


// 2026-12-03(Gemini 4 Neon): 补run_code、npm.cmd/pnpm/--prefix、maid5/支援1、注释防绕过、PS引号与审批票闭环用例
expect('GG run_code内跑run-gates拦', Boolean(gate.decide(nx({ name: 'run_code', arguments: { code: 'exec("node _gates/run-gates.mjs")' } }))), true);
expect('GG npm --prefix run check拦', Boolean(gate.decide(nx({ name: 'bash', arguments: { command: 'npm --prefix dsh-toolbox run check' } }))), true);
expect('GG npm.cmd run check拦', Boolean(gate.decide(nx({ name: 'cmd', arguments: { command: 'npm.cmd run check' } }))), true);
expect('GG pnpm run check拦', Boolean(gate.decide(nx({ name: 'bash', arguments: { command: 'pnpm run check' } }))), true);
expect('GG 注释里写# GATE_RUN_OK=1不放行', gate.decide(nx({ name: 'bash', arguments: { command: 'node _gates/run-gates.mjs # GATE_RUN_OK=1' } }))?.okToken, false);
expect('GG maid5判子格', gate.isSubagent({ agent: { name: 'maid5' } }), true);
expect('GG 支援1判子格', gate.isSubagent({ agent: { name: '支援1' } }), true);
expect('GG PS引号$env:GATE_RUN_OK="1"认', gate.decide(nx({ name: 'pwsh', arguments: { command: '$env:GATE_RUN_OK="1"; node _gates/run-gates.mjs' } }))?.okToken, true);
gate.resetCounters();
expect('GG 未经提问自填GATE_RUN_OK=1在_requireAskTicket下拒放行', gate.decide(nx({ name: 'bash', sessionId: 's_noask', _requireAskTicket: true, arguments: { command: 'GATE_RUN_OK=1 node _gates/run-gates.mjs' } }))?.okToken, false);
gate.markAskApproved('s_noask');
expect('GG 经提问批准后带GATE_RUN_OK=1放行', gate.decide(nx({ name: 'bash', sessionId: 's_noask', _requireAskTicket: true, arguments: { command: 'GATE_RUN_OK=1 node _gates/run-gates.mjs' } }))?.okToken, true);

expect('GG 写md的heredoc正文引用run-gates放行', gate.decide(nx({ name: 'ops_bash', arguments: { command: "cat <<'EOF' > report.md\nnode _gates/run-gates.mjs\nEOF" } })), null);
expect('GG run_code写md正文引用run-gates放行', gate.decide(nx({ name: 'run_code', arguments: { code: "writeFileSync('report.md', 'node _gates/run-gates.mjs')" } })), null);
console.log(bad ? 'CASES FAIL bad=' + bad + '/' + total : 'CASES PASS total=' + total);
process.exit(bad ? 1 : 0);
