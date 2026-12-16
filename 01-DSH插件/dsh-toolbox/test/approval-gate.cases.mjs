/**
 * 做什么:test/approval-gate.cases.mjs——审批闸探针:两类分类、POSIX路径/-Path:/cd追踪/-r -fo缩写、普通删除反例、scratch放行、模式随链上表、日志根与落盘档位
 * 入口:node test/approval-gate.cases.mjs
 * 判据:末行CASES PASS且退出码0;红=分类错、POSIX路径/-Path:漏拦、默认档不是warn、配置表覆盖不生效
 * 变更:2026-12-02 建(大人令:先warn三天)
 * 2026-12-12: 日志日期对齐obs-writer dayStamp,补POSIX路径/-Path:/-r -fo缩写与cd追踪回归用例
 * ⚠ 踩过:DSH_GATE_MODES在guards/index.js导入时读一次,所以必须写在动态import之前
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dayStamp } from '../../_shared/core/obs-writer.mjs';
import * as gate from '../lib/components/approval-gate.js';

const LOG_DIR = mkdtempSync(join(tmpdir(), 'dsh-approval-gate-test-'));
const MODES_FILE = join(LOG_DIR, 'gate-modes.json');
process.env.APPROVAL_GATE_LOG_DIR = LOG_DIR;
writeFileSync(MODES_FILE, JSON.stringify({ 'dsh-guards': {} }), 'utf8');
process.env.DSH_GATE_MODES = MODES_FILE;
const idx = await import('../lib/guards/index.js');

const D = 'DR' + 'OP';
const DB_FILE = 'data' + '.db';
const SCRATCH_DB = 'E:/Dev/Cache/dsh-scratch/' + 'x' + '.db';
const rmrf = (t) => 'rm -' + 'rf ' + t;
const rmForce = (t) => 'rm -' + 'f ' + t;
const psDel = (t) => 'Remove-Item -Recurse -Force ' + t;

let bad = 0;
let total = 0;
function expect(label, got, want) {
  total += 1;
  const ok = got === want;
  if (!ok) { bad += 1; console.log('FAIL ' + label + ' 期望' + want + ' 实得' + got); }
  else console.log('PASS ' + label);
}

const cmd = (s) => idx.normalizeExec({ name: 'pwsh', arguments: { command: s, cwd: '/workspace/app' } });
const cls = (s) => { const h = gate.decide(cmd(s)); return h ? h.cls : 'none'; };

try {
  // 递归强删正例(Bash/PowerShell/cmd三种动词)
  expect('RM bash -rf', cls(rmrf('build')), 'rm');
  expect('RM bash -r -f 分开', cls('rm -r -f logs'), 'rm');
  expect('RM POSIX绝对路径', cls(rmrf('/var/data/app')), 'rm');
  expect('RM PS Recurse+Force', cls(psDel('X')), 'rm');
  expect('RM PS 缩写 -r -fo', cls('Remove-Item X -r -fo'), 'rm');
  expect('RM PS -Path:参数', cls('Remove-Item -Path:C:\\prod\\dir -r -fo'), 'rm');
  expect('RM PS 别名 ri', cls('ri -Recurse -Force X'), 'rm');
  expect('RM cmd rd /s /q', cls('rd /s /q target'), 'rm');
  expect('RM cmd del /s /f', cls('del /s /f quiet.txt'), 'rm');

  // 库与数据文件正例
  expect('DB 递归强删库文件', cls(rmrf(DB_FILE)), 'db');
  expect('DB POSIX路径删库文件', cls(rmForce('/var/data/' + DB_FILE)), 'db');
  expect('DB Remove-Item 删sqlite', cls(psDel('db/x.' + 'sqlite')), 'db');
  expect('DB Remove-Item -Path:删db', cls('Remove-Item -Path:C:\\prod\\' + DB_FILE + ' -fo'), 'db');
  expect('DB sqlite3 销毁表', cls('sqlite3 a.db "' + D + ' TABLE sessions"'), 'db');
  expect('DB sqlite3 销毁库', cls("sqlite3 a.sqlite3 '" + D + " DATABASE main'"), 'db');

  // cd追踪
  expect('CD cd /tmp后删相对路径放行', cls('cd /tmp && ' + rmrf('scratch_dir')), 'none');
  expect('CD cd /var后删相对路径拦', cls('cd /var && ' + rmrf('app')), 'rm');
  expect('CD 条件分支cd /tmp || 不更新目录仍拦', cls('cd /tmp || ' + rmrf('prod')), 'rm');

  // 普通删除反例
  expect('NEG rm 单文件', cls('rm file.txt'), 'none');
  expect('NEG rm -r 不带-f', cls('rm -r build'), 'none');
  expect('NEG Remove-Item 只-Force', cls('Remove-Item a.log -Force'), 'none');
  expect('NEG 非删除命令', cls('Get-ChildItem .'), 'none');

  // scratch与临时区放行
  expect('TMP scratch 递归强删放行', cls(rmrf('E:/Dev/Cache/dsh-scratch/tmp1')), 'none');
  expect('TMP scratch 删库文件放行', cls(rmForce(SCRATCH_DB)), 'none');

  // 默认档:组件自带defaultMode=warn,挂载即带上
  expect('MODE defaultMode是warn', gate.defaultMode, 'warn');
  const chain = idx.buildChain({});
  const entry = chain.find((c) => c.name === gate.NAME);
  expect('MODE 链上挂到approval-gate', Boolean(entry), true);
  expect('MODE 链上带defaultMode', entry ? entry.defaultMode : 'none', 'warn');

  const ctx = { on: () => () => {}, effect: () => {} };
  const resDefault = idx.apply(ctx, {});
  expect('MODE apply默认档warn', resDefault.modes[gate.NAME], 'warn');
  expect('MODE apply组件表含审批闸', resDefault.components.includes(gate.NAME), true);

  // 配置表覆盖:改临时gate-modes再apply,按mtime热读
  writeFileSync(MODES_FILE, JSON.stringify({ 'dsh-guards': { 'approval-gate': 'block' } }), 'utf8');
  const resBlock = idx.apply(ctx, {});
  expect('MODE 配置表block覆盖默认warn', resBlock.modes[gate.NAME], 'block');
  writeFileSync(MODES_FILE, JSON.stringify({ 'dsh-guards': {} }), 'utf8');

  // 命中即返hit,档位记账按链上传进来的mode
  const hitWarn = gate.check(cmd(rmrf(DB_FILE)), 'warn');
  expect('CHECK warn也返hit(由链上放行)', Boolean(hitWarn && hitWarn.source === gate.NAME), true);
  const hitBlock = gate.check(cmd(rmrf(DB_FILE)), 'block');
  expect('CHECK block返hit', Boolean(hitBlock && hitBlock.source === gate.NAME), true);

  const logFile = join(LOG_DIR, 'approval-' + dayStamp() + '.jsonl');
  let warned = false;
  let blocked = false;
  if (existsSync(logFile)) {
    const rows = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    warned = rows.some((r) => r.decision === 'warn' && r.class === 'db' && typeof r.ts === 'string');
    blocked = rows.some((r) => r.decision === 'block');
  }
  expect('LOG warn行落盘', warned, true);
  expect('LOG block行落盘', blocked, true);

  // 默认日志根:不设env时按插件根三层上溯,只断言路径串不写盘
  delete process.env.APPROVAL_GATE_LOG_DIR;
  const builtDir = gate.logDir().replace(/\\/g, '/');
  expect('PATH 默认日志根在插件根_logs下', /\/_logs\/maid-agent-team-dsh\/approval-gate$/.test(builtDir) && !builtDir.includes('/lib/'), true);
  process.env.APPROVAL_GATE_LOG_DIR = LOG_DIR;

  // 摘闸口:OFF=1时mount不带该闸
  process.env.APPROVAL_GATE_OFF = '1';
  const offEntry = idx.buildChain({}).find((c) => c.name === gate.NAME);
  expect('OFF 摘闸后挂载为disabled', Boolean(offEntry) && offEntry.enabled === false, true);
  delete process.env.APPROVAL_GATE_OFF;
} finally {
  try { rmSync(LOG_DIR, { recursive: true, force: true }); } catch { /* 可吞:清理失败不影响判据 */ }
}

console.log((bad ? 'CASES FAIL bad=' + bad + '/' + total : 'CASES PASS total=' + total));
process.exit(bad ? 1 : 0);
