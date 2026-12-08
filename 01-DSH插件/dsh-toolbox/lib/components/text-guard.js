/**
 * 做什么:components/text-guard.js —— 写盘闸(H1语法自检回滚+H4边界拦截)
 * 入口:classifyPath、verifySyntax、guardTarget、targetOf、targetsOf、isAllowedWritePath、mount
 * 判据:node --check本文件;归档与备份拦截、写后语法回滚、warn-once生效
 * 变更:2026-10-30 新建(规范体系v1的H1/H4):写.js后自动node --check,失败回滚;拒写归档目录与.bak
 * 2026-10-31 task-176:data规则收紧为「总档下的data」,不再误伤.astrbot/data/plugins
 * 2026-11-28(Gemini 4 Neon): 纳入ops_write_file/ops_edit_file/ops_replace,工具名去前缀,Windows锁键归一,实现warn-once并补拦.bak.<时间戳>(判据:node --check)
 * 2026-12-02(Gemini 4 Neon): 补ops_batch/apply_patch与filePath,全路径统一resolve消解..,pathWarn改目录边界并过滤空根,restore加try/catch(DSH-P0-6)
 * 2026-12-07(Gemini 4 Neon): 扩展targetsOf路径提取支持ops_batch(operations[])与apply_patch(patch文件头),避免批量写盘与补丁漏检
 * ⚠ 踩过:批量脚本改注释把源码改坏过,写盘后必须验语法并回滚;两路并发写同文件须按归一路径串行加锁
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAnyPath, shortName } from './shared.js';

export const NAME = 'text-guard';

const CODE_EXT = /\.(js|mjs|cjs)$/i;
const WRITE_TOOLS = new Set(['write', 'edit', 'ops_write_file', 'ops_edit_file', 'ops_replace', 'ops_batch', 'apply_patch']);
const ARCHIVE = [
  /[\\/]合并[\\/]分类[\\/]/,
  /[\\/]AB存档[\\/]/,
  /[\\/]女仆团-总档[^\\/]*[\\/]data[\\/]/,
  /[\\/]05-历史存档[\\/]/,
];
/** 备份副本一律不许写(含.bak.<时间戳>与带日期bak) */
const BACKUP = /\.(bak|backup|old|orig|rej|swp)$|\.bak[.-]\d*[\w-]*|(^|[\\/])副本/i;

/** 归一锁键:消除Windows斜杠与大小写差异 */
function normLockKey(p) {
  return String(resolveAnyPath(p) || '').replace(/\\/g, '/').toLowerCase();
}

/** 2026-12-07(Gemini 4 Neon): 提取写盘工具涉及的全部目标路径(覆盖单文件、ops_batch.operations[]与apply_patch文件头) */
export function targetsOf(exec) {
  const name = shortName(exec?.name || exec?.tool?.name || '');
  if (!WRITE_TOOLS.has(name)) return [];
  const args = exec?.arguments || {};
  const base = String(args.cwd || args.workdir || exec?.cwd || '');
  const out = [];
  const seen = new Set();
  const add = (raw) => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    const resolved = resolveAnyPath(raw.trim(), base);
    if (!resolved) return;
    const key = normLockKey(resolved);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(resolved);
  };
  add(args.file_path || args.filePath || args.path);
  if (name === 'ops_batch') {
    const ops = Array.isArray(args.operations) ? args.operations
      : (Array.isArray(args.ops) ? args.ops : (Array.isArray(args.edits) ? args.edits : []));
    for (const op of ops) {
      if (!op || typeof op !== 'object') continue;
      add(op.path || op.file_path || op.filePath || op.file || op.target_file);
    }
  } else if (name === 'apply_patch') {
    const raw = String(args.patch ?? args.input ?? args.diff ?? args.content ?? '');
    for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
      const m1 = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+?)\s*$/.exec(line);
      if (m1) { add(m1[1]); continue; }
      const m2 = /^\*\*\*\s+Move\s+to:\s*(.+?)\s*$/.exec(line);
      if (m2) { add(m2[1]); continue; }
      const m3 = /^\+\+\+\s+(?:b\/)?(.+?)(?:\t.*)?$/.exec(line);
      if (m3 && m3[1].trim() !== '/dev/null') add(m3[1]);
    }
  }
  return out;
}

/** 取写盘工具的目标路径(自动去前缀并统一resolve)
 * 2026-11-30(修):相对路径先按cwd归一再验语法——原来拿进程cwd去验,带cwd写合法JS被误判并回滚
 * 2026-12-02(Gemini 4 Neon): 补filePath字段并统一走resolveTargetPath消解绝对路径中的..
 * 2026-12-07(Gemini 4 Neon): 委托targetsOf兼容ops_batch与apply_patch首个目标路径 */
export function targetOf(exec) {
  return targetsOf(exec)[0] || null;
}

