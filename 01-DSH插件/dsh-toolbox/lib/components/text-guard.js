/**
 * 做什么:components/text-guard.js —— 写盘闸(H1语法/.cmd自检回滚+H4归档与备份边界拦截)
 * 入口:NAME、classifyPath、verifySyntax、verifyCmd、guardTarget、targetOf、targetsOf、isAllowedWritePath、mount
 * 判据:node --check本文件;归档与备份拦截、写后语法回滚、动态多盘符目录边界与warn-once生效
 * 变更:2026-12-20(Gemini 4 Neon) 收敛:覆盖write/edit/ops_batch/apply_patch与filePath,全路径统一resolve消解..;BACKUP正则收紧为.bak[.-]\d+[\w.-]*$避免误伤app.js.bak-notes.md;writeRoots()动态适配cwd与多盘符(c:/d:/e:及baseRoots提取盘符)并过滤DSH_WRITE_ROOTS空根;归档写入接入一次性archive审批票逃生口(同rootCallId幂等);allEntries按lockKey去重合并needSyntax/needCmd防同文件双操作自死锁;写日志改用bjTimestamp
 * ⚠ 踩过:批量脚本改注释把源码改坏过,写盘后必须验语法并回滚;两路并发写同文件须按归一路径串行加锁
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { getDshHome, getDshScratch } from '../../../_shared/core/dsh-paths.mjs';
import { dirname, join, normalize } from 'node:path';
import { resolveSessionId } from '../../../_shared/core/session-id.mjs';
import { fileURLToPath } from 'node:url';
import { bjTimestamp, resolveRootCallId } from '../../../_shared/core/obs-writer.mjs';
import * as gateGuard from './gate-guard.js';
import { WRITE_INVALIDATE_TOOLS, extractWritePaths, resolveAnyPath } from './shared.js';

// === 常量与规则表 ===
export const NAME = 'text-guard';

const CODE_EXT = /\.(js|mjs|cjs)$/i;
const MAX_WARNED = 512;
const ARCHIVE = [
  /[\\/]合并[\\/]分类[\\/]/,
  /[\\/]AB存档[\\/]/,
  /[\\/]女仆团-总档[^\\/]*[\\/]data[\\/]/,
  /[\\/]05-历史存档[\\/]/,
];
/** 备份副本一律不许写(含.bak.<时间戳>与带日期bak;收紧避免误伤 app.js.bak-notes.md) */
const BACKUP = /\.(bak|backup|old|orig|rej|swp)$|\.bak[.-]\d+[\w.-]*$|(^|[\\/])副本(?:$|[^\u4e00-\u9fa5])/i;
const SYS_TMP_KEY = (() => {
  try { return String(tmpdir() || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(); }
  catch { return ''; }
})();

// === 路径提取与分类 ===
/** 归一锁键:消除Windows斜杠与大小写差异 */
function normLockKey(p) {
  return String(resolveAnyPath(p) || '').replace(/\\/g, '/').toLowerCase();
}

function normSlashLower(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** 沿路径向上解析最近已存在父目录的 realpath,防软链穿出临时目录边界 */
function resolveRealWithParent(p) {
  const start = normalize(String(p || ''));
  if (!start) return '';
  let cur = start;
  const tail = [];
  for (let i = 0; i < 64; i += 1) {
    try {
      const rp = realpathSync(cur);
      return tail.length ? join(rp, ...tail.reverse()) : rp;
    } catch {
      const parent = dirname(cur);
      if (!parent || parent === cur) break;
      tail.push(cur.slice(parent.length).replace(/^[\\/]+/, ''));
      cur = parent;
    }
  }
  return start;
}

let _scratchRootsCache = { key: null, roots: [] };

function scratchRootKeys() {
  let dshScratch = '';
  try { dshScratch = getDshScratch() || ''; } catch { /* 可吞:无 scratch 配置时跳过 */ }
  let sysTmp = '';
  try { sysTmp = tmpdir() || ''; } catch { /* 可吞 */ }
  const localApp = process.env.LOCALAPPDATA || '';
  const cacheKey = `${dshScratch}\0${sysTmp}\0${localApp}`;
  if (_scratchRootsCache.key === cacheKey) return _scratchRootsCache.roots;
  const raw = [];
  if (dshScratch) raw.push(dshScratch);
  if (sysTmp) raw.push(sysTmp);
  if (SYS_TMP_KEY) raw.push(SYS_TMP_KEY);
  if (localApp) raw.push(join(localApp, 'Temp'));
  if (process.platform !== 'win32') raw.push('/tmp', '/var/tmp');
  const keys = new Set();
  for (const r of raw) {
    const k1 = normSlashLower(r);
    if (k1) keys.add(k1);
    const k2 = normSlashLower(resolveRealWithParent(r));
    if (k2) keys.add(k2);
  }
  const roots = [...keys];
  _scratchRootsCache = { key: cacheKey, roots };
  return roots;
}

function isUnderRootKey(candidate, roots) {
  if (!candidate) return false;
  return roots.some((rk) => candidate === rk || candidate.startsWith(rk + '/'));
}

/** 判定目标路径是否位于真实临时缓存/草稿目录(已消解 .. 穿越与软链) */
export function isScratchWritePath(p) {
  const s = resolveAnyPath(p);
  if (!s) return false;
  const low = normSlashLower(s);
  if (/^(?:%(?:temp|tmp)%|\$env:(?:temp|tmp))(?:\/|$)/i.test(low)) return true;
  const realLow = normSlashLower(resolveRealWithParent(s));
  const roots = scratchRootKeys();
  return isUnderRootKey(low, roots) && isUnderRootKey(realLow, roots);
}

/** 提取写盘工具涉及的全部目标路径(委托shared.extractWritePaths,保留resolve原大小写) */
export function targetsOf(exec) {
  return extractWritePaths(exec, { normalize: false, tools: WRITE_INVALIDATE_TOOLS });
}

/** 取写盘工具的目标路径(自动去前缀并消解相对路径/..;兼容ops_batch与apply_patch首个目标) */
export function targetOf(exec) {
  return targetsOf(exec)[0] || null;
}

/** H4:路径级拦截(归档只读/备份副本); 临时缓存目录允许写草稿/导出摘要 */
export function classifyPath(p) {
  const s = resolveAnyPath(p);
  if (!s) return null;
  for (const re of ARCHIVE) if (re.test(s)) return { kind: 'archive', why: '归档目录只读' };
  // 临时缓存目录(真实 dsh-scratch/tmpdir)放宽写草稿与导出摘要, 不做无谓备份误拦
  if (isScratchWritePath(s)) return null;
  // 备份判定看文件名与独立名为「副本/备份」的目录段(如「副本管理」不拦)
  const base = s.split(/[\\/]/).pop() || '';
  const dirs = s.split(/[\\/]/).slice(0, -1);
  const dirMark = /(?:^|[^\u4e00-\u9fa5])(?:副本|备份)(?:$|[^\u4e00-\u9fa5])/;
  if (BACKUP.test(base) || dirs.some((d) => dirMark.test(d))) return { kind: 'backup', why: '不写备份副本[回退走git]' };
  return null;
}

/** H1用:只对js家族返回true */
export function guardTarget(p) {
  return CODE_EXT.test(String(p || ''));
}

// === 语法与编码自检 ===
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
  const r = spawnSync(bin, ['--check', file], { encoding: 'utf8', timeout: 16000, windowsHide: true });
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

// === 写入目录边界 ===
const DEV_SUBDIRS = [
  'dev\\cache\\dsh-scratch',
  'dev\\dsh-plugins',
  'dev\\projects',
  'dev\\tools',
  'dev\\工作',
  'dev\\文档',
];

/** 构造允许写入的根目录列表:仅从工作区/环境变量推导盘符,不硬编码 c:/d:/e: 全盘放开 */
function writeRoots() {
  const envRoots = process.env.DSH_WRITE_ROOTS ? process.env.DSH_WRITE_ROOTS.split(';') : [];
  const cwd = process.cwd();
  const scratch = getDshScratch();
  const dshHome = getDshHome();
  const home = homedir();
  const baseRoots = [
    ...envRoots,
    cwd,
    tmpdir(),
    home + '\\documents\\创作与档案',
    home + '\\documents\\女仆团-工作区',
    scratch,
    dshHome,
    home + '\\.dsh',
    home + '\\.astrbot',
  ];
  const drives = new Set();
  for (const r of baseRoots) {
    const m = /^([A-Za-z]:)(?:[\\/]|$)/.exec(String(r || '').trim());
    if (m) drives.add(m[1].toLowerCase());
  }
  const multiDriveRoots = [];
  for (const d of drives) {
    for (const sub of DEV_SUBDIRS) multiDriveRoots.push(d + '\\' + sub);
  }
  return [...baseRoots, ...multiDriveRoots]
    .map((s) => String(s || '').trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase())
    .filter(Boolean);
}

/** 判定目标路径是否在约定写入根目录下(严格目录边界,消解..后比对; 临时缓存目录直接放行) */
export function isAllowedWritePath(target) {
  const resolved = resolveAnyPath(target);
  const low = String(resolved).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  if (!low) return false;
  if (isScratchWritePath(resolved)) return true;
  return writeRoots().some((root) => low === root || low.startsWith(root + '\\'));
}

function pathWarn(target) {
  if (isAllowedWritePath(target)) return;
  try {
    const logPath = guardsLog();
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, bjTimestamp() + ' [path-warn] write outside约定目录: ' + target + '\n');
  } catch { /* 可吞:告警写不进去不影响写入本身 */ }
}

/** 守卫日志落点:按包位置推导,不硬编码盘符 */
const guardsLog = () => process.env.DSH_GUARDS_LOG
  || join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '_logs', 'dsh-guards.log');

