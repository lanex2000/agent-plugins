/**
 * 做什么:gitx.js —— 把git收进女仆团的流程面:文件分类 + 仓库读数 + 受控提交
 * 入口:NAME、CLASSES、classifyPath、repoOf、statusOf、commitAll、anchorOf
 * 判据:node --check本文件；红＝node --check失败或导出契约不符
 * 变更:2026-11-24 commitAll去掉--no-verify(原来绕过仓内commit-msg钩子)；无改动时返回ok:false并写清HEAD
 * 2026-11-28(Gemini 4 Neon): repoOf对普通文件先取dirname防ENOTDIR,并限制非git目录向上遍历至多8层(判据:node --check)
 * 变更:2026-10-28 样式梳理(task-28):补五段头与「可吞:」注释；行为未改
 * ⚠ 踩过:(暂无)
 *
 * 大人令(2026-10-23):工作流/SOP内任意操作优先走git；共享仓不直接改别人工作区
 * 本件是**判据与动作的唯一实现**，其余组件只调用，不各自拼命令
 */
import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const NAME = 'gitx';

/** 六类文件(真源就是本件；README「工具面」与maid_git工具说明引用它，不再指向仓内不存在的设计稿)。 */
export const CLASSES = {
  A: { key: 'A', label: '受控件', git: '必须', rule: '代码/技能/文档/注册表：走分支 + 提交，合并由大人定。' },
  B: { key: 'B', label: '运行时数据', git: '不入', rule: '台账/审计/载入日志：append-only，写在仓外 _logs，靠纪律不靠版本。' },
  C: { key: 'C', label: '交接结算件', git: '入', rule: '交接卡、回件台账：交接卡入 git（可追溯），台账 append-only 不入。' },
  D: { key: 'D', label: '会话产物', git: '不入', rule: '会话日志、记忆库：在用户目录，容量大且高频，不版本化。' },
  E: { key: 'E', label: '临时件', git: '不入', rule: 'scratch/预览/抓取：用完即清，绝不落仓。' },
  F: { key: 'F', label: '用户配置', git: '可选', rule: 'profile/AGENTS.md：默认不动；要做 dotfiles 版本化另议。' },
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

/** 分类一个路径 → { class, label, git, rule, why }。 */
export function classifyPath(p) {
  const s = String(p || '');
  for (const [re, key, why] of RULES) {
    if (re.test(s)) {
      const c = CLASSES[key];
      return { class: c.key, label: c.label, git: c.git, rule: c.rule, why };
    }
  }
  return { class: '?', label: '未分类', git: '待判', rule: '先归类再动：放进 A–F 之一，别留野件。', why: '' };
}

function git(dir, args) {
  try {
    return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 24000 }).trim();
  } catch (e) {
 // 可吞:git不可用/不是仓(非零退出、ENOENT)⇒ 调用方按「没有git信息」处理；留痕一次由调用方gate记
    return null;
  }
}

// 2026-12-06(Neon P1): 仓根识别不再每层起 git.exe——先按 .git 标记向上找, 命中后才问 git 要 toplevel;
// 结果按起点目录做 30 秒 TTL 缓存(写盘热路径每次同步起子进程, Windows 上单次 300~600ms)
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
  // 2026-11-30(修):新建的深层路径先向上找到第一个存在的祖先,否则一进循环就退出判null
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
    // 2026-12-06(Neon 复审): 普通仓的 .git 是目录 ⇒ 直接认定 root, 零子进程;
    // 只有 .git 是文件(worktree/submodule)时才需要问 git 要真实 toplevel
    let isPlainRepo = false;
    try { isPlainRepo = statSync(join(root, '.git')).isDirectory(); } catch { isPlainRepo = false; }
    const real = isPlainRepo ? root : (git(root, ['rev-parse', '--show-toplevel']) || root);
    // 2026-11-30(修):只有Windows需要反斜杠;POSIX下硬转会得到 \\tmp\\x,statusOf直接失准
    out = process.platform === 'win32' ? real.replace(/\//g, '\\') : real;
    // 缓存按仓根存:同一仓不同子目录共享一次结果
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
  const branch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']) || '(detached)';
  const head = (git(repo, ['rev-parse', '--short', 'HEAD']) || '');
  const lines = (git(repo, ['status', '--porcelain']) || '').split('\n').filter(Boolean);
  const untracked = lines.filter((l) => l.startsWith('??')).length;
  const dirty = lines.length - untracked;
  return { repo, branch, head, dirty, untracked, clean: lines.length === 0 };
}

/**
 * 受控提交:默认**拒绝在main上直接提交**(共享仓铁律)，要提交先开分支
 * @returns {{ok:boolean, sha?:string, branch?:string, error?:string}}
 */
export function commitAll(path, message, opts = {}) {
  const st = statusOf(path);
  if (!st.repo) return { ok: false, error: '不在git仓库里：' + path };
  const br = String(st.branch || '').trim();
  const isProtected = !br || br === 'main' || br === 'master' || br === 'HEAD' || br === '(detached)';
  if (isProtected && !opts.allowMain) {
    return { ok: false, error: '当前在受保护分支/游离态(' + (br || 'HEAD') + ')：先开分支或worktree再提交[allowMain可破例]' };
  }
  const msg = String(message || '').trim();
  if (!msg) return { ok: false, error: '提交信息不能为空[写清产物与判据]' };
  const targetAbs = resolve(String(path || '.'));
  const repoAbs = resolve(st.repo);
  const rel = relative(repoAbs, targetAbs).replace(/\\/g, '/');
  const isSubPath = Boolean(rel) && rel !== '.' && !rel.startsWith('..') && !isAbsolute(rel);
  const addArgs = isSubPath ? ['add', '-A', '--', rel] : ['add', '-A'];
  if (git(st.repo, addArgs) === null) return { ok: false, error: 'git add 失败' };
  const pending = (git(st.repo, ['diff', '--cached', '--name-only']) || '').trim();
  if (!pending) return { ok: false, sha: st.head, branch: st.branch, noChanges: true, error: '没有改动可提交（HEAD 仍是 ' + st.head + '）' };
  // 2026-11-24:去掉--no-verify——原来绕过了仓内commit-msg钩子(强制「判据:」行),等于自带闸自己拆
  if (git(st.repo, ['commit', '-m', msg]) === null) return { ok: false, error: 'git commit 失败（看仓内 commit-msg 钩子的报错）' };
  return { ok: true, sha: git(st.repo, ['rev-parse', '--short', 'HEAD']) || '', branch: st.branch };
}

/** 留痕用:一条锚(HEAD + 分支)，失败返回null，绝不抛。 */
export function anchorOf(path) {
  const st = statusOf(path);
  return st.repo ? { repo: st.repo, branch: st.branch, head: st.head } : null;
}