/** H4:路径级拦截(归档只读/备份副本) */
export function classifyPath(p) {
  const s = resolveAnyPath(p);
  if (!s) return null;
  // 2026-11-30(修):备份判定只看文件名——原来扫全路径,目录名里带「副本」把整棵树都拦了
  // 2026-11-30(修2):目录段也要看,但只认名字本身是「副本/备份」的目录(副本管理 这类不拦)
  const base = s.split(/[\\/]/).pop() || '';
  const dirs = s.split(/[\\/]/).slice(0, -1);
  const dirMark = /(?:^|[^\u4e00-\u9fa5])(?:副本|备份)(?:$|[^\u4e00-\u9fa5])/;
  if (BACKUP.test(base) || dirs.some((d) => dirMark.test(d))) return { kind: 'backup', why: '不写备份副本[回退走git]' };
  for (const re of ARCHIVE) if (re.test(s)) return { kind: 'archive', why: '归档目录只读' };
  return null;
}

/** H1用:只对js家族返回true */
export function guardTarget(p) {
  return CODE_EXT.test(String(p || ''));
}

function nodeBin() {
  if (process.env.DSH_NODE) return process.env.DSH_NODE;
  if (process.env.NODE_EXE) return process.env.NODE_EXE;
  if (!process.versions.electron) return process.execPath;
  const bundled = join(homedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin', 'node.exe');
  return existsSync(bundled) ? bundled : null;
}

export function verifySyntax(file) {
  const bin = nodeBin();
  if (!bin) return { ok: true, detail: 'no-node' };
  const r = spawnSync(bin, ['--check', file], { encoding: 'utf8', timeout: 16000 });
  if (r.status === 0) return { ok: true, detail: '' };
  const err = String((r.stderr || '').trim().split(String.fromCharCode(10)).slice(0, 3).join(' ')).slice(0, 200);
  return { ok: false, detail: err || ('exit ' + r.status) };
}

const CMD_EXT = /\.(cmd|bat)$/i;
export function verifyCmd(file) {
  let buf;
  try { buf = readFileSync(file); } catch { return { ok: true, detail: 'unreadable' }; }
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] > 0x7f) return { ok: false, detail: 'non-ASCII byte at ' + i };
    if (buf[i] === 0x0a && (i === 0 || buf[i - 1] !== 0x0d)) return { ok: false, detail: 'bare LF at ' + i };
  }
  return { ok: true, detail: '' };
}

/** 构造允许写入的根目录列表:过滤DSH_WRITE_ROOTS尾分号产生的空串并去尾斜杠(Gemini 4 Neon) */
function writeRoots() {
  return [
    ...(process.env.DSH_WRITE_ROOTS ? process.env.DSH_WRITE_ROOTS.split(';') : []),
    homedir() + '\\documents\\创作与档案',
    homedir() + '\\documents\\女仆团-工作区',
    'e:\\dev\\cache\\dsh-scratch',
    'e:\\dev\\dsh-plugins',
    'e:\\dev\\projects',
    'e:\\dev\\tools',
    'e:\\dev\\工作',
    'e:\\dev\\文档',
    homedir() + '\\.dsh',
    homedir() + '\\.astrbot',
  ]
    .map((s) => String(s || '').trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase())
    .filter(Boolean);
}

/** 判定目标路径是否在约定写入根目录下(严格目录边界,消解..后比对)(Gemini 4 Neon) */
export function isAllowedWritePath(target) {
  const resolved = resolveAnyPath(target);
  const low = String(resolved).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  if (!low) return false;
  return writeRoots().some((root) => low === root || low.startsWith(root + '\\'));
}

function pathWarn(target) {
  if (isAllowedWritePath(target)) return;
  try {
    const logPath = guardsLog();
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, new Date().toISOString() + ' [path-warn] write outside约定目录: ' + target + '\n');
  } catch { /* 可吞:告警写不进去不影响写入本身 */ }
}

/** 守卫日志落点:按包位置推导,不再硬编码正本盘符(2026-11-30 修) */
const guardsLog = () => process.env.DSH_GUARDS_LOG
  || join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '_logs', 'dsh-guards.log');

const LOCKS = new Map();