const LOCKS = new Map();

// === 钩子挂载与回滚锁 ===
export function mount(ctx, config = {}) {
  // 配置显式 disabled 时直接跳过挂载
  if (config.enabled === false) return { enabled: false, reason: 'disabled' };
  const syntaxOn = process.env.MAID_GATE_SYNTAX !== '0' && config.syntax !== false;
  const scopeOn = process.env.MAID_GATE_SCOPE !== '0' && config.scope !== false;
  // mode 活读,支持热改 gate-modes.json 即时生效
  const modeOf = () => String((typeof config.getMode === 'function' ? config.getMode() : (config.mode || 'block')) || 'block').toLowerCase();
  const warned = new Set();
  const warnLog = (msg) => {
    try {
      const logPath = guardsLog();
      mkdirSync(dirname(logPath), { recursive: true });
      appendFileSync(logPath, bjTimestamp() + ' [text-guard:warn] ' + msg + '\n');
    } catch { /* 可吞:记录失败不影响写入 */ }
  };
  const shouldWarnOnly = (exec, kind, target) => {
    const mode = modeOf();
    if (mode === 'warn') return true;
    if (mode !== 'warn-once') return false;
    const sid = resolveSessionId(exec);
    const k = sid + '|' + kind + '|' + normLockKey(target);
    if (warned.has(k)) return false;
    if (warned.size >= MAX_WARNED) {
      const oldest = warned.values().next().value;
      if (oldest !== undefined) warned.delete(oldest);
    }
    warned.add(k);
    return true;
  };
  if (typeof ctx?.on !== 'function') return { enabled: false, reason: 'no-on' };
  const offExecute = ctx.on('tools/execute', async (exec, next) => {
    const targets = targetsOf(exec);
    if (!targets.length) return next();
    // 热改gate-modes.json为off时当场停手,不必重载插件
    if (modeOf() === 'off') return next();
    for (const target of targets) {
      if (scopeOn) {
        const hit = classifyPath(target);
        if (hit) {
          // 归档目录写入接入一次性审批票逃生口(同rootCallId幂等)
          if (hit.kind === 'archive' && gateGuard.consumeTicketForExec(exec, resolveSessionId(exec), 'archive', resolveRootCallId(exec))) {
            warnLog('ask-approved archive write｜' + target);
          } else if (!shouldWarnOnly(exec, 'scope', target)) {
            // 仅在 hit.kind === 'archive' 时附加归档审批提示; backup 提示改写临时目录或走 git
            const nextHint = hit.kind === 'archive'
              ? '；确需写入归档目录请先经提问工具获批(ask_user_question id:"archive_confirm")'
              : '；草稿/摘要请写入 dsh-scratch 临时目录, 代码回退直接用 git';
            throw new Error('[text-guard]拒绝写入:' + hit.why + '｜' + target + nextHint);
          } else {
            warnLog('would-block ' + hit.why + '｜' + target);
          }
        }
      }
      if (config.pathWarn !== false) pathWarn(target);
    }
    // 按lockKey去重并合并needSyntax/needCmd;同一调用内同文件双操作(含大小写变体)不能各排一个锁造成自死锁
    const mergedEntries = new Map();
    for (const target of targets) {
      const lockKey = normLockKey(target);
      if (!lockKey) continue;
      const needSyntax = syntaxOn && guardTarget(target);
      const needCmd = CMD_EXT.test(target);
      const cur = mergedEntries.get(lockKey);
      if (cur) {
        cur.needSyntax = cur.needSyntax || needSyntax;
        cur.needCmd = cur.needCmd || needCmd;
      } else {
        mergedEntries.set(lockKey, { target, lockKey, needSyntax, needCmd });
      }
    }
    const allEntries = [...mergedEntries.values()].sort((a, b) => a.lockKey.localeCompare(b.lockKey));
    if (!allEntries.some((e) => e.needSyntax || e.needCmd)) return next();

    // 存在任一需验目标时，对全部 targets 串行加锁并快照，失败统一 restoreAll
    const acquired = [];
    for (const entry of allEntries) {
      const prev = LOCKS.get(entry.lockKey) || Promise.resolve();
      let release;
      const gate = prev.then(() => new Promise((r) => { release = r; }));
      LOCKS.set(entry.lockKey, gate);
      acquired.push({ ...entry, prev, gate, getRelease: () => release });
    }
    try {
      for (const a of acquired) await a.prev;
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
      // 验校保持幂等,供内层 call-gate 在落改件台账前提前触发,避免回滚后残留假台账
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
        try {
          const release = a.getRelease();
          if (typeof release === 'function') release();
        } catch { /* 可吞:释放异常不能挡住后续锁归还 */ }
        if (LOCKS.get(a.lockKey) === a.gate) LOCKS.delete(a.lockKey);
      }
    }
  });
  // 卸载时解绑监听并清理已告警集合,防热重载残留旧回滚闸
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => { if (typeof offExecute === 'function') offExecute(); warned.clear(); });
  }
  return { enabled: true, syntax: syntaxOn, scope: scopeOn, mode: modeOf() };
}
