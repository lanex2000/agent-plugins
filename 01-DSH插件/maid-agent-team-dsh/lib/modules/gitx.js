/**
 * 做什么:gitx.js —— 把git收进女仆团的流程面:文件分类 + 仓库读数 + 受控提交
 * 入口:NAME、CLASSES、classifyPath、repoOf、statusOf、commitAll、anchorOf
 * 判据:node --check本文件；红＝node --check失败或导出契约不符
 * 变更:2026-11-24 commitAll去掉--no-verify;2026-11-28 repoOf防ENOTDIR;2026-12-12 分支保护改小写比对、realpathSync校验仓内归属拒越界、子路径提交带 -- rel
 * ⚠ 踩过:(暂无)
 */
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

// === 路径分类规则 ===
export const NAME = 'gitx';

export const CLASSES = {
  A: { key: 'A', label: '受控件', git: '必须', rule: '代码/技能/文档/注册表：走分支 + 提交，合并由大人定' },
  B: { key: 'B', label: '运行时数据', git: '不入', rule: '台账/审计/载入日志：append-only，写在仓外 _logs，靠纪律不靠版本' },
  C: { key: 'C', label: '交接结算件', git: '入', rule: '交接卡、回件台账：交接卡入 git（可追溯），台账 append-only 不入' },
  D: { key: 'D', label: '会话产物', git: '不入', rule: '会话日志、记忆库：在用户目录，容量大且高频，不版本化' },
  E: { key: 'E', label: '临时件', git: '不入', rule: 'scratch/预览/抓取：用完即清，绝不落仓' },
  F: { key: 'F', label: '用户配置', git: '可选', rule: 'profile/AGENTS.md：默认不动；要做 dotfiles 版本化另议' },
};

const RULES = [
  [/[\\/]_logs[\\/]|[\\/]logs[\\/]ledger-|\.jsonl$|\.log$/i, 'B', '日志与台账'],
  [/handoff-\d{8}-\d{4}\.md$/i, 'C', '交接卡'],
  [/回件台账-/i, 'B', '回件台账（append-only）'],
  [/[\\/]\.dsh[\\/]sessions|[\\/]\.astrbot[\\/]|liang-mode-sessions\.jsonl/i, 'D', '会话产物'],
  [/[\\/]Cache[\\/]dsh-scratch|[\\/]\.dsh-office\.|page-\d{4}\.png$/i, 'E', '临时件'],
  [/[\\/]\.dsh[\\/]profiles[\\/]|[\\/]AGENTS\.md$/i, 'F', '用户配置'],
  [/[\\/]DSH-Plugins[\\/]|[\\/]Lane-DSH-TUI[\\/]|[\\/]thsvar-mcp[\\/]|skills[\\/].*SKILL\.md$/i, 'A', '受控件'],
];

/** 分类一个路径 → { class, label, git, rule, why } */
export function classifyPath(p) {
  const s = String(p || '');
  for (const [re, key, why] of RULES) {
    if (re.test(s)) {
      const c = CLASSES[key];
      return { class: c.key, label: c.label, git: c.git, rule: c.rule, why };
    }
  }
  return { class: '?', label: '未分类', git: '待判', rule: '先归类再动：放进 A–F 之一，别留野件', why: '' };
}

// === 仓库探测与状态 ===
function git(dir, args) {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 24000, windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    }).trim();
  } catch {
    return null;
  }
}

const REPO_TTL_MS = 30_000;
const repoCache = new Map();