export function mount(ctx, config = {}) {
  // 2026-11-30(修):配置里显式关掉要真关——原来只认MAID_GATE_SYNTAX,enabled:false照挂
  if (config.enabled === false) return { enabled: false, reason: 'disabled' };
  const syntaxOn = process.env.MAID_GATE_SYNTAX !== '0' && config.syntax !== false;
  const scopeOn = process.env.MAID_GATE_SCOPE !== '0' && config.scope !== false;
  // 2026-11-30(修):mode活读——原来apply时读一次冻在闭包,改gate-modes.json对text-guard不生效
  const modeOf = () => String((typeof config.getMode === 'function' ? config.getMode() : (config.mode || 'block')) || 'block').toLowerCase();
  const warned = new Set();
  const warnLog = (msg) => {
    try {
      const logPath = guardsLog();
      mkdirSync(dirname(logPath), { recursive: true });
      appendFileSync(logPath, new Date().toISOString() + ' [text-guard:warn] ' + msg + '\n');
    } catch { /* 可吞:记录失败不影响写入 */ }
  };
  const shouldWarnOnly = (exec, kind, target) => {
    const mode = modeOf();
    if (mode === 'warn') return true;
    if (mode !== 'warn-once') return false;
    const sid = exec?.agent?.session?.id || 'global';
    const k = sid + '|' + kind + '|' + normLockKey(target);
    if (warned.has(k)) return false;
    warned.add(k);
    return true;
  };
  if (typeof ctx?.on !== 'function') return { enabled: false, reason: 'no-on' };
  const offExecute = ctx.on('tools/execute', async (exec, next) => {
    const targets = targetsOf(exec);
    if (!targets.length) return next();
    // 2026-11-30(修):热改gate-modes.json为off要当场停手,不必重载插件
    if (modeOf() === 'off') return next();
    for (const target of targets) {
      if (scopeOn) {
        const hit = classifyPath(target);
        if (hit) {
          if (!shouldWarnOnly(exec, 'scope', target)) throw new Error('[text-guard]拒绝写入:' + hit.why + '｜' + target);
          warnLog('would-block ' + hit.why + '｜' + target);
        }
      }
      if (config.pathWarn !== false) pathWarn(target);
    }
    const verifyEntries = targets
      .map((target) => ({
        target,
        lockKey: normLockKey(target),
        needSyntax: syntaxOn && guardTarget(target),
        needCmd: CMD_EXT.test(target),
      }))
      .filter((e) => e.needSyntax || e.needCmd)
      .sort((a, b) => a.lockKey.localeCompare(b.lockKey));
    if (!verifyEntries.length) return next();

    // 2026-12-07(Gemini 4 Neon): 多目标按lockKey字典序串行加锁防死锁,任一目标语法不通过全部回滚
    const acquired = [];
    for (const entry of verifyEntries) {
      const prev = LOCKS.get(entry.lockKey) || Promise.resolve();
      let release;
      const gate = prev.then(() => new Promise((r) => { release = r; }));
      LOCKS.set(entry.lockKey, gate);
      acquired.push({ ...entry, prev, gate, getRelease: () => release });
    }
    for (const a of acquired) await a.prev;
    try {
      const snaps = acquired.map((a) => ({
        ...a,
        before: existsSync(a.target) ? readFileSync(a.target) : null,
      }));
      const restoreAll = () => {
        for (const s of snaps) {
          if (s.before === null) { try { rmSync(s.target); } catch { /* 可吞:删不掉就留着 */ } }
          else { try { writeFileSync(s.target, s.before); } catch { /* 可吞:Windows锁冲突时回滚失败不掩盖语法报错 */ } }
        }
      };
      // 2026-11-30(修):验校做成幂等口,内层call-gate在落改件台账前先调一次
      //   本件在洋葱外层,自己这层验完才回滚,内层台账已经写了改盘成功 ⇒ 假台账
      let verified = false;
      const runPostVerify = () => {
        if (verified) return;
        verified = true;
        for (const s of snaps) {
          if (s.needSyntax && existsSync(s.target)) {
            const v = verifySyntax(s.target);
            if (!v.ok) {
              if (shouldWarnOnly(exec, 'syntax', s.target)) warnLog('syntax would-rollback ' + s.target + '｜' + v.detail);
              else { restoreAll(); exec.__dshRolledBack = true; throw new Error('[text-guard]语法没过,已回滚:' + s.target + '｜' + v.detail); }
            }
          }
          if (s.needCmd && existsSync(s.target)) {
            const v = verifyCmd(s.target);
            if (!v.ok) {
              if (shouldWarnOnly(exec, 'cmd', s.target)) warnLog('cmd would-rollback ' + s.target + '｜' + v.detail);
              else { restoreAll(); exec.__dshRolledBack = true; throw new Error('[text-guard].cmd只许ASCII+CRLF,已回滚:' + s.target + '｜' + v.detail); }
            }
          }
        }
      };
      try { exec.__verifyWrite = runPostVerify; } catch { /* 可吞:宿主把exec冻住就退回只在本层验 */ }
      try {
        const result = await next();
        runPostVerify();
        return result;
      } finally {
        try { delete exec.__verifyWrite; } catch { /* 可吞:清不掉不影响判定 */ }
      }
    } finally {
      for (let i = acquired.length - 1; i >= 0; i -= 1) {
        const a = acquired[i];
        a.getRelease()();
        if (LOCKS.get(a.lockKey) === a.gate) LOCKS.delete(a.lockKey);
      }
    }
  });
  // 2026-11-29:热重载要把监听解掉，否则旧实例的回滚闸一直挂着
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => { if (typeof offExecute === 'function') offExecute(); });
  }
  return { enabled: true, syntax: syntaxOn, scope: scopeOn, mode: modeOf() };
}