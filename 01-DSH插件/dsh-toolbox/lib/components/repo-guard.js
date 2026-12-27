/**
 * 做什么:components/repo-guard.js —— 仓库守卫(原repo-guard-dsh,2026-10-27 并入dsh-guards)
 * 入口:NAME、classifyShell、check、mount
 * 规则:
 * ① REMOVE_TOOLS 删 .git 目录(经 resolveAnyPath 消解后判定) ⇒ 硬拦
 * ② shell/run_code/script_path 命中危险 git 操作(push -f/+branch/--delete/:ref、reset --hard、clean -f、branch -D/--delete --force、checkout|restore .|./|:/、删 .git、diff --output= 非补丁文件、-c core.sshCommand/core.hooksPath/alias.*) ⇒ 硬拦
 * ③ [禁私仓闸] 严禁擅自创建私有仓库或将公开仓库改为私有(无独立逃生口);[禁重克隆闸] 禁往 dsh-scratch/TEMP/tmp 克隆、禁全量克隆、禁本地同名仓重克
 * 逃生口:env REPO_GUARD_OFF=1(关闭危险git/删.git/禁重克隆检查;禁私仓闸无任何逃生口,不受 REPO_GUARD_OFF 影响)
 * 判据:node --check;node test/guards.cases.mjs全PASS;红=危险git/私仓/重克隆漏拦或正常提交误拦
 * 变更:2026-12-12(Gemini 4 Neon): normalizeGit循环剥离通用git全局开关;纳run_code与script_path文件内容检测;子命令忽略大小写并补./与:/;ops_remove经resolveAnyPath解析后再判.git
 * 2026-12-14(Gemini 4 Neon): 删.git判定改用REMOVE_TOOLS,补拦宿主remove/delete_file/ops_delete_file
 * 2026-12-17(Gemini 4 Neon): v10 P0-4——run_code/code 接入 extractRunCodeShellPayloads 与 stripCodeLiterals,防写文档/纯数据字面量误拦
 * 2026-12-20(Gemini 4 Neon): 补拦 push --delete/:ref、git diff --output=、git -c 敏感配置;新增[禁私仓闸](仅判真实命令动词为 gh/curl/irm/iwr)与[禁重克隆闸](含 gh repo clone 与 --depth 1 边界修正)
 * ⚠ 踩过:git -c 须在 normalizeGit 剥离全局开关前检查;禁私仓闸须限定命令动词防 git commit -m 文案误伤
 */

import { closeSync, existsSync, openSync, readSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { SHELL_TOOLS, REMOVE_TOOLS, commandSegments, extractRunCodeShellPayloads, resolveAnyPath, stripCodeLiterals, stripComments, stripSafeQuoted } from './shared.js';

// === 常量与规则表 ===
export const NAME = 'repo-guard';
const WHOLE_TREE_TARGET = `(?:--\\s+)?["']?(?:\\.|\\.[\\\\/]|:\\/)["']?(?=\\s|$|;|&&|\\|\\|)`;

const RISKY = [
  { re: /\bgit\s+push\b[^\n]*(?:--force\b|--force-with-lease\b|--force-if-includes\b|\s-[a-z]*f[a-z]*\b)/i,
    why: "force push会覆盖远端历史",
    fix: "改用普通push；确需覆盖先开分支并写理由" },
  { re: /\bgit\s+push\b[^\n]*\s\+[\w./-]+/i,
    why: "push +branch 等同于强推",
    fix: "去掉+号走普通push" },
  // 拦删除远端分支/标签(git push origin :main / --delete)
  { re: /\bgit\s+push\b[^\n;&|]*(?:\s--delete\b|\s-d\b|\s:[\w./-]+)/i,
    why: "push --delete 或 :branch 会删除远端分支/标签",
    fix: "删远端分支须人工确认；普通推送不要带 --delete 或 :ref" },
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
  // 拦 git diff --output= 覆写非补丁文件
  { re: /\bgit\s+diff\b[^\n;&|]*\s--output(?:=|\s+)(?!\S*\.(?:patch|diff|txt)(?:["'\s]|$))\S+/i,
    why: "git diff --output 会覆写任意代码/配置文件",
    fix: "去掉 --output 直接查看 diff,或仅输出到 .patch/.diff/.txt" },
];

const GIT_LEAD_RE = /(^|[\s;&|(])(?:"(?:[^"\n]*[\\/])?git(?:\.exe)?"|'(?:[^'\n]*[\\/])?git(?:\.exe)?'|(?:[^\s;&|("']*[\\/])?git(?:\.exe)?)(?=\s)/gi;
const GIT_DANGEROUS_CFG_RE = /\s-c(?:\s+|=)["']?(core\.(?:sshCommand|hooksPath)|alias\.[\w-]+)["']?\s*=/i;
const GIT_GLOBAL_OPT_RE = /\bgit\s+(?:(?:-C|-c|--git-dir|--work-tree|--namespace|--super-prefix|--config-env|--exec-path|--list-cmds)(?:=|\s+)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s]+)|--[a-zA-Z0-9-]+(?:=(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s]+))?|-[a-zA-Z])\s+/gi;

const GH_FLAGS_PART = '(?:\\s+(?:(?:-R|--repo|--hostname)(?:=(?:"[^"]*"|\'[^\']*\'|\\S+)|\\s+(?:"[^"]*"|\'[^\']*\'|[^\\s;&|]+))|-[a-zA-Z]+|--[a-zA-Z0-9-]+(?:=(?:"[^"]*"|\'[^\']*\'|\\S+))?))*';
const GH_REPO_PRIV_RE = new RegExp('(?:^|[\\s;&|(])(?:[^\\s;&|("\']*[\\\\/])?gh(?:\\.exe)?' + GH_FLAGS_PART + '\\s+repo\\s+(?:create|edit)\\b[^\\n;&|]*(?:--private\\b|--visibility(?:=|\\s+)["\']?private["\']?)', 'i');
const GH_API_CMD_RE = new RegExp('(?:^|[\\s;&|(])(?:[^\\s;&|("\']*[\\\\/])?gh(?:\\.exe)?' + GH_FLAGS_PART + '\\s+api\\b\\s*(?:-[A-Za-z]+\\s+(?:[A-Z]+|\\S+)\\s+|--[a-z-]+(?:=\\S+|\\s+\\S+)\\s+)*["\']?\\/?((?:user\\/repos|orgs\\/[^/\\s"\'?]+\\/repos|repos\\/[^/\\s"\'?]+\\/[^/\\s"\'?]+)(?:\\/[^\\s"\'?]*)?)', 'i');
const NON_REPO_SUBRES_RE = /^repos\/[^/]+\/[^/]+\/(?:issues|pulls|comments|discussions|labels|milestones|contents|releases|actions|workflows|commits|branches|tags|git|hooks|pages|collaborators|teams|topics|stargazers|subscribers|forks|events|notifications)\b/i;
const PRIV_PAYLOAD_RE = /(?:\bprivate\s*=\s*["']?(?:\$?true|1)["']?(?=\s|$|[;&|},])|\bvisibility\s*=\s*["']?private["']?|["']private["']\s*:\s*["']?(?:\$?true|1)["']?(?=\s|$|[;&|},])|["']visibility["']\s*:\s*["']private["']|@\{[^}]*\bprivate\s*=\s*["']?(?:\$?true|1)["']?)/i;
const PRIV_VERB_LEAD_RE = /^\s*(?:(?:[A-Za-z_]\w*=\S*\s+)*(?:sudo|env|command|nohup|&)\s+)*(?:["']?(?:[A-Za-z]:)?[^\s;&|("']*[\\/])?(?:gh|curl|Invoke-RestMethod|irm|Invoke-WebRequest|iwr)(?:\.exe)?(?=["'\s]|$)/i;
const HTTP_REPO_API_RE = /(?:^|[\s;&|(])(?:[^\s;&|("']*[\\/])?(?:curl|Invoke-RestMethod|irm|Invoke-WebRequest|iwr)(?:\.exe)?\b[^\n;&|]*api\.github\.com\/(?:user\/repos|orgs\/[^/\s"'?]+\/repos|repos\/[^/\s"'?]+\/[^/\s"'?]+)(?!\/(?:issues|pulls|comments|contents|releases|actions|workflows|commits|branches|tags|git)\b)/i;
const CLONE_RE = /(?:^|[\s;&|(])(?:[^\s;&|("']*[\\/])?(?:git(?:\.exe)?(?:\s+-\S+(?:\s+[^\s;&|-][^\s;&|]*)?)*\s+clone|gh(?:\.exe)?\s+repo\s+clone)\b/i;

function stripGhTextFlags(seg) {
  return String(seg || '')
    .replace(/(?:^|\s)(?:--description|-d|--body|-b|--title|-t|--homepage)\s+(?:"(?:[^"\\]|\\.)*"|'[^']*')/gi, ' ')
    .replace(/(?:^|\s)(?:--description|-d|--body|-b|--title|-t|--homepage)=(?:"(?:[^"\\]|\\.)*"|'[^']*')/gi, ' ')
    .replace(/(?:^|\s)(?:-f|-F|--field|--raw-field)\s+(?:body|title|description)=(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s;&|]+)/gi, ' ');
}

// === 命令归一与判定 ===
/** 归一 git 路径/扩展名并循环剥离任意前置全局开关 */
function normalizeGit(s) {
  let out = String(s || '').replace(GIT_LEAD_RE, '$1git');
  for (let i = 0; i < 32; i += 1) {
    const next = out.replace(GIT_GLOBAL_OPT_RE, 'git ');
    if (next === out) break;
    out = next;
  }
  return out;
}

export function classifyShell(cmd) {
  const uncommented = stripComments(cmd);
  if (!uncommented) return null;
  // 在 normalizeGit 剥离 -c 之前先拦截 core.sshCommand / core.hooksPath / alias.*
  for (const rawSeg of commandSegments(uncommented)) {
    const rawLead = rawSeg.replace(GIT_LEAD_RE, '$1git').trim();
    if (/^git\s+/i.test(rawLead)) {
      const m = GIT_DANGEROUS_CFG_RE.exec(rawLead);
      if (m) {
        return {
          why: `git -c 覆盖敏感配置(${m[1]})可能绕过仓库守卫`,
          fix: "不要通过 -c 注入 core.sshCommand/core.hooksPath/alias.*",
        };
      }
    }
  }
  const stripped = stripSafeQuoted(uncommented);
  if (!stripped) return null;
  for (const rawSeg of commandSegments(stripped)) {
    const seg = normalizeGit(rawSeg);
    for (const r of RISKY) if (r.re.test(seg)) return { why: r.why, fix: r.fix };
  }
  return null;
}

function readScriptFile(sp, args) {
  const baseDir = String(args.cwd ?? args.workdir ?? '').trim();
  const resolved = resolveAnyPath(sp, baseDir);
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

// === 对外检查与挂载 ===
/** 纯判定:返回null或 { source, detail, message } */
export function check(exec) {
  if (!exec || typeof exec !== 'object') return null;
  const tn = exec.name ?? exec.tool?.name ?? exec._tool;
  const args = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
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
  // [禁私仓闸] 仅对真实命令动词为 gh/curl/irm/iwr 的段判定,防 git commit -m 文案误伤
  const privHit = checkPrivateRepoFromScanBody(scanBody);
  if (privHit) return privHit;
  // [禁重克隆闸] 经 stripSafeQuoted 去噪后检查临时目录、--depth 1 与本地同名仓库
  const strippedBody = stripSafeQuoted(stripComments(scanBody));
  if (CLONE_RE.test(strippedBody)) {
    const hasDepth1 = /(?:^|[\s'"])--depth(?:=|\s+)1(?=\s|$|['"&|])/i.test(strippedBody);
    const inScratch = /dsh-scratch|%TEMP%|%temp%|\$env:TEMP\b|\$env:TMP\b|\$env:LOCALAPPDATA[\\/]Temp\b|AppData[\\/]Local[\\/]Temp|(?:^|[\s'"])(?:\/var)?\/tmp(?:\/|$|[\s'"])/i.test(strippedBody);
    if (inScratch) {
      return { source: "repo-guard", detail: "BLOCK clone-scratch " + String(scanBody).slice(0, 150), message: "[禁重克隆闸] 禁止往 dsh-scratch/%TEMP%/tmp 克隆, 云端改 1-3 个文件请走 gh api repos/<owner>/<repo>/contents/<path> -X PUT" };
    }
    if (!hasDepth1) {
      return { source: "repo-guard", detail: "BLOCK clone-full " + String(scanBody).slice(0, 150), message: "[禁重克隆闸] 全量克隆不允许: 请加 --depth 1, 或改走 gh api repos/<owner>/<repo>/contents/<path> -X PUT 单文件改" };
    }
    const urlMatch = strippedBody.match(/(?:https?:\/\/|git@[^:]+:)[^\s'"&|]*\/([\w.-]+?)(?:\.git)?(?=[\s'"&|]|$)/i)
      || strippedBody.match(/\bgh(?:\.exe)?\s+repo\s+clone\s+[\w.-]+\/([\w.-]+)(?=[\s'"&|]|$)/i);
    const repoName = urlMatch ? urlMatch[1].replace(/\.git$/i, '') : '';
    if (repoName) {
      const roots = new Set();
      const baseDir = exec && exec.arguments ? String(exec.arguments.cwd || exec.arguments.workdir || '') : '';
      if (baseDir) roots.add(baseDir);
      roots.add(process.cwd());
      if (process.platform === 'win32') roots.add('E:\\Dev');
      let cur = baseDir || process.cwd();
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

function checkPrivateRepoFromScanBody(scanBody) {
  const uncommentedBody = stripComments(scanBody);
  for (const rawSeg of commandSegments(uncommentedBody)) {
    if (!PRIV_VERB_LEAD_RE.test(rawSeg)) continue;
    const cleanSeg = stripGhTextFlags(rawSeg);
    const isGhPriv = GH_REPO_PRIV_RE.test(cleanSeg);
    let isApiPriv = false;
    const gm = GH_API_CMD_RE.exec(cleanSeg);
    if (gm) {
      const endpoint = gm[1].replace(/^\/+/, '');
      if (!NON_REPO_SUBRES_RE.test(endpoint) && PRIV_PAYLOAD_RE.test(cleanSeg)) {
        isApiPriv = true;
      }
    } else if (HTTP_REPO_API_RE.test(cleanSeg) && PRIV_PAYLOAD_RE.test(cleanSeg)) {
      isApiPriv = true;
    }
    if (isGhPriv || isApiPriv) {
      return {
        source: "repo-guard",
        detail: "BLOCK private-repo " + rawSeg.replace(/\s+/g, ' ').slice(0, 150),
        message: "[禁私仓闸] 严禁擅自创建私有仓库或将公开仓库改为私有(无任何逃生口),所有仓库默认保持公开,确需私有须由大人亲自操作",
      };
    }
  }
  return null;
}

function checkPrivateRepo(exec) {
  if (!exec || typeof exec !== 'object') return null;
  const key = exec._tool;
  if (!SHELL_TOOLS.has(key)) return null;
  const args = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
  let body = exec._cmd || "";
  const sp = String(args.script_path ?? "").trim();
  if (sp) {
    const res = readScriptFile(sp, args);
    if (res.ok) body = body ? (body + "\n" + res.content) : res.content;
  }
  if (!body) return null;
  const scanBody = (key === 'run_code' || key === 'code')
    ? [stripCodeLiterals(stripComments(body)), ...extractRunCodeShellPayloads(body)].filter(Boolean).join('\n')
    : body;
  return checkPrivateRepoFromScanBody(scanBody);
}

export function mount(chain, config = {}) {
  chain.push({
    name: "repo-guard",
    enabled: config.enabled !== false,
    check(exec) {
      // 禁私仓闸无任何逃生口:即便设置 REPO_GUARD_OFF=1 仍强制执行
      if (process.env.REPO_GUARD_OFF === "1") return checkPrivateRepo(exec);
      return check(exec);
    },
  });
  return chain;
}