function markerRoot(start) {
  let dir = start;
  for (let i = 0; i < 24 && dir; i += 1) {
    try { if (existsSync(join(dir, '.git'))) return dir; } catch { return null; }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

/** 路径所在仓库根(不在仓里返回null) */
export function repoOf(path) {
  const p = resolve(String(path || '.'));
  let start = dirname(p);
  if (existsSync(p)) {
    try { start = statSync(p).isDirectory() && !p.endsWith('.git') ? p : dirname(p); } catch { start = dirname(p); }
  }
  let dir = start;
  while (dir && !existsSync(dir)) {
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  const now = Date.now();
  const hit = repoCache.get(start);
  if (hit && now - hit.at < REPO_TTL_MS) return hit.v;
  let out = null;
  const root = markerRoot(dir);
  if (root) {
    let isPlainRepo = false;
    try { isPlainRepo = statSync(join(root, '.git')).isDirectory(); } catch { isPlainRepo = false; }
    const real = isPlainRepo ? root : (git(root, ['rev-parse', '--show-toplevel']) || root);
    out = process.platform === 'win32' ? real.replace(/\//g, '\\') : real;
    if (repoCache.size > 512) repoCache.delete(repoCache.keys().next().value);
    repoCache.set(root, { v: out, at: now });
    repoCache.set(start, { v: out, at: now });
    return out;
  }
  if (repoCache.size > 512) repoCache.delete(repoCache.keys().next().value);
  repoCache.set(start, { v: out, at: now });
  return out;
}

/** 仓库读数:分支、HEAD、脏项统计(只读) */
export function statusOf(path) {
  const repo = repoOf(path);
  if (!repo) return { repo: null, branch: null, head: null, dirty: 0, untracked: 0, clean: true };
  let branch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branch || branch === 'HEAD') {
    branch = git(repo, ['symbolic-ref', '--short', 'HEAD']) || '(detached)';
  }
  const head = git(repo, ['rev-parse', '--short', 'HEAD']) || '';
  const statusRaw = git(repo, ['status', '--porcelain']);
  if (statusRaw === null) {
    return { repo, branch, head, dirty: 0, untracked: 0, clean: false, error: 'git status 失败' };
  }
  const lines = statusRaw.split('\n').filter(Boolean);
  const untracked = lines.filter((l) => l.startsWith('??')).length;
  const dirty = lines.length - untracked;
  return { repo, branch, head, dirty, untracked, clean: lines.length === 0 };
}

// === 受控提交与锚点 ===
function safeRealpath(p) {
  const abs = resolve(String(p || '.'));
  try { return realpathSync(abs); } catch { /* 目标可能已删，沿最近存在祖先解析 */ }
  let cur = abs;
  const tail = [];
  while (cur) {
    const up = dirname(cur);
    if (up === cur) break;
    tail.unshift(cur.slice(up.length).replace(/^[\\/]+/, ''));
    cur = up;
    if (existsSync(cur)) {
      try { return join(realpathSync(cur), ...tail); } catch { break; }
    }
  }
  return abs;
}

/**
 * 受控提交:默认**拒绝在main上直接提交**(共享仓铁律)，要提交先开分支
 * @returns {{ok:boolean, sha?:string, branch?:string, error?:string}}
 */
export function commitAll(path, message, opts = {}) {
  const st = statusOf(path);
  if (!st.repo) return { ok: false, error: '不在git仓库里：' + path };
  if (st.error) return { ok: false, error: st.error };
  const br = String(st.branch || '').trim();
  const brLow = br.toLowerCase();
  const isProtected = !brLow || brLow === 'main' || brLow === 'master' || brLow === 'head' || brLow === '(detached)';
  if (isProtected && !opts.allowMain) {
    return { ok: false, error: '当前在受保护分支/游离态(' + (br || 'HEAD') + ')：先开分支或worktree再提交[allowMain可破例]' };
  }
  const msg = String(message || '').trim();
  if (!msg) return { ok: false, error: '提交信息不能为空[写清产物与判据]' };
  const repoAbs = safeRealpath(st.repo);
  const targetAbs = safeRealpath(path);
  const rel = relative(repoAbs, targetAbs).replace(/\\/g, '/');
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
    return { ok: false, error: '目标路径越出仓库范围，拒绝提交：' + path };
  }
  const pathSpec = rel && rel !== '.' ? ['--', rel] : [];
  const porRaw = git(st.repo, ['status', '--porcelain', ...pathSpec]);
  if (porRaw === null) return { ok: false, error: 'git status 失败' };
  const candidateFiles = porRaw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => line.slice(3).trim().replace(/^"(.*)"$/, '$1'))
    .map((f) => (f.includes(' -> ') ? f.split(' -> ').pop().trim() : f))
    .filter(Boolean);
  const FORBIDDEN_COMMIT_RE = /(?:^|[\\/])(?:\.env(?:\.[^\\/]+)?|[^\\/]*\.(?:pem|key|p12|pfx)|id_rsa|id_ed25519|credentials\.json|secrets\.json)$/i;
  const blockedFiles = candidateFiles.filter((f) => {
    if (FORBIDDEN_COMMIT_RE.test(f)) return true;
    const c = classifyPath(f);
    return c.class === 'B' || c.class === 'D' || c.class === 'E';
  });
  if (blockedFiles.length > 0) {
    const sample = blockedFiles.slice(0, 8).join(', ');
    const more = blockedFiles.length > 8 ? ' 等共 ' + blockedFiles.length + ' 项' : '';
    return { ok: false, error: '检测到 B/D/E 类或敏感凭据禁提文件，已拒绝自动暂存：' + sample + more };
  }
  if (git(st.repo, ['add', '-A', ...pathSpec]) === null) return { ok: false, error: 'git add 失败' };
  const pendingRaw = git(st.repo, ['diff', '--cached', '--name-only', ...pathSpec]);
  if (pendingRaw === null) return { ok: false, error: 'git diff --cached 失败' };
  const pending = pendingRaw.trim();
  if (!pending) return { ok: false, sha: st.head, branch: st.branch, noChanges: true, error: '没有改动可提交（HEAD 仍是 ' + st.head + '）' };
  if (git(st.repo, ['commit', '-m', msg, ...pathSpec]) === null) return { ok: false, error: 'git commit 失败（看仓内 commit-msg 钩子的报错）' };
  return { ok: true, sha: git(st.repo, ['rev-parse', '--short', 'HEAD']) || '', branch: st.branch };
}

/** 留痕用:一条锚(HEAD + 分支)，失败返回null，绝不抛 */
export function anchorOf(path) {
  const st = statusOf(path);
  return st.repo ? { repo: st.repo, branch: st.branch, head: st.head } : null;
}
