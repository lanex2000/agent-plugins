/**
 * 做什么:components/repo-guard.js —— 仓库守卫(原repo-guard-dsh,2026-10-27 并入dsh-guards)
 * 入口:classifyShell、check、mount
 * 规则:
 * ① ops_remove删.git目录(经resolveAnyPath消解后判定) ⇒ 硬拦
 * ② shell/run_code/script_path命中6条危险git操作(push -f/+branch、reset --hard、clean -f、branch -D/--delete --force、checkout|restore .|./|:/、删.git) ⇒ 硬拦
 * 逃生口:env REPO_GUARD_OFF=1
 * 判据:node --check;node test/guards.cases.mjs全PASS;红=危险git漏拦或正常提交误拦
 * 变更:2026-12-14: 删.git判定改用REMOVE_TOOLS,补拦宿主remove/delete_file/ops_delete_file
 * 2026-12-17(Gemini 4 Neon): v10 P0-4——run_code/code 接入 extractRunCodeShellPayloads 与 stripCodeLiterals,防写文档/纯数据字面量误拦
 * 变更:2026-12-12: normalizeGit循环剥离通用git全局开关;纳run_code与script_path文件内容检测;子命令忽略大小写并补./与:/;ops_remove经resolveAnyPath解析后再判.git
 * ⚠ 踩过:(暂无)
 */

