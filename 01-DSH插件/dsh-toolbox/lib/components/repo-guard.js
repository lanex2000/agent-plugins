/**
 * 做什么:components/repo-guard.js —— 仓库守卫(原repo-guard-dsh，2026-10-27 并入dsh-guards)
 * 入口:classifyShell、check、mount
 * 规则:
 * ① ops_remove删.git目录 ⇒ 硬拦
 * ② shell命令命中6条危险git操作(push -f/+branch、reset --hard、clean -f、branch -D/--delete --force、checkout|restore .、删.git)⇒ 硬拦
 * 拦＝throw；不静默降级、不改写参数
 * 逃生口:env REPO_GUARD_OFF=1(与旧件同名同义)
 * 判据:node --check；node test/guards.cases.mjs全PASS；红＝危险git漏拦或正常提交误拦
 * 变更:2026-10-28 样式梳理(task-28):补五段头与可吞注释；行为未改
 * 2026-11-28(Gemini 4 Neon): 纳入ops_write_file/ops_edit_file/ops_replace/ops_remove与ops_run_background(判据:node --check)
 * 2026-11-30(Gemini 4 Neon): normalizeGit支持连续多个全局选项,classifyShell经stripSafeQuoted按段匹配
 * 2026-12-01(Gemini 4 Neon): 第二阶段收口——移除checkCommitMessage(不再强迫写判据:)与重复的isBackupPath(已由text-guard负责),保留6条危险git与禁删.git硬拦,并支持入口归一化字段
 * 2026-12-02(Gemini 4 Neon): 放宽git.exe/带路径git.exe匹配,补拦git branch -f -d与rd/Remove-Item/ri删.git变体,修复git clean -n my-file.txt误拦(DSH-P0-4)
 * ⚠ 踩过:(暂无)
 */

import { COMMAND_TOOLS, cmdText, commandSegments, stripSafeQuoted, toolName } from './shared.js';

// 2026-11-30(修):本闸只该管真命令——原来对maid_peer_send这类聊天工具也判,
//   讨论/复述危险命令的消息被拦死
const SHELL_TOOLS = new Set([...COMMAND_TOOLS, 'ops_run_background']);

const RISKY = [
  { re: /\bgit\s+push\b[^\n]*(?:--force\b|--force-with-lease\b|\s-[a-z]*f[a-z]*\b)/i,
    why: "force push会覆盖远端历史",
    fix: "改用普通push；确需覆盖先开分支并写理由" },
  // 2026-11-30(修):推送远端分支的+前缀等同强推
  { re: /\bgit\s+push\b[^\n]*\s\+[\w./-]+/i,
    why: "push +branch 等同于强推",
    fix: "去掉+号走普通push" },
  // 2026-11-30(修):-q这类短选项原来插在reset与--hard之间就漏拦
  { re: /\bgit\s+reset\b[^\n]*--hard\b/i,
    why: "reset --hard会丢未提交改动",
    fix: '已提交用"git revert"；未提交用"git stash"' },
  // 2026-12-02(Gemini 4 Neon): -f须在空白后作独立开关且豁免-n/--dry-run,防git clean -n my-file.txt误拦
  { re: /\bgit\s+clean\b(?![^\n]*(?:\s-[a-z]*n[a-z]*\b|\s--dry-run\b))[^\n]*(?:\s-[a-z]*f[a-z]*\b|\s--force\b)/i,
    why: "clean -f会删未跟踪文件",
    fix: '先"git clean -n"看清单再点名删' },
  // 2026-11-30(修):-D之外还有--delete --force,且-D可跟在别的短选项后
  // 2026-11-30(修2):只拦强删;大小写必须分开写在两条规则里,否则/i让-D命中-d
  // 2026-12-02(Gemini 4 Neon): 补拦git branch -f -d / -d -f / -fd / --force --delete等组合强删
  { re: /\bgit\s+branch\b[^\n]*(?:(?:--delete\b|\s-[a-z]*d[a-z]*\b)[^\n]*(?:--force\b|\s-[a-z]*f[a-z]*\b)|(?:--force\b|\s-[a-z]*f[a-z]*\b)[^\n]*(?:--delete\b|\s-[a-z]*d[a-z]*\b)|\s-(?:[a-z]*f[a-z]*d[a-z]*|[a-z]*d[a-z]*f[a-z]*)\b)/i,
    why: "branch 强删可能丢未合并提交",
    fix: '先"git branch --merged"确认，或用"-d"' },
  { re: /\bgit\s+branch\b[^\n]*\s-[a-zA-Z]*D\b/,
    why: "branch -D强删可能丢未合并提交",
    fix: '先"git branch --merged"确认，或用"-d"' },
  // 2026-11-30(修):整目录回退不只-- .这一种写法,checkout .与restore .同样致命
  // 2026-11-30(修2):checkout/restore之后的任意参数里查独立「.」——HEAD -- . 与 -- . 同样致命
  { re: /\bgit\s+checkout\b[^\n;&|]*\s+(?:--\s+)?\.(?:\s|$|;|&&|\|\|)/i,
    why: "整目录回退会丢失同仓的他人改动",
    fix: "例：git restore <file>" },
  // 2026-12-02(Gemini 4 Neon):restore分支排除仅取消暂存(--staged/-S且未带--worktree/-W),放行git restore --staged .
  { re: /\bgit\s+restore\b(?!(?:[^\n;&|]*(?:\s--staged\b|\s-S\b))(?!.*\s(?:--worktree\b|-W\b)))[^\n;&|]*\s+(?:--\s+)?\.(?:\s|$|;|&&|\|\|)/,
    why: "整目录回退会丢失同仓的他人改动",
    fix: "例：git restore <file>" },
  // 2026-11-30(修):-rf之外还有-fr/-r -f,rd /s也删得掉.git
  // 2026-12-02(Gemini 4 Neon): 补拦rd /q /s .git、Remove-Item .git -Recurse、ri -r -fo .git等删.git变体(不误拦.gitignore)
  { re: /(?:^|[\s;&|(])(?:[^\s;&|("']*[\\/])?(?:rm|rmdir|rd|del|erase|ri|Remove-Item)(?:\.exe)?\s+(?:[^\n;&|]*[\s"'\\/])?["']?\.git(?=[\\/\s"';&|]|$)/i,
    why: "删.git等于丢掉全部历史",
    fix: "弃仓就整体移动目录并留记录" },
];

/** 去掉git路径/扩展名与全局选项，把C:\...\git.exe --no-pager -C repo push --force归一成git push --force
 * 2026-11-30(修):带空格的引号路径(-C "E:/My Repo")与--no-pager原来都不认
 * 2026-11-30(Gemini 4 Neon): 补+量词支持连续多个全局选项,堵住--no-pager -C组合绕过
 * 2026-12-02(Gemini 4 Neon): 先把带路径/引号的git.exe归一成git,堵住Windows下git.exe绕过 */
function normalizeGit(s) {
  const withBareGit = String(s || '').replace(
    /(^|[\s;&|(])(?:"(?:[^"\n]*[\\/])?git(?:\.exe)?"|'(?:[^'\n]*[\\/])?git(?:\.exe)?'|(?:[^\s;&|("']*[\\/])?git(?:\.exe)?)(?=\s)/gi,
    '$1git'
  );
  return withBareGit.replace(
    /\bgit\s+(?:(?:(?:-C|-c|--git-dir|--work-tree)(?:=|\s+)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s]+)|--no-pager|--paginate|-p|--bare|--literal-pathspecs)\s+)+/gi,
    'git '
  );
}

export function classifyShell(cmd) {
  // 2026-11-27:先归一全局选项再匹配——原来字面量比对,带-C的force push直接漏过
  // 2026-11-30(Gemini 4 Neon): 先剥commit -m/echo安全引号再按段归一匹配,消除提交文案误拦与跨段误伤
  const stripped = stripSafeQuoted(cmd);
  if (!stripped) return null;
  for (const rawSeg of commandSegments(stripped)) {
    const seg = normalizeGit(rawSeg);
    for (const r of RISKY) if (r.re.test(seg)) return { why: r.why, fix: r.fix };
  }
  return null;
}

/** 纯判定:返回null或 { source, detail, message } */
export function check(exec) {
  const tn = exec?.name ?? exec?.tool?.name ?? "";
  const args = exec?.arguments ?? {};
  // 2026-12-01(Gemini 4 Neon): 优先复用入口归一化字段,同时兼容独立单测直传raw exec
  const key = exec?._tool || toolName(exec);

  if (key === "ops_remove") {
    // 2026-11-29:批量删走args.paths数组，原来只看单个path ⇒一次删多个就绕过去了
    const list = Array.isArray(args.paths) ? args.paths : [args.path ?? args.file_path ?? ""];
    for (const raw of list) {
      const p = String(raw ?? "");
      if (/(^|[\\/])\.git([\\/]|$)/i.test(p)) {
        return { source: "repo-guard", detail: "BLOCK remove-git " + tn + " " + p,
          message: "[repo-guard]危险操作:禁删.git目录,弃仓请整体移动并留记录" };
      }
    }
    return null;
  }

  // 2026-11-30(修):非命令工具直接放过,只对承载命令的工具判
  if (!SHELL_TOOLS.has(key)) return null;
  const cmd = (exec?._normalized ? exec._cmd : cmdText(args)) || String(args.script_path ?? "");
  if (!cmd) return null;
  const risky = classifyShell(cmd);
  if (risky) {
    return { source: "repo-guard", detail: "BLOCK risky " + tn + " :: " + String(cmd).slice(0, 200),
      message: "[repo-guard]危险git：" + risky.why + "，" + risky.fix };
  }
  return null;
}

export function mount(chain, config = {}) {
  chain.push({
    name: "repo-guard",
    enabled: config.enabled !== false && process.env.REPO_GUARD_OFF !== "1",
    check,
  });
  return chain;
}
