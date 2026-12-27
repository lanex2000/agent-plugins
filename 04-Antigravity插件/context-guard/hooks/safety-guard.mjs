/**
 * 做什么:反重力侧硬红线物理闸(PreToolUse)——只拦绝对无争议的高危命令、三仓本地测门禁与禁碰路径,未命中一律allow,异常fail-open
 * 入口:node safety-guard.mjs(stdin PreToolUse JSON: {toolCall:{name,args},...})
 * 判据:node --check hooks/safety-guard.mjs;强制push/reset --hard/clean -f/branch -D/删.git与红线路径/三仓本地测deny;普通push与动态执行ask;引号/注释内假阳性allow
 * 契约:stdout严格JSON,仅{decision:'allow'|'ask'|'deny', reason?};不对正常干活加限制
 * 变更:2026-12-14架构升级新建(引号感知分词+纯打印跳过+嵌套shell拆壳);2026-12-17 P0-8:补齐10类绕过修复与三仓禁本地测硬拦;2026-12-17(Gemini 4 Neon):前置白名单防绕过、补齐门禁脚本清单、双引号转义与PS调用符处理、剥离.exe/.cmd/.bat与cwd兜底
 */
import { posix } from "node:path";
import { readStdinJson } from "./lib.mjs";

function out(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

// === 常量与正则规则表 ===
const MAX_SHELL_DEPTH = 8;
const BACKTICK = String.fromCharCode(96);
const LEAD_PUNCT = "$" + BACKTICK + "{(";
const PRINT_COMMANDS = new Set([
  "echo", "echo.", "printf", "print", "write", "write-output", "write-host",
  "write-verbose", "write-debug", "write-information",
]);
// 对齐 gate-guard 三仓特征与门禁脚本清单，区分三仓专属脚本与通用命名门禁脚本
const THREE_REPO_RE = /(?:^|[\\/])(?:dsh-ab-plugins|agent-plugins|DSH-Plugins|dsh-toolbox|maid-agent-team-dsh|AstrBot|\.astrbot|Antigravity|01-DSH插件|02-AB侧|04-Antigravity插件|chief-partner|context-guard|everything-search)(?:$|[\\/])/i;
const PWSH_CMD_FLAG_RE = /^-(?:c|cm|cmd|co|com|comm|comma|comman|command)$/i;
const PWSH_ENC_FLAG_RE = /^-(?:e|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand|ec)$/i;
const PWSH_VAL_FLAG_RE = /^-(?:executionpolicy|ep|inputformat|if|outputformat|of|windowstyle|w|workingdirectory|wd|configurationname|settingsfile|custompipename|version|v)$/i;
const NODE_VAL_FLAG_RE = /^(?:-r|--require|--import|--loader|--experimental-loader|-C|--conditions|--env-file|--env-file-if-exists|--title|--input-type|--test-reporter|--test-name-pattern)$/i;
const REPO_UNIQUE_GATE_SCRIPT_RE = /(?:^|[\\/])(?:verify-agy-plugins\.mjs|verify-sister-persona\.mjs|maid-check\.mjs|sync-check-dsh\.mjs|dsh-toolbox[\\/]check\.mjs|check-(?:surface|chain-pointer|section-owners|tool-hook-order)\.mjs)$/i;
const REPO_GATE_SCRIPT_RE = /^(?!.*(?:^|[\\/])dsh-toolbox[\\/]check\.mjs$).*(?:^|[\\/])(?:[^\\/]+\.cases\.mjs|[^\\/]+-selftest\.mjs|check-(?!(?:surface|chain-pointer|section-owners|tool-hook-order)\.mjs$)[^\\/]+\.mjs|check\.mjs)$/i;

/** 只剥注释(引号内#与<#不误当注释),引号与参数值原样保留给引号感知分词 */
// === Shell词法切分与剥离 ===
function stripShellComments(src) {
  const s = String(src || "");
  let out = "";
  let i = 0;
  let q = "";
  while (i < s.length) {
    const ch = s[i];
    if (q) {
      out += ch;
      if (q !== "'" && ch === "\\" && i + 1 < s.length) {
        if (q === '"' && s[i + 1] === '"' && (i + 2 >= s.length || /[\s;&|\r\n]/.test(s[i + 2]))) {
          out += '"';
          q = "";
          i += 2;
          continue;
        }
        out += s[i + 1];
        i += 2;
        continue;
      }
      if (q !== "'" && ch === BACKTICK && i + 1 < s.length) { out += s[i + 1]; i += 2; continue; }
      if (ch === q) q = "";
      i += 1;
      continue;
    }
    if (ch === BACKTICK) {
      if (i + 1 < s.length && (s[i + 1] === '"' || s[i + 1] === "'" || s[i + 1] === "#" || s[i + 1] === "<")) {
        out += ch + s[i + 1];
        i += 2;
      } else {
        out += ch;
        i += 1;
      }
      continue;
    }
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

/** 引号感知分词:外层按 ; && || & 换行 切分为独立管道,内层按单 | 切段;剥token外层成对引号但保留参数值 */
function lexShellPipelines(src) {
  const s = String(src || "");
  const pipelines = [];
  let pipe = [];
  let tokens = [];
  let cur = "";
  let inToken = false;
  let q = "";
  const endToken = () => { if (inToken) { if (cur !== "") tokens.push(cur); cur = ""; inToken = false; } };
  const endSegment = () => { endToken(); if (tokens.length) pipe.push(tokens); tokens = []; };
  const endPipeline = () => { endSegment(); if (pipe.length) pipelines.push(pipe); pipe = []; };
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (q) {
      if (ch === q) { q = ""; i += 1; continue; }
      if (q !== "'" && ch === "\\" && i + 1 < s.length && s[i + 1] === q) {
        if (q === '"' && (i + 2 >= s.length || /[\s;&|\r\n]/.test(s[i + 2]))) {
          cur += "\\";
          q = "";
          i += 2;
          continue;
        }
        cur += q;
        i += 2;
        continue;
      }
      if (q !== "'" && ch === BACKTICK && i + 1 < s.length) { cur += s[i + 1]; i += 2; continue; }
      cur += ch;
      i += 1;
      continue;
    }
    if (ch === BACKTICK) { if (i + 1 < s.length) { cur += s[i + 1]; inToken = true; i += 2; } else { i += 1; } continue; }
    if (ch === '"' || ch === "'") { q = ch; inToken = true; i += 1; continue; }
    if (ch === " " || ch === "\t") { endToken(); i += 1; continue; }
    if (ch === "|" && s[i + 1] !== "|") {
      endSegment();
      i += 1;
      continue;
    }
    // 2>&1 / >&2 等重定向里的 & 不是管道/后台分隔符
    if (ch === "&" && i > 0 && s[i - 1] === ">" && s[i + 1] !== "&") {
      cur += ch;
      inToken = true;
      i += 1;
      continue;
    }
    if (ch === "\n" || ch === "\r" || ch === ";" || ch === "|" || ch === "&") {
      endPipeline();
      if ((ch === "|" || ch === "&") && s[i + 1] === ch) i += 2; else i += 1;
      continue;
    }
    cur += ch;
    inToken = true;
    i += 1;
  }
  endPipeline();
  return pipelines;
}

/** 读取一个 $() 命令替换的配对内容(支持嵌套与引号);返回 null 表示未闭合 */
// === 命令替换与反引号提取 ===
function readCommandSubstitution(s, start) {
  let i = start + 2;
  let depth = 1;
  let q = "";
  while (i < s.length && depth > 0) {
    const ch = s[i];
    if (q) {
      // 双引号内识别反斜杠与反引号转义，防 \" 误闭合引号漏掉 $(...)
      if (q === '"' && (ch === "\\" || ch === BACKTICK) && i + 1 < s.length) { i += 2; continue; }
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
      // 双引号内识别 \" 等反斜杠转义，避免 echo "a\" '$(...)'" 错位进入单引号漏检
      if (q === '"' && (ch === "\\" || ch === BACKTICK) && i + 1 < s.length) { i += 2; continue; }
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

/** 读取从 start 开始的成对反引号替换;未闭合返回 null */
function readBacktickSubstitution(s, start) {
  let j = start + 1;
  let inner = "";
  while (j < s.length) {
    if (s[j] === "\\" && j + 1 < s.length && (s[j + 1] === BACKTICK || s[j + 1] === "\\" || s[j + 1] === "$")) {
      inner += s[j + 1];
      j += 2;
      continue;
    }
    if (s[j] === BACKTICK) return { inner, end: j + 1 };
    inner += s[j];
    j += 1;
  }
  return null;
}

/** 提取 POSIX 反引号 `...` 命令替换(跳过单引号与注释;仅收集成对闭合反引号,不影响PowerShell单反引号转义) */
function extractBacktickSubstitutions(src) {
  const s = String(src || "");
  const out = [];
  let i = 0;
  let q = "";
  while (i < s.length) {
    const ch = s[i];
    if (q === "'") {
      if (ch === "'") q = "";
      i += 1;
      continue;
    }
    if (q === '"') {
      if (ch === "\\" && i + 1 < s.length) {
        if (s[i + 1] === '"' && (i + 2 >= s.length || /[\s;&|\r\n]/.test(s[i + 2]))) { q = ""; i += 2; continue; }
        i += 2;
        continue;
      }
      if (ch === '"') { q = ""; i += 1; continue; }
      if (ch === BACKTICK) {
        const sub = readBacktickSubstitution(s, i);
        if (sub) {
          if (sub.inner.trim()) out.push(sub.inner);
          i = sub.end;
          continue;
        }
      }
      i += 1;
      continue;
    }
    if (ch === "<" && s[i + 1] === "#") {
      const end = s.indexOf("#>", i + 2);
      i = end >= 0 ? end + 2 : s.length;
      continue;
    }
    if (ch === "#" && (i === 0 || /[\s;&|(]/.test(s[i - 1]))) {
      while (i < s.length && s[i] !== "\n") i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; i += 1; continue; }
    if (ch === "\\" && i + 1 < s.length) { i += 2; continue; }
    if (ch === BACKTICK) {
      const sub = readBacktickSubstitution(s, i);
      if (sub) {
        if (sub.inner.trim()) out.push(sub.inner);
        i = sub.end;
        continue;
      }
    }
    i += 1;
  }
  return out;
}

const WRAPPER_CMD_RE = /^(?:sudo|doas|env|command|no[h]up|time|xargs|timeout|nice|stdbuf|setsid|start)$/i;
const WRAPPER_PAYLOAD_STOP = new Set(["env", "rg", "ripgrep"]);

function skipLeadingWrappers(tokens, stopSet = null, stripLeadPunct = false) {
  while (tokens.length) {
    if (stripLeadPunct) {
      const first = String(tokens[0]);
      let stripped = 0;
      while (stripped < first.length && LEAD_PUNCT.includes(first[stripped])) stripped += 1;
      if (stripped) {
        const rest = first.slice(stripped);
        if (!rest) { tokens.shift(); continue; }
        tokens[0] = rest;
      }
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) { tokens.shift(); continue; }
    const wrap = basenameToken(tokens[0]).replace(/\.(?:exe|cmd|bat)$/, "");
    if (stopSet && stopSet.has(wrap)) break;
    if (!WRAPPER_CMD_RE.test(wrap)) break;
    tokens.shift();
    while (tokens.length && /^-\S+$/.test(tokens[0])) {
      const flag = tokens.shift();
      if (wrap === "nice" && flag === "-n" && tokens.length) tokens.shift();
      if (wrap === "xargs" && (/^-[InPLdEas]$/.test(flag) || /^--(?:arg-file|max-args|max-chars|delimiter|replace|max-procs)$/.test(flag)) && tokens.length) tokens.shift();
      if (wrap === "timeout" && /^-[ks]$/.test(flag) && tokens.length) tokens.shift();
      if (wrap === "env" && (/^-[uCSa]$/.test(flag) || /^-[A-Za-z]*S$/.test(flag) || /^--(?:unset|chdir|split-string|argv0)$/.test(flag)) && tokens.length) tokens.shift();
      if (wrap === "sudo" && /^-[ughprtCDTU]$/.test(flag) && tokens.length) tokens.shift();
      if (wrap === "doas" && /^-[uC]$/.test(flag) && tokens.length) tokens.shift();
    }
    if (wrap === "timeout" && tokens.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(tokens[0])) tokens.shift();
  }
  return tokens;
}

/** 省去sudo/env/变量赋值等前缀,让真正的可执行文件回到tokens[0] */
// === 令牌归一与壳层解包 ===
function normalizeSegmentTokens(rawTokens) {
  // 剥离 PowerShell 调用符 &("git") / ("reset") 的成对括号并清除残余右括号 token
  const tokens = rawTokens
    .map((t) => {
      let s = String(t);
      while (s.startsWith("(") && s.endsWith(")") && s.length >= 2) s = s.slice(1, -1);
      return s.replace(/[)}]+$/, "");
    })
    .filter((t) => t !== "");
  return skipLeadingWrappers(tokens, null, true);
}

function joinShellTokens(arr) {
  return arr.map((t) => {
    const s = String(t);
    return /\s/.test(s) && !/^["']/.test(s) ? JSON.stringify(s) : s;
  }).join(" ").trim();
}

/** 剥一层壳返回 {nested} 或 {ask} 或 null;深度封顶防无限递归 */
function unwrapShellCommand(bare, tokens) {
  if (bare === "pwsh" || bare === "powershell") {
    for (let i = 1; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (PWSH_ENC_FLAG_RE.test(t)) {
        return { ask: "[Safety Guard] 检测到 PowerShell -EncodedCommand 编码命令，需大人确认后放行" };
      }
      if (PWSH_CMD_FLAG_RE.test(t)) {
        const body = tokens.length === i + 2 ? String(tokens[i + 1]).trim() : joinShellTokens(tokens.slice(i + 1));
        return body ? { nested: body } : null;
      }
      if (/^-(?:f|fi|fil|file)$/i.test(t)) return null;
      if (PWSH_VAL_FLAG_RE.test(t)) { i += 1; continue; }
      if (t.startsWith("-")) continue;
      const body = tokens.length === i + 1 ? String(tokens[i]).trim() : joinShellTokens(tokens.slice(i));
      return body ? { nested: body } : null;
    }
    return null;
  }
  if (bare === "bash" || bare === "sh") {
    for (let i = 1; i < tokens.length; i += 1) {
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(tokens[i])) {
        let nextIdx = i + 1;
        while (nextIdx < tokens.length && tokens[nextIdx] === "--") nextIdx += 1;
        const body = String(tokens[nextIdx] || "").trim();
        return body ? { nested: body } : null;
      }
    }
    return null;
  }
  if (bare === "cmd") {
    for (let i = 1; i < tokens.length; i += 1) {
      const m = /^\/[ck](.*)$/i.exec(tokens[i]);
      if (m) {
        const attached = m[1] || "";
        const rest = tokens.slice(i + 1);
        const all = attached ? [attached, ...rest] : rest;
        const body = all.length === 1 ? String(all[0]).trim() : joinShellTokens(all);
        return body ? { nested: body } : null;
      }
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

function isExplicitExternalPath(p) {
  const s = String(p || "").trim();
  return /^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(s) && !THREE_REPO_RE.test(s);
}

/** 三仓禁本地跑测试/门禁硬拦(保留前置 node --check / -m py_compile / gen-persona --write 白名单; 2026-12-17 Gemini 4 Neon) */
// === 三仓门禁与写盘校验 ===
function checkLocalTestBlock(bare, tokens, inThreeRepos, cwd = "") {
  const args = tokens.slice(1);
  const externalCwd = Boolean(String(cwd || "").trim()) && !THREE_REPO_RE.test(String(cwd || ""));
  if (bare === "node") {
    let scriptIdx = -1;
    let sawCheckFlag = false;
    let sawTestFlag = false;
    let sawPreload = false;
    let sawEval = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (a === "--") { scriptIdx = i + 1; break; }
      if (!a.startsWith("-")) { scriptIdx = i; break; }
      if (a === "--check" || a === "-c") sawCheckFlag = true;
      else if (a === "--test") sawTestFlag = true;
      else if (a === "-e" || a === "--eval" || a === "-p" || a === "--print") { sawEval = true; break; }
      else if (/^(?:-r|--require|--import|--loader|--experimental-loader)(?:=|$)/i.test(a)) {
        sawPreload = true;
        if (!a.includes("=")) i += 1;
      } else if (NODE_VAL_FLAG_RE.test(a)) {
        i += 1;
      }
    }
    // 2026-12-26 Wave 1: 对齐三仓零本地检查红线，三仓内或命中三仓专属脚本时拦截 node --check
    if (sawCheckFlag && !sawPreload && !sawEval) {
      const targetArg = scriptIdx >= 0 && scriptIdx < args.length ? args[scriptIdx] : "";
      if (inThreeRepos || REPO_UNIQUE_GATE_SCRIPT_RE.test(targetArg)) {
        return { action: "deny", reason: "[Safety Guard] 三仓严禁本地跑 node --check，请在 GitHub Actions 手动触发 checks 门禁" };
      }
      return null;
    }
    if (sawTestFlag && inThreeRepos) {
      return { action: "deny", reason: "[Safety Guard] 三仓严禁本地跑 node --test，请在 GitHub Actions 手动触发 checks 门禁" };
    }
    if (scriptIdx >= 0 && scriptIdx < args.length) {
      const scriptArg = args[scriptIdx];
      const scriptArgs = args.slice(scriptIdx + 1);
      if (/(?:^|[\\/])gen-persona\.mjs$/i.test(scriptArg)) {
        if (scriptArgs.includes("--write") && !scriptArgs.includes("--check")) return null;
        if (scriptArgs.includes("--check")) {
          return { action: "deny", reason: `[Safety Guard] 三仓严禁本地跑门禁校验（${scriptArg} --check），请在 GitHub Actions 手动触发 checks` };
        }
      }
      if (REPO_UNIQUE_GATE_SCRIPT_RE.test(scriptArg)) {
        return { action: "deny", reason: `[Safety Guard] 三仓严禁本地跑测试/门禁脚本（${scriptArg}），请在 GitHub Actions 手动触发 checks` };
      }
      if (REPO_GATE_SCRIPT_RE.test(scriptArg)) {
        const isBareCheck = /(?:^|[\\/])check\.mjs$/i.test(scriptArg);
        const blockedScope = isBareCheck
          ? inThreeRepos
          : (inThreeRepos || (!isExplicitExternalPath(scriptArg) && !externalCwd));
        if (blockedScope) {
          return { action: "deny", reason: `[Safety Guard] 三仓严禁本地跑测试/门禁脚本（${scriptArg}），请在 GitHub Actions 手动触发 checks` };
        }
      }
    }
    return null;
  }
  if (bare === "pytest" || bare === "eslint" || bare === "vitest" || bare === "jest" || bare === "flake8") {
    if (inThreeRepos) {
      return { action: "deny", reason: `[Safety Guard] 三仓严禁本地跑 ${bare}，请在 GitHub Actions 手动触发 checks 门禁` };
    }
    return null;
  }
  if (bare === "gh") {
    const sub = String(args.find((a) => !a.startsWith("-")) || "").toLowerCase();
    const joined = args.join(" ");
    if ((sub === "workflow" && /\brun\b/i.test(joined)) || (sub === "run" && /\bwatch\b|--watch|-w\b/i.test(joined))) {
      return { action: "deny", reason: "[Safety Guard] 严禁自动触发或轮询 GitHub Actions CI，请等待大人手动触发" };
    }
    return null;
  }
  if (bare === "python" || bare === "python3" || bare === "py") {
    let pyScriptIdx = -1;
    let pyModule = "";
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (a === "--") { pyScriptIdx = i + 1; break; }
      if (a === "-m") { pyModule = String(args[i + 1] || ""); break; }
      if (/^-m(.+)$/.test(a)) { pyModule = a.slice(2); break; }
      if (a === "-c" || /^-c.+/.test(a)) break;
      if (a === "-W" || a === "-X" || a === "--check-hash-based-pycs") { i += 1; continue; }
      if (a.startsWith("-")) continue;
      pyScriptIdx = i;
      break;
    }
    // 2026-12-26 Wave 1: 对齐三仓零本地检查红线，三仓内拦截 py_compile / compileall / flake8
    if (pyModule === "py_compile" || pyModule === "compileall" || pyModule === "flake8") {
      if (inThreeRepos) {
        return { action: "deny", reason: `[Safety Guard] 三仓严禁本地跑 python -m ${pyModule}，请在 GitHub Actions 手动触发 checks 门禁` };
      }
      return null;
    }
    if ((pyModule === "pytest" || pyModule === "unittest") && inThreeRepos) {
      return { action: "deny", reason: `[Safety Guard] 三仓严禁本地跑 ${pyModule}，请在 GitHub Actions 手动触发 checks 门禁` };
    }
    if (pyScriptIdx >= 0 && pyScriptIdx < args.length) {
      const scriptArg = args[pyScriptIdx];
      const scriptArgs = args.slice(pyScriptIdx + 1);
      if (/(?:^|[\\/])ab-cli\.py$/i.test(scriptArg) && scriptArgs.some((a) => /^selftest$/i.test(a))) {
        return { action: "deny", reason: "[Safety Guard] 三仓严禁本地跑 ab-cli.py selftest，请在 GitHub Actions 手动触发 checks 门禁" };
      }
      if (/(?:^|[\\/])ab-smoke\.py$/i.test(scriptArg)) {
        return { action: "deny", reason: "[Safety Guard] 三仓严禁本地跑 ab-smoke.py，请在 GitHub Actions 手动触发 checks 门禁" };
      }
      if (/(?:^|[\\/])prune-logs\.py$/i.test(scriptArg) && scriptArgs.some((a) => /^--selftest$/i.test(a))) {
        return { action: "deny", reason: "[Safety Guard] 三仓严禁本地跑 prune-logs.py --selftest，请在 GitHub Actions 手动触发 checks 门禁" };
      }
      if (/(?:^|[\\/])shared-sync\.py$/i.test(scriptArg) && scriptArgs.some((a) => /^--check$/i.test(a))) {
        return { action: "deny", reason: "[Safety Guard] 三仓严禁本地跑 shared-sync.py --check，请在 GitHub Actions 手动触发 checks 门禁" };
      }
    }
    return null;
  }
  if (bare === "npm" || bare === "pnpm") {
    const subIdx = args.findIndex((a) => !a.startsWith("-"));
    if (subIdx >= 0) {
      const sub = args[subIdx].toLowerCase();
      const next = String(args[subIdx + 1] || "").toLowerCase();
      const isTestOrCheck = sub === "test" || sub === "t" || sub === "check" || ((sub === "run" || sub === "run-script") && (next === "test" || next === "check"));
      if (isTestOrCheck && inThreeRepos) {
        return { action: "deny", reason: "[Safety Guard] 三仓严禁本地跑 npm/pnpm test/check，请在 GitHub Actions 手动触发 checks 门禁" };
      }
    }
  }
  return null;
}

const GIT_DANGEROUS_CFG_RE = /^core\.(?:sshcommand|pager|hookspath|editor|fsmonitor)$/i;
const DELETE_CMD_RE = /^(?:rm|rmdir|rd|del|erase|remove-item|ri)$/i;
const MOVE_CMD_RE = /^(?:mv|move|move-item|mi)$/i;
const DOTGIT_TOKEN_RE = /(?:^|[\\/])\.git(?:[\\/]|$)/i;

function extractWrapperPayloads(rawTokens) {
  const payloads = [];
  // 先剥除前导 sudo/doas/command/timeout/xargs 等外层包装，再识别 env -S / rg --pre
  const scan = skipLeadingWrappers(rawTokens.map((t) => String(t)), WRAPPER_PAYLOAD_STOP);
  const cmd = basenameToken(scan[0] || "").replace(/\.(?:exe|cmd|bat)$/, "");
  if (cmd === "env") {
    for (let j = 1; j < scan.length; j += 1) {
      const t = scan[j];
      if (t === "-S" || t === "--split-string" || /^-[A-Za-z]*S$/.test(t)) {
        const body = String(scan[j + 1] || "").trim();
        if (body) payloads.push(body);
        j += 1;
      } else if (t.startsWith("--split-string=")) {
        const body = t.slice("--split-string=".length).trim();
        if (body) payloads.push(body);
      } else if (/^-[A-Za-z]*S(.+)$/.test(t)) {
        const m = /^-[A-Za-z]*S(.+)$/.exec(t);
        const body = String(m?.[1] || "").trim();
        if (body) payloads.push(body);
      }
    }
  } else if (cmd === "rg" || cmd === "ripgrep") {
    for (let j = 1; j < scan.length; j += 1) {
      const t = scan[j];
      if (t === "--pre") {
        const body = String(scan[j + 1] || "").trim();
        if (body) payloads.push(body);
        j += 1;
      } else if (t.startsWith("--pre=")) {
        const body = t.slice("--pre=".length).trim();
        if (body) payloads.push(body);
      }
    }
  }
  return payloads;
}

function checkGitConfigKv(kv, depth, cwd) {
  const eq = kv.indexOf("=");
  const key = (eq >= 0 ? kv.slice(0, eq) : kv).trim();
  const val = eq >= 0 ? kv.slice(eq + 1) : "";
  if (val.trimStart().startsWith("!")) {
    const bangCmd = val.trimStart().slice(1).trim();
    if (bangCmd) {
      if (depth >= MAX_SHELL_DEPTH) return { action: "ask", reason: "[Safety Guard] 嵌套 shell 超过深度上限（8 层），需大人确认后放行" };
      const inner = checkCommand(bangCmd, depth + 1, cwd);
      if (inner) return inner;
    }
    return { action: "ask", reason: `[Safety Guard] 检测到 git -c ${key}=!... 外部命令执行，需大人确认后放行` };
  }
  if (GIT_DANGEROUS_CFG_RE.test(key)) {
    return { action: "ask", reason: `[Safety Guard] 检测到高危 git 配置项（${key}），需大人确认后放行` };
  }
  return null;
}

/** 返回 {action:'deny'|'ask', reason} 或 null */
function checkCommand(rawCmd, depth, cwd = "") {
  const cleaned = stripShellComments(rawCmd);
  const pipelines = lexShellPipelines(cleaned);
  let sawAsk = null;
  const subs = [...extractCommandSubstitutions(cleaned), ...extractBacktickSubstitutions(cleaned)];
  for (const inner of subs) {
    if (depth >= MAX_SHELL_DEPTH) return { action: "ask", reason: "[Safety Guard] 嵌套 shell 超过深度上限（8 层），需大人确认后放行" };
    const sub = checkCommand(inner, depth + 1, cwd);
    if (sub?.action === "deny") return sub;
    if (sub?.action === "ask" && !sawAsk) sawAsk = sub;
  }
  let effCwd = String(cwd || "");
  for (const pipeline of pipelines) {
    const hasPipe = pipeline.length > 1;
    let sawDotGitUpstream = false;
    for (const rawTokens of pipeline) {
    const rawHasDotGit = rawTokens.some((t) => DOTGIT_TOKEN_RE.test(String(t).replace(/["']/g, "")));
    // 提取 env -S / rg --pre 载荷并递归复查
    const wrapperPayloads = extractWrapperPayloads(rawTokens);
    for (const body of wrapperPayloads) {
      if (depth >= MAX_SHELL_DEPTH) return { action: "ask", reason: "[Safety Guard] 嵌套 shell 超过深度上限（8 层），需大人确认后放行" };
      const inner = checkCommand(body, depth + 1, cwd);
      if (inner?.action === "deny") return inner;
      if (inner?.action === "ask" && !sawAsk) sawAsk = inner;
    }
    const tokens = normalizeSegmentTokens(rawTokens);
    if (!tokens.length) {
      if (hasPipe && rawHasDotGit) sawDotGitUpstream = true;
      continue;
    }
    const exe = basenameToken(tokens[0]);
    // 剥离 .exe/.cmd/.bat 后缀，防止 npm.cmd / node.bat 等绕过
    const bare = exe.replace(/\.(?:exe|cmd|bat)$/, "");
    if (PRINT_COMMANDS.has(bare)) {
      if (hasPipe && rawHasDotGit) sawDotGitUpstream = true;
      continue;
    }
    if (bare === "iex" || bare === "invoke-expression") {
      const body = tokens.slice(1).join(" ").trim();
      if (body && depth < MAX_SHELL_DEPTH) {
        const inner = checkCommand(body, depth + 1, cwd);
        if (inner?.action === "deny") return inner;
      }
      if (!sawAsk) sawAsk = { action: "ask", reason: "[Safety Guard] 检测到 Invoke-Expression / iex 动态执行，需大人确认后放行" };
      if (hasPipe && rawHasDotGit) sawDotGitUpstream = true;
      continue;
    }
    const unwrapped = unwrapShellCommand(bare, tokens);
    if (unwrapped?.ask) {
      if (!sawAsk) sawAsk = { action: "ask", reason: unwrapped.ask };
      if (hasPipe && rawHasDotGit) sawDotGitUpstream = true;
      continue;
    }
    if (unwrapped?.nested) {
      // 壳内命令递归复查;深度封顶防恶意嵌套拖爆栈,超过上限不静默放行而转ask
      if (depth >= MAX_SHELL_DEPTH) return { action: "ask", reason: "[Safety Guard] 嵌套 shell 超过深度上限（8 层），需大人确认后放行" };
      const inner = checkCommand(unwrapped.nested, depth + 1, cwd);
      if (inner?.action === "deny") return inner;
      if (inner?.action === "ask" && !sawAsk) sawAsk = inner;
      if (hasPipe && rawHasDotGit) sawDotGitUpstream = true;
      continue;
    }
    if (bare === "cd" || bare === "chdir" || bare === "set-location" || bare === "sl" || bare === "pushd") {
      const targetDir = tokens.slice(1).find((t) => t && !t.startsWith("-"));
      if (targetDir) effCwd = targetDir;
    }
    const inThreeRepos = THREE_REPO_RE.test(effCwd) || tokens.some((t) => THREE_REPO_RE.test(String(t)));
    const testBlock = checkLocalTestBlock(bare, tokens, inThreeRepos, effCwd);
    if (testBlock) return testBlock;
    if (bare === "git") {
      let i = 1;
      while (i < tokens.length) {
        const t = tokens[i];
        if (!t.startsWith("-") || t === "--") break;
        if (t === "-c" || t === "--config-env") {
          const cfgRes = checkGitConfigKv(String(tokens[i + 1] || ""), depth, cwd);
          if (cfgRes?.action === "deny") return cfgRes;
          if (cfgRes?.action === "ask" && !sawAsk) sawAsk = cfgRes;
          i += 2;
        } else if (t.startsWith("--config-env=")) {
          const cfgRes = checkGitConfigKv(t.slice("--config-env=".length), depth, cwd);
          if (cfgRes?.action === "deny") return cfgRes;
          if (cfgRes?.action === "ask" && !sawAsk) sawAsk = cfgRes;
          i += 1;
        } else if (/^-c.+=/.test(t)) {
          const cfgRes = checkGitConfigKv(t.slice(2), depth, cwd);
          if (cfgRes?.action === "deny") return cfgRes;
          if (cfgRes?.action === "ask" && !sawAsk) sawAsk = cfgRes;
          i += 1;
        } else if (/^(?:-C|--git-dir|--work-tree|--namespace|--super-prefix|--exec-path)$/i.test(t)) {
          i += 2;
        } else {
          i += 1;
        }
      }
      const sub = String(tokens[i] || "").toLowerCase();
      const rawArgs = tokens.slice(i + 1).map((a) => String(a).replace(/[<>].*$/, ""));
      const ddIdx = rawArgs.indexOf("--");
      const args = ddIdx >= 0 ? rawArgs.slice(0, ddIdx) : rawArgs;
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
      if (hasPipe && rawHasDotGit) sawDotGitUpstream = true;
      continue;
    }
    if (DELETE_CMD_RE.test(bare)) {
      const targets = tokens.slice(1).map((t) => t.replace(/^-[A-Za-z]+:/, "").replace(/["']/g, "").replace(/\\/g, "/").replace(/\/+$/, "").split("/").map(stripWinTrailingDotsSpaces).join("/"));
      if (targets.some((t) => DOTGIT_TOKEN_RE.test(t)) || sawDotGitUpstream) {
        return { action: "deny", reason: "[Safety Guard] 检测到删除 .git 目录或内部文件，请整体移动弃仓并留记录" };
      }
    }
    if (MOVE_CMD_RE.test(bare)) {
      const targets = tokens.slice(1).map((t) => t.replace(/^-[A-Za-z]+:/, "").replace(/["']/g, "").replace(/\\/g, "/").replace(/\/+$/, "").split("/").map(stripWinTrailingDotsSpaces).join("/"));
      if (targets.some((t) => DOTGIT_TOKEN_RE.test(t)) || sawDotGitUpstream) {
        if (!sawAsk) sawAsk = { action: "ask", reason: "[Safety Guard] 检测到移动 .git 目录或内部文件，需大人确认后放行" };
      }
    }
    if (hasPipe && rawHasDotGit) sawDotGitUpstream = true;
    }
  }
  return sawAsk;
}

/** 入口:顶层命令深度0;壳内命令由checkCommand递归复查 */
function checkRunCommand(rawCmd, cwd = "") {
  return checkCommand(rawCmd, 0, cwd);
}

function stripWinTrailingDotsSpaces(seg) {
  if (seg === "." || seg === "..") return seg;
  if (seg.includes(".") && /^[. ]+$/.test(seg)) {
    const dots = seg.replace(/ +/g, "");
    return dots.length >= 2 ? ".." : ".";
  }
  return seg.replace(/[. ]+$/, "");
}

function normalizeTargetPath(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  s = s.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (/^[A-Za-z]:\//.test(s)) s = s.slice(0, 2).toLowerCase() + s.slice(2);
  // 先逐段剥离 Win32 尾部多余点号与空格(保留 . 与 .. 段)，再交给 posix.normalize 折叠穿越
  s = s.split("/").map(stripWinTrailingDotsSpaces).join("/");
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

// === 安全守卫主入口 ===
function main() {
  const payload = readStdinJson();
  const toolCall = payload?.toolCall || {};
  const name = String(toolCall?.name || "");
  const args = toolCall?.args || {};
  if (name === "run_command") {
    // cwd 依次兜底 payload.cwd / payload.workspacePath
    const cwd = args.Cwd ?? args.cwd ?? payload?.cwd ?? payload?.workspacePath ?? "";
    const res = checkRunCommand(args.CommandLine ?? args.command ?? "", cwd);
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