import { closeSync, existsSync, openSync, readSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { SHELL_TOOLS, REMOVE_TOOLS, commandSegments, extractRunCodeShellPayloads, resolveAnyPath, stripCodeLiterals, stripComments, stripSafeQuoted } from './shared.js';

const WHOLE_TREE_TARGET = `(?:--\\s+)?["']?(?:\\.|\\.[\\\\/]|:\\/)["']?(?=\\s|$|;|&&|\\|\\|)`;

const RISKY = [
  { re: /\bgit\s+push\b[^\n]*(?:--force\b|--force-with-lease\b|--force-if-includes\b|\s-[a-z]*f[a-z]*\b)/i,
    why: "force push会覆盖远端历史",
    fix: "改用普通push；确需覆盖先开分支并写理由" },
  { re: /\bgit\s+push\b[^\n]*\s\+[\w./-]+/i,
    why: "push +branch 等同于强推",
    fix: "去掉+号走普通push" },
  { re: /\bgit\s+reset\b[^\n]*--hard\b/i,
    why: "reset --hard会丢未提交改动",
    fix: '已提交用"git revert"；未提交用"git stash"' },
  { re: /\bgit\s+clean\b(?![^\n]*(?:\s-[a-z]*n[a-z]*\b|\s--dry-run\b))[^\n]*(?:\s-[a-z]*f[a-z]*\b|\s--force\b)/i,
    why: "clean -f会删未跟踪文件",
    fix: '先"git clean -n"看清单再点名删' },
  { re: /\bgit\s+branch\b[^\n]*(?:(?:--delete\b|\s-[a-z]*d[a-z]*\b)[^\n]*(?:--force\b|\s-[a-z]*f[a-z]*\b)|(?:--force\b|\s-[a-z]*f[a-z]*\b)[^\n]*(?:--delete\b|\s-[a-z]*d[a-z]*\b)|\s-(?:[a-z]*f[a-z]*d[a-z]*|[a-z]*d[a-z]*f[a-z]*)\b)/i,
    why: "branch 强删可能丢未合并提交",
    fix: '先"git branch --merged"确认，或用"-d"' },
  // 保持 -D 大小写敏感，同时 git 与 branch 子命令名忽略大小写
  { re: /\b[gG][iI][tT]\s+[bB][rR][aA][nN][cC][hH]\b[^\n]*\s-[a-zA-Z]*D\b/,
    why: "branch -D强删可能丢未合并提交",
    fix: '先"git branch --merged"确认，或用"-d"' },
  { re: new RegExp(`\\bgit\\s+checkout\\b[^\\n;&|]*\\s+${WHOLE_TREE_TARGET}`, 'i'),
    why: "整目录回退会丢失同仓的他人改动",
    fix: "例：git restore <file>" },
  // 保持 -S/-W 大小写敏感，同时 git/restore/--staged/--worktree 忽略大小写，并补 ./ 与 :/
  { re: new RegExp(`\\b[gG][iI][tT]\\s+[rR][eE][sS][tT][oO][rR][eE]\\b(?!(?:[^\\n;&|]*(?:\\s--[sS][tT][aA][gG][eE][dD]\\b|\\s-S\\b))(?!.*\\s(?:--[wW][oO][rR][kK][tT][rR][eE][eE]\\b|-W\\b)))[^\\n;&|]*\\s+${WHOLE_TREE_TARGET}`),
    why: "整目录回退会丢失同仓的他人改动",
    fix: "例：git restore <file>" },
  { re: /(?:^|[\s;&|(])(?:[^\s;&|("']*[\\/])?(?:rm|rmdir|rd|del|erase|ri|Remove-Item)(?:\.exe)?\s+(?:[^\n;&|]*[\s"'\\/])?["']?\.git(?=[\\/\s"';&|]|$)/i,
    why: "删.git等于丢掉全部历史",
    fix: "弃仓就整体移动目录并留记录" },
];

const GIT_GLOBAL_OPT_RE = /\bgit\s+(?:(?:-C|-c|--git-dir|--work-tree|--namespace|--super-prefix|--config-env|--exec-path|--list-cmds)(?:=|\s+)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s]+)|--[a-zA-Z0-9-]+(?:=(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s]+))?|-[a-zA-Z])\s+/gi;

/** 归一 git 路径/扩展名并循环剥离任意前置全局开关 */
function normalizeGit(s) {
  let out = String(s || '').replace(
    /(^|[\s;&|(])(?:"(?:[^"\n]*[\\/])?git(?:\.exe)?"|'(?:[^'\n]*[\\/])?git(?:\.exe)?'|(?:[^\s;&|("']*[\\/])?git(?:\.exe)?)(?=\s)/gi,
    '$1git',
  );
  for (let i = 0; i < 32; i += 1) {
    const next = out.replace(GIT_GLOBAL_OPT_RE, 'git ');
    if (next === out) break;
    out = next;
  }
  return out;
}

export function classifyShell(cmd) {
  const stripped = stripSafeQuoted(stripComments(cmd));
  if (!stripped) return null;
  for (const rawSeg of commandSegments(stripped)) {
    const seg = normalizeGit(rawSeg);
    for (const r of RISKY) if (r.re.test(seg)) return { why: r.why, fix: r.fix };
  }
  return null;
}

function readScriptFile(sp, args) {
  const baseDir = String(args.cwd ?? args.workdir ?? '').trim();
  const resolved = isAbsolute(sp) ? sp : (baseDir ? resolve(baseDir, sp) : resolve(sp));
  let fd = null;
  try {
    fd = openSync(resolved, 'r');
    const buf = Buffer.allocUnsafe(262144);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return { ok: true, content: buf.subarray(0, n).toString('utf8') };
  } catch {
    return { ok: false, resolved };
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* 可吞:关句柄失败无补救 */ } }
  }
}

/** 纯判定:返回null或 { source, detail, message } */
export function check(exec) {
  const tn = exec.name ?? exec.tool?.name ?? exec._tool;
  const args = exec.arguments;
  const key = exec._tool;

  if (REMOVE_TOOLS.has(key)) {
    const baseDir = String(args.cwd ?? args.workdir ?? exec.cwd ?? "").trim();
    const list = Array.isArray(args.paths) ? args.paths : [args.path ?? args.file_path ?? ""];
    for (const raw of list) {
      const p = String(raw ?? "").trim();
      if (!p) continue;
      const resolved = resolveAnyPath(p, baseDir);
      if (/(^|[\\/])\.git([\\/]|$)/i.test(p) || /(^|[\\/])\.git([\\/]|$)/i.test(resolved)) {
        return { source: "repo-guard", detail: "BLOCK remove-git " + tn + " " + p,
          message: "[repo-guard]危险操作:禁删.git目录,弃仓请整体移动并留记录" };
      }
    }
    return null;
  }

  if (!SHELL_TOOLS.has(key)) return null;
  let body = exec._cmd || "";
  const sp = String(args.script_path ?? "").trim();
  if (sp) {
    const res = readScriptFile(sp, args);
    if (!res.ok) {
      return { source: "repo-guard", detail: "BLOCK unreadable script_path " + res.resolved,
        message: "[repo-guard]给了script_path却读不出脚本内容,按不安全处理" };
    }
    body = body ? (body + "\n" + res.content) : res.content;
  }
  if (!body) return null;
  const scanBody = (key === 'run_code' || key === 'code')
    ? [stripCodeLiterals(stripComments(body)), ...extractRunCodeShellPayloads(body)].filter(Boolean).join('\n')
    : body;
  const risky = classifyShell(scanBody);
  if (risky) {
    return { source: "repo-guard", detail: "BLOCK risky " + tn + " :: " + String(body).slice(0, 200),
      message: "[repo-guard]危险git：" + risky.why + "，" + risky.fix };
  }
  // 2026-12-20: gemini7 禁重克隆闸
  const CLONE_RE = /\b(?:git(?:\s+-\S+(?:\s+\S+)?)*\s+clone|gh(?:\s+repo)?\s+clone)\b/i;
  if (CLONE_RE.test(scanBody)) {
    const hasDepth1 = /\b--depth\s+1\b/.test(scanBody);
    const inScratch = /dsh-scratch|%TEMP%|%temp%|AppData\\Local\\Temp|\/tmp\b/i.test(scanBody);
    if (inScratch) {
      return { source: "repo-guard", detail: "BLOCK clone-scratch " + String(scanBody).slice(0, 150), message: "[禁重克隆闸] 禁止往 dsh-scratch/%TEMP%/tmp 克隆, 云端改 1-3 个文件请走 gh api repos/<owner>/<repo>/contents/<path> -X PUT" };
    }
    if (!hasDepth1) {
      return { source: "repo-guard", detail: "BLOCK clone-full " + String(scanBody).slice(0, 150), message: "[禁重克隆闸] 全量克隆不允许: 请加 --depth 1, 或改走 gh api repos/<owner>/<repo>/contents/<path> -X PUT 单文件改" };
    }
    // 2026-12-20: gemini8 本地已有同名 .git 仓扫描
    const urlMatch = scanBody.match(/(?:https?:\/\/|git@[^:]+:)[^\s'"&|]*\/([\w.-]+?)(?:\.git)?(?=[\s'"&|]|$)/i);
    const repoName = urlMatch ? urlMatch[1].replace(/\.git$/i, '') : '';
    if (repoName) {
      const roots = new Set();
      const baseDir = exec && exec.arguments ? String(exec.arguments.cwd || exec.arguments.workdir || '') : '';
      if (baseDir) roots.add(baseDir);
      roots.add(process.cwd());
      let cur = roots.has('') ? process.cwd() : baseDir || process.cwd();
      for (let i = 0; i < 3; i += 1) { cur = isAbsolute(cur) ? resolve(cur, '..') : cur; roots.add(cur); }
      for (const r of [...roots]) roots.add(resolve(r, '..'));
      for (const r of roots) {
        try {
          if (existsSync(join(r, repoName, '.git'))) {
            return { source: "repo-guard", detail: "BLOCK clone-existing " + repoName + " in " + r + " :: " + String(scanBody).slice(0, 100), message: "[禁重克隆闸] 本地已存在同名仓库 " + repoName + "(" + join(r, repoName) + "), 请就地 git fetch/pull 后修改推送, 隔离分支用 git worktree add, 禁止重克" };
          }
        } catch { /* 可吞: 探测失败继续扫描 */ }
      }
    }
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
