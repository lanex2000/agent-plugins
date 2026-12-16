/**
 * 做什么:反重力侧硬红线物理闸(PreToolUse)——只拦绝对无争议的高危命令与禁碰路径,未命中一律allow,异常fail-open
 * 入口:node safety-guard.mjs(stdin PreToolUse JSON: {toolCall:{name,args},...})
 * 判据:node --check hooks/safety-guard.mjs;强制push/reset --hard/clean -f/branch -D/删.git与红线路径deny;普通push ask;引号/注释内假阳性allow
 * 契约:stdout严格JSON,仅{decision:'allow'|'ask'|'deny', reason?};不对正常干活加限制
 * 变更:2026-12-14架构升级新建;2026-12-14复审补刀:引号感知分词保留参数值+纯打印命令跳过+嵌套shell拆壳递归复查(深度上限8)
 */
import { posix } from "node:path";
import { readStdinJson } from "./lib.mjs";

function out(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

const MAX_SHELL_DEPTH = 8;
const BACKTICK = String.fromCharCode(96);
const LEAD_PUNCT = "$" + BACKTICK + "{(";
const PRINT_COMMANDS = new Set([
  "echo", "echo.", "printf", "print", "write", "write-output", "write-host",
  "write-verbose", "write-debug", "write-information",
]);

/** 只剥注释(引号内#与<#不误当注释),引号与参数值原样保留给引号感知分词 */
function stripShellComments(src) {
  const s = String(src || "");
  let out = "";
  let i = 0;
  let q = "";
  while (i < s.length) {
    const ch = s[i];
    if (q) {
      out += ch;
      if (q !== "'" && ch === "\\" && i + 1 < s.length) { out += s[i + 1]; i += 2; continue; }
      if (q !== "'" && ch === BACKTICK && i + 1 < s.length) { out += s[i + 1]; i += 2; continue; }
      if (ch === q) q = "";
      i += 1;
      continue;
    }
    if (ch === BACKTICK) { if (i + 1 < s.length) { out += s[i + 1]; i += 2; } else { i += 1; } continue; }
    if (ch === '"' || ch === "'") { q = ch; out += ch; i += 1; continue; }
    if (ch === "<" && s[i + 1] === "#") {
      const end = s.indexOf("#>", i + 2);
      i = end >= 0 ? end + 2 : s.length;
      out += " ";
      continue;
    }
    if (ch === "#" && (i === 0 || /[\s;&|(]/.test(s[i - 1]))) {
      while (i < s.length && s[i] !== "\n") i += 1;
      out += "\n";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 引号感知分词:按未加引号的 && || ; | & 换行 切段;剥token外层成对引号但保留参数值 */
function lexShellSegments(src) {
  const s = String(src || "");
  const segments = [];
  let tokens = [];
  let cur = "";
  let inToken = false;
  let q = "";
  const endToken = () => { if (inToken) { if (cur !== "") tokens.push(cur); cur = ""; inToken = false; } };
  const endSegment = () => { endToken(); if (tokens.length) segments.push(tokens); tokens = []; };
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (q) {
      if (ch === q) { q = ""; i += 1; continue; }
      if (q !== "'" && ch === "\\" && i + 1 < s.length && s[i + 1] === q) { cur += q; i += 2; continue; }
      if (q !== "'" && ch === BACKTICK && i + 1 < s.length) { cur += s[i + 1]; i += 2; continue; }
      cur += ch;
      i += 1;
      continue;
    }
    if (ch === BACKTICK) { if (i + 1 < s.length) { cur += s[i + 1]; inToken = true; i += 2; } else { i += 1; } continue; }
    if (ch === '"' || ch === "'") { q = ch; inToken = true; i += 1; continue; }
    if (ch === " " || ch === "\t") { endToken(); i += 1; continue; }
    if (ch === "\n" || ch === "\r" || ch === ";" || ch === "|" || ch === "&") {
      endSegment();
      if ((ch === "|" || ch === "&") && s[i + 1] === ch) i += 2; else i += 1;
      continue;
    }
    cur += ch;
    inToken = true;
    i += 1;
  }
  endSegment();
  return segments;
}

/** 读取一个 $() 命令替换的配对内容(支持嵌套与引号);返回 null 表示未闭合 */
function readCommandSubstitution(s, start) {
  let i = start + 2;
  let depth = 1;
  let q = "";
  while (i < s.length && depth > 0) {
    const ch = s[i];
    if (q) {
      if (q === '"' && ch === BACKTICK && i + 1 < s.length) { i += 2; continue; }
      if (ch === q) q = "";
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; i += 1; continue; }
    if (ch === BACKTICK) { i += i + 1 < s.length ? 2 : 1; continue; }
    if (ch === "$" && s[i + 1] === "(") { depth += 1; i += 2; continue; }
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    i += 1;
  }
  if (depth !== 0) return null;
  return { inner: s.slice(start + 2, i - 1), end: i };
}

/** 提取命令串内(含双引号内)所有 $(...) 子命令,交由 checkCommand 递归复查 */
function extractCommandSubstitutions(src) {
  const s = String(src || "");
  const out = [];
  let i = 0;
  let q = "";
  while (i < s.length) {
    const ch = s[i];
    if (q) {
      if (q === '"' && ch === BACKTICK && i + 1 < s.length) { i += 2; continue; }
      if (q === '"' && ch === "$" && s[i + 1] === "(") {
        const sub = readCommandSubstitution(s, i);
        if (sub) { out.push(sub.inner); i = sub.end; continue; }
      }
      if (ch === q) q = "";
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; i += 1; continue; }
    if (ch === BACKTICK) { i += i + 1 < s.length ? 2 : 1; continue; }
    if (ch === "$" && s[i + 1] === "(") {
      const sub = readCommandSubstitution(s, i);
      if (sub) { out.push(sub.inner); i = sub.end; continue; }
    }
    i += 1;
  }
  return out;
}

/** 省去sudo/env/变量赋值等前缀,让真正的可执行文件回到tokens[0] */
function normalizeSegmentTokens(rawTokens) {
  const tokens = rawTokens.map((t) => String(t).replace(/[)}]+$/, "")).filter((t) => t !== "");
  while (tokens.length) {
    const first = String(tokens[0]);
    let stripped = 0;
    while (stripped < first.length && LEAD_PUNCT.includes(first[stripped])) stripped += 1;
    if (stripped) {
      const rest = first.slice(stripped);
      if (!rest) { tokens.shift(); continue; }
      tokens[0] = rest;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) { tokens.shift(); continue; }
    if (/^(?:sudo|doas|env|command|no[h]up|time)$/i.test(basenameToken(tokens[0]))) {
      tokens.shift();
      while (tokens.length && /^-\S+$/.test(tokens[0])) tokens.shift();
      continue;
    }
    break;
  }
  return tokens;
}

/** 剥一层壳返回内嵌命令串;带-File/-EncodedCommand等不拆,深度封顶防无限递归 */
function unwrapShellCommand(bare, tokens) {
  if (bare === "pwsh" || bare === "powershell") {
    for (let i = 1; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (/^-(?:command|cmd|c)$/i.test(t)) return tokens.slice(i + 1).join(" ").trim() || null;
      if (/^-(?:file|encodedcommand|e|enc|ec)$/i.test(t)) return null;
    }
    return null;
  }
  if (bare === "bash" || bare === "sh") {
    for (let i = 1; i < tokens.length; i += 1) {
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(tokens[i])) return String(tokens[i + 1] || "").trim() || null;
    }
    return null;
  }
  if (bare === "cmd") {
    for (let i = 1; i < tokens.length; i += 1) {
      if (/^\/[ck]$/i.test(tokens[i])) return tokens.slice(i + 1).join(" ").trim() || null;
    }
  }
  return null;
}

function basenameToken(tok) {
  const parts = String(tok || "").split(/[\\/]/);
  return (parts[parts.length - 1] || "").toLowerCase();
}

function isShortFlagWith(tok, letter, caseSensitive) {
  if (!/^-[A-Za-z]+$/.test(tok)) return false;
  const body = tok.slice(1);
  return caseSensitive ? body.includes(letter) : body.toLowerCase().includes(letter.toLowerCase());
}

/** 返回 {action:'deny'|'ask', reason} 或 null */
function checkCommand(rawCmd, depth) {
  const cleaned = stripShellComments(rawCmd);
  const segments = lexShellSegments(cleaned);
  let sawAsk = null;
  for (const inner of extractCommandSubstitutions(cleaned)) {
    if (depth >= MAX_SHELL_DEPTH) return { action: "ask", reason: "[Safety Guard] 嵌套 shell 超过深度上限（8 层），需大人确认后放行" };
    const sub = checkCommand(inner, depth + 1);
    if (sub?.action === "deny") return sub;
    if (sub?.action === "ask" && !sawAsk) sawAsk = sub;
  }
  for (const rawTokens of segments) {
    const tokens = normalizeSegmentTokens(rawTokens);
    if (!tokens.length) continue;
    const exe = basenameToken(tokens[0]);
    const bare = exe.replace(/\.exe$/, "");
    if (PRINT_COMMANDS.has(bare)) continue;
    const nested = unwrapShellCommand(bare, tokens);
    if (nested) {
      // 壳内命令递归复查;深度封顶防恶意嵌套拖爆栈,超过上限不静默放行而转ask
      if (depth >= MAX_SHELL_DEPTH) return { action: "ask", reason: "[Safety Guard] 嵌套 shell 超过深度上限（8 层），需大人确认后放行" };
      const inner = checkCommand(nested, depth + 1);
      if (inner?.action === "deny") return inner;
      if (inner?.action === "ask" && !sawAsk) sawAsk = inner;
      continue;
    }
    if (bare === "git") {
      let i = 1;
      while (i < tokens.length) {
        const t = tokens[i];
        if (!t.startsWith("-")) break;
        if (/^(?:-C|-c|--git-dir|--work-tree|--namespace|--super-prefix|--config-env|--exec-path)$/i.test(t)) i += 2;
        else i += 1;
      }
      const sub = String(tokens[i] || "").toLowerCase();
      const args = tokens.slice(i + 1);
      if (sub === "push") {
        const force = args.some((a) => a === "--force" || a.startsWith("--force-with-lease") || isShortFlagWith(a, "f", false) || (a.startsWith("+") && a.length > 1));
        if (force) return { action: "deny", reason: "[Safety Guard] 检测到强制 git push（--force/-f/+ref），禁止覆盖远端历史" };
        sawAsk = { action: "ask", reason: "[Safety Guard] 检测到git push，按红线须由大人确认后放行" };
      } else if (sub === "reset" && args.some((a) => a === "--hard")) {
        return { action: "deny", reason: "[Safety Guard] 检测到git reset --hard，会丢弃未提交改动" };
      } else if (sub === "clean") {
        const dry = args.some((a) => a === "--dry-run" || a === "-n" || isShortFlagWith(a, "n", false));
        const force = args.some((a) => a === "--force" || isShortFlagWith(a, "f", false));
        if (force && !dry) return { action: "deny", reason: "[Safety Guard] 检测到git clean -f（含 -fd/-fx），会永久删除未跟踪文件" };
      } else if (sub === "branch") {
        const forceDelete = args.some((a) => /^-[A-Za-z]*D[A-Za-z]*$/.test(a));
        const del = args.some((a) => a === "--delete" || /^-[A-Za-z]*d[A-Za-z]*$/.test(a));
        const force = args.some((a) => a === "--force" || isShortFlagWith(a, "f", false));
        if (forceDelete || (del && force)) return { action: "deny", reason: "[Safety Guard] 检测到git branch -D / --delete --force，会强制删除分支" };
      }
      continue;
    }
    if (/^(?:rm|rmdir|rd|del|erase|remove-item|ri)$/i.test(bare)) {
      const targets = tokens.slice(1).map((t) => t.replace(/^-[A-Za-z]+:/, "").replace(/["']/g, "").replace(/[\\/]+$/, ""));
      if (targets.some((t) => /(?:^|[\\/])\.git$/i.test(t))) {
        return { action: "deny", reason: "[Safety Guard] 检测到删除 .git 目录，请整体移动弃仓并留记录" };
      }
    }
  }
  return sawAsk;
}

/** 入口:顶层命令深度0;壳内命令由checkCommand递归复查 */
function checkRunCommand(rawCmd) {
  return checkCommand(rawCmd, 0);
}

function normalizeTargetPath(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  s = s.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (/^[A-Za-z]:\//.test(s)) s = s.slice(0, 2).toLowerCase() + s.slice(2);
  s = posix.normalize(s);
  return s.replace(/\/+$/, "");
}

function checkWritePath(rawPath) {
  const p = normalizeTargetPath(rawPath);
  if (!p) return null;
  if (/(?:^|\/)bmpt-preset\/cordis\.patch\.yml$/i.test(p)) {
    return { action: "deny", reason: `[Safety Guard] 命中绝对禁碰红线路径 ${p}（bmpt-preset/cordis.patch.yml 压缩参数）` };
  }
  if (/(?:^|\/)(?:[^/]*-)?dsh-ops(?:\/|$)/i.test(p)) {
    return { action: "deny", reason: `[Safety Guard] 命中绝对禁碰红线路径 ${p}（dsh-ops 上游原生件）` };
  }
  if (/(?:^|\/)docs\/归档(?:\/|$)/i.test(p)) {
    return { action: "deny", reason: `[Safety Guard] 命中绝对禁碰红线路径 ${p}（docs/归档 只读）` };
  }
  const m = /(?:^|\/)\.astrbot\/data\/(.+)$/i.exec(p);
  if (m) {
    const rest = m[1];
    const first = rest.split("/")[0] || "";
    const base = rest.split("/").pop() || "";
    const isDb = /\.(?:db|sqlite)[^/]*$/i.test(base);
    const pluginSubPath = rest.slice(first.length + 1);
    const runtimeData = /(?:^|\/)data(?:\/|$)/i.test(pluginSubPath);
    if (first.toLowerCase() !== "plugins" || isDb || runtimeData) {
      return { action: "deny", reason: `[Safety Guard] 命中绝对禁碰红线路径 ${p}（AstrBot data/运行期库只读）` };
    }
  }
  return null;
}

function main() {
  const payload = readStdinJson();
  const toolCall = payload?.toolCall || {};
  const name = String(toolCall?.name || "");
  const args = toolCall?.args || {};
  if (name === "run_command") {
    const res = checkRunCommand(args.CommandLine ?? args.command ?? "");
    if (res) return out({ decision: res.action, reason: res.reason });
    return out({ decision: "allow" });
  }
  if (name === "write_file" || name === "edit_file") {
    const rawPath = args.Path ?? args.AbsolutePath ?? args.path ?? "";
    const res = checkWritePath(rawPath);
    if (res) return out({ decision: "deny", reason: res.reason });
    return out({ decision: "allow" });
  }
  return out({ decision: "allow" });
}

try {
  main();
} catch {
  out({ decision: "allow" });
}
