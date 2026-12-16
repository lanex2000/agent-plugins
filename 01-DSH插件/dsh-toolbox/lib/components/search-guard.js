/**
 * 做什么:components/search-guard.js —— 搜索死闸:只放dsh_find/read与特殊用途命令,其余搜索方式全拦
 * 入口:check、mount、NAME、decide、EXEC_TOOLS、scanInlineCode
 * 判据:node --check；node test/guards.cases.mjs末行CASES PASS；红＝漏拦搜索形态或误拦特殊用途命令/普通目录操作
 * 变更:2026-11-01 新建;11-03转死闸;12-01瘦身;12-02补命令行;12-03补执行词与遍历API
 * 2026-12-03(大人令): 白名单化——判定改为“分段取程序名”:特殊用途命令整类放行,包装器剥壳递归,搜索程序按注册表拦
 * 2026-12-03(Gemini 4 Neon): 4层防绕过收口——抽出公共scanInlineCode同挂cmd/code两路、unwrap支持引号内多段命令递归、先stripSafeQuoted消git commit误杀、补临时脚本/本会话写入脚本(<=64KB)读盘扫描
 * 2026-12-09(Gemini 4 Neon): 拦 ops_load_sdk 动态加载 glob/grep/ops_glob/ops_grep 防止禁用搜索工具回流工具面
 * ⚠ 踩过:前缀式字符类会误伤参数(ls规则曾误拦mkdir dir与git ls-files);只认命令位+注册表才治得住
 */

import { readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { COMMAND_TOOLS, resolveAnyPath, stripComments, stripDocHeredoc, stripSafeQuoted } from "./shared.js";
import {
  SEARCH_TOOL_NAMES, ALLOWED_TOOLS, SEARCH_PROGRAMS, SPECIAL_PURPOSE, WRAPPERS,
  PKG_EXEC_SUBCOMMANDS, SQLITE_QUERY, EXEC_WORD, apiCallPattern, traversalPatterns,
} from "./search-registry.js";

export const NAME = "search-guard";

const SAMPLE = "dsh_find({ query: '<名字片段>', path: '<目录>', content: '<内容词>' })";
const API_CALL = apiCallPattern();
const TRAVERSAL = traversalPatterns();
const EXEC_WORD_RE = new RegExp("\\b" + EXEC_WORD + "\\b");
const SPAWN_SEARCH_RE = new RegExp(
  "\\b(?:" + EXEC_WORD + "|exec|execFile|execFileSync|spawnSync|spawn)\\s*\\([^)]{0,240}?(?<!git\\s)\\b(?:grep|egrep|fgrep|rg|find|findstr|forfiles|ls|dir|tree|du|fd|fdfind|ag|ack|es(?:\\.exe)?|everything\\s*es(?:\\.exe)?)\\b",
  "i",
);
const ES_BIN_RE = /(?:everything\s*es(?:\.exe)?|\bes\.exe)\b/i;
const ES_SPAWN_CTX_RE = /\b(?:exec(?:File)?(?:Sync)?|spawn(?:Sync)?|Popen|subprocess|Start-Process|run|call)\b/i;
const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "pwsh", "powershell", "iex", "eval"]);
const SKIP_OPTS = new Set(["sudo", "doas", "nohup", "nice", "command", "watch", "env", "timeout", "xargs"]);
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const WRAPPER_VAL_OPTS = {
  env: new Set(["-u", "-C", "-S"]),
  timeout: new Set(["-s", "-k"]),
  sudo: new Set(["-u", "-g", "-C"]),
  doas: new Set(["-u"]),
  nice: new Set(["-n"]),
  watch: new Set(["-n"]),
  xargs: new Set(["-I", "-n", "-s", "-L", "-P", "-d"]),
};
const INTERPRETERS = new Set(["python", "python3", "py", "node", "deno", "bun", "pwsh", "powershell", "bash", "sh", "zsh", "ruby", "perl"]);
const SCRIPT_MAX_BYTES = 64 * 1024;
// 2026-12-02(Gemini 4 Neon):仅扫描代码/命令类工具,不再误拦maid_peer_send等聊天文本
export const EXEC_TOOLS = new Set([...COMMAND_TOOLS, "ops_run_background", "run_code", "code", "python", "node"]);

/** 取程序名:去路径、去.exe、小写 */
function progName(tok) {
  const t = String(tok || "").replace(/^["']|["']$/g, "");
  const base = t.split(/[\\/]/).pop() || t;
  return base.replace(/\.exe$/i, "").toLowerCase();
}

/** 按引号切词;引号内空格不拆 */
function tokenize(seg) {
  return (seg.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((x) => x.replace(/^["']|["']$/g, ""));
}

/** 顶层分段:; & | 换行 括号 之外不切,并标记是否处于单管道下游 */
function splitTop(text) {
  const out = [];
  let cur = "";
  let q = "";
  let piped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (q) {
      cur += ch;
      if (ch === q) q = "";
      else if (ch === "\\" && q === '"' && i + 1 < text.length) { i += 1; cur += text[i]; }
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (";|&\n()".includes(ch)) {
      if (cur.trim()) out.push({ text: cur, piped, prevSeg: piped && out.length ? out[out.length - 1].text : "" });
      cur = "";
      piped = ch === "|" && text[i - 1] !== "|" && text[i + 1] !== "|";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push({ text: cur, piped, prevSeg: piped && out.length ? out[out.length - 1].text : "" });
  return out;
}

const PIPE_FILTER_CMDS = new Set(["grep", "egrep", "fgrep", "findstr", "select-string", "sls"]);
const FILE_DUMP_CMDS = new Set(["cat", "type", "head", "tail", "more", "less", "nl", "tac", "rev", "get-content", "gc", "sed", "awk"]);
function isPurePipeFilter(program, tokens, prevSeg = "") {
  if (!PIPE_FILTER_CMDS.has(program)) return false;
  const prevTok = tokenize(prevSeg);
  if (prevTok.length && FILE_DUMP_CMDS.has(progName(prevTok[0]))) return false;
  const rest = tokens.slice(1);
  if (program === "select-string" || program === "sls") {
    // PowerShell Select-String/sls: 跳过 Unix 合并短参正则(避免 -Pattern 含 r 被误判为 -r),仅拦截显式文件定位/递归参数(含别名缩写)或多余文件路径位置参数
    if (rest.some((t) => /^-(?:path|pspath|lp|lit[a-z]*|rec[a-z]*|exc[a-z]*|inc[a-z]*)(?::|$)/i.test(t))) return false;
    let hasPattern = false;
    let positional = 0;
    for (let i = 0; i < rest.length; i += 1) {
      const t = rest[i];
      if (/^-(?:pattern|patt|patte|patter)(?::|$)/i.test(t)) {
        hasPattern = true;
        if (!t.includes(":")) i += 1;
        continue;
      }
      if (/^-(?:context|encoding|culture|inputobject)$/i.test(t)) { i += 1; continue; }
      if (t.startsWith("-")) continue;
      positional += 1;
      if (positional > (hasPattern ? 0 : 1)) return false;
    }
    return positional <= (hasPattern ? 0 : 1);
  }
  if (rest.some((t) => /^-[A-Za-z]*[rR][A-Za-z]*$/.test(t) || /^-d$/i.test(t) || /^--(?:recursive|directories)(?:=|$)/i.test(t) || (program === "findstr" && /^\/s$/i.test(t)))) return false;
  let positional = 0;
  for (let i = 0; i < rest.length; i += 1) {
    const t = rest[i];
    if (/^-(?:e|f|m|A|B|C|-regexp)$/i.test(t)) { i += 1; continue; }
    if (t.startsWith("-") || (program === "findstr" && t.startsWith("/"))) continue;
    positional += 1;
    if (positional > 1) return false;
  }
  return true;
}

/** 取出反引号与 $( ) 里的嵌套命令(引号状态机:单引号内不展开,支持转义与嵌套引号),返回 [剩余文本, 嵌套命令数组] */
function extractNested(text) {
  const nested = [];
  let rest = "";
  let q = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (q === "'") {
      rest += ch;
      if (ch === "'") q = "";
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      rest += ch + text[i + 1];
      i += 2;
      continue;
    }
    if (ch === '"') {
      q = q === '"' ? "" : '"';
      rest += ch;
      i += 1;
      continue;
    }
    if (ch === "'" && !q) {
      q = "'";
      rest += ch;
      i += 1;
      continue;
    }
    if (ch === "\x60") {
      let j = i + 1;
      let closed = false;
      while (j < text.length) {
        if (text[j] === "\\" && j + 1 < text.length) { j += 2; continue; }
        if (text[j] === "\x60") { closed = true; break; }
        j += 1;
      }
      if (!closed) { rest += text.slice(i); break; }
      nested.push(text.slice(i + 1, j));
      rest += " ";
      i = j + 1;
      continue;
    }
    if (ch === "$" && text[i + 1] === "(") {
      let depth = 1;
      let iq = "";
      let j = i + 2;
      while (j < text.length && depth > 0) {
        const c = text[j];
        if (iq === "'") {
          if (c === "'") iq = "";
          j += 1;
          continue;
        }
        if (c === "\\" && j + 1 < text.length) { j += 2; continue; }
        if (c === '"') { iq = iq === '"' ? "" : '"'; j += 1; continue; }
        if (c === "'" && !iq) { iq = "'"; j += 1; continue; }
        if (!iq) {
          if (c === "(") depth += 1;
          else if (c === ")") depth -= 1;
        }
        j += 1;
      }
      nested.push(text.slice(i + 2, depth === 0 ? j - 1 : j));
      rest += " ";
      i = j;
      continue;
    }
    rest += ch;
    i += 1;
  }
  return [rest, nested];
}

/** 2026-12-03(Gemini 4 Neon):统一内联代码/命令扫描(先stripSafeQuoted消git commit/echo误杀,同时挂cmd与code两路) */
export function scanInlineCode(text) {
  if (!text) return null;
  const clean = stripSafeQuoted(stripComments(stripDocHeredoc(text)));
  if (!clean) return null;
  if (EXEC_WORD_RE.test(clean)) return { reason: "执行词调用" };
  if (API_CALL.test(clean)) return { reason: "代码内遍历目录API" };
  for (const [re, label] of TRAVERSAL) {
    if (re.test(clean)) return { reason: label };
  }
  if (SPAWN_SEARCH_RE.test(clean)) return { reason: "代码内调起搜索命令(禁调Everything ES.exe/es.exe或全盘content:检索,请走dsh_find并限定path)" };
  if (ES_BIN_RE.test(clean) && ES_SPAWN_CTX_RE.test(clean)) return { reason: "代码内调起Everything ES.exe/es.exe(禁全盘检索,请走dsh_find并限定path)" };
  return null;
}

function normPathKey(p) {
  return resolveAnyPath(String(p || "")).replace(/\\/g, "/").toLowerCase();
}

function isTempScriptPath(p) {
  const norm = normPathKey(p);
  if (!norm) return false;
  if (/(?:^|\/)dsh-scratch(?:\/|$)/i.test(norm)) return true;
  if (norm.startsWith("/tmp/")) return true;
  const sysTmp = normPathKey(tmpdir());
  if (sysTmp && (norm === sysTmp || norm.startsWith(sysTmp + "/"))) return true;
  return false;
}

/** 2026-12-03(Gemini 4 Neon):从解释器命令行提取入口脚本路径(仅识别显式脚本文件,跳过-c/-e/-m) */
function extractScriptPath(tokens) {
  if (!tokens.length) return "";
  const prog = progName(tokens[0]);
  if (!INTERPRETERS.has(prog)) return "";
  const rest = tokens.slice(1);
  for (let i = 0; i < rest.length; i += 1) {
    const t = rest[i];
    if (!t) continue;
    if (t === "-c" || t === "-e" || t === "--eval" || t === "-p" || t === "-m" || t === "-Command" || t === "-command") {
      return "";
    }
    if (t === "-File" || t === "-file" || t === "-f") {
      return rest[i + 1] || "";
    }
    if (t.startsWith("-")) continue;
    return t;
  }
  return "";
}

/** 2026-12-03(Gemini 4 Neon):仅对本会话写入脚本或临时目录(dsh-scratch/tmpdir//tmp)内<=64KB入口脚本读盘扫描,仓库正式脚本直放 */
function inspectTempScript(tokens, writtenScripts) {
  const rawPath = extractScriptPath(tokens);
  if (!rawPath) return null;
  const key = normPathKey(rawPath);
  const inSession = writtenScripts instanceof Set && (writtenScripts.has(key) || writtenScripts.has(rawPath));
  if (!inSession && !isTempScriptPath(rawPath)) return null;
  try {
    const st = statSync(rawPath);
    if (!st.isFile() || st.size > SCRIPT_MAX_BYTES) return null;
    const body = readFileSync(rawPath, "utf8");
    const hit = scanInlineCode(body);
    if (hit) return { reason: "临时脚本内" + hit.reason };
    if (/\.(?:sh|bash|zsh|ps1|bat|cmd)$/i.test(rawPath)) {
      const cmdHit = classifyCommand(body, 1, null);
      if (cmdHit) return { reason: "临时脚本内" + cmdHit.reason };
    }
  } catch {
    /* 可吞:脚本不存在或不可读时不阻断正常执行 */
  }
  return null;
}

/** 剥包装器并判段:对shell包装器引号内多段命令递归调classifyCommand(depth+1)(Gemini 4 Neon) */
function classifySegment(seg, depth = 0, writtenScripts = null, piped = false, prevSeg = "") {
  if (depth > 4) return null;
  let tokens = tokenize(seg);
  if (!tokens.length) return null;
  let hops = 0;
  while (tokens.length && hops <= 4) {
    hops += 1;
    while (tokens.length && ENV_ASSIGN_RE.test(tokens[0])) tokens.shift();
    if (!tokens.length) return null;
    const program = progName(tokens[0]);
    if (SPECIAL_PURPOSE.has(program)) return null;
    if (SHELL_WRAPPERS.has(program)) {
      const rest = tokens.slice(1);
      let nested = null;
      for (let k = 0; k < rest.length; k += 1) {
        if (rest[k] === "-c" || rest[k] === "/c" || rest[k] === "-Command" || rest[k] === "-command") {
          nested = rest[k + 1];
          break;
        }
        if (rest[k] === "-File" || rest[k] === "-file") {
          return inspectTempScript(tokens, writtenScripts);
        }
        if (!rest[k].startsWith("-") && !rest[k].startsWith("/")) {
          // 可能是直接执行脚本文件(如bash /tmp/a.sh)或内联命令
          const scriptHit = inspectTempScript(tokens, writtenScripts);
          if (scriptHit) return scriptHit;
          nested = rest[k];
          break;
        }
      }
      if (!nested) return null;
      return classifyCommand(String(nested), depth + 1, writtenScripts);
    }
    if (program === "cmd") {
      const rest = tokens.slice(1);
      const at = rest.findIndex((t) => /^\/c$/i.test(t));
      if (at < 0 || !rest[at + 1]) return null;
      return classifyCommand(String(rest[at + 1]), depth + 1, writtenScripts);
    }
    if (WRAPPERS.has(program)) {
      const rest = tokens.slice(1);
      let k = 0;
      if (["npm", "pnpm", "yarn", "bun"].includes(program)) {
        const sub = rest.findIndex((t) => PKG_EXEC_SUBCOMMANDS.has(t.toLowerCase()));
        if (sub < 0) return null;
        k = sub + 1;
        while (k < rest.length && rest[k].startsWith("-")) k += 1;
      } else if (["npx", "pnpx", "bunx"].includes(program)) {
        while (k < rest.length && rest[k].startsWith("-")) k += 1;
      } else if (program === "env") {
        const valOpts = WRAPPER_VAL_OPTS.env;
        while (k < rest.length && (rest[k].startsWith("-") || ENV_ASSIGN_RE.test(rest[k]))) {
          k += (valOpts.has(rest[k]) && k + 1 < rest.length) ? 2 : 1;
        }
      } else if (SKIP_OPTS.has(program)) {
        const valOpts = WRAPPER_VAL_OPTS[program];
        while (k < rest.length && (rest[k].startsWith("-") || /^\d+[smh]?$/i.test(rest[k]))) {
          k += (valOpts && valOpts.has(rest[k]) && k + 1 < rest.length) ? 2 : 1;
        }
      }
      if (k >= rest.length) return null;
      tokens = rest.slice(k);
      continue;
    }
    const args = tokens.slice(1);
    if (program === "sqlite3") return SQLITE_QUERY.test(args.join(" ")) ? { reason: "sqlite3查询" } : null;
    if (piped && hops === 1 && isPurePipeFilter(program, tokens, prevSeg)) return null;
    if (SEARCH_PROGRAMS.has(program)) {
      if (["get-childitem", "gci", "ls", "dir"].includes(program)) {
        const nonFlagArgs = args.filter((a) => a && !a.startsWith("-"));
        const isPsProviderOnly = nonFlagArgs.length > 0 && nonFlagArgs.every((a) => /^(?:env|alias|function|variable|cert|hklm|hkcu|wsman):/i.test(a.replace(/^['"]|['"]$/g, "")));
        if (isPsProviderOnly) return null;
      }
      return { reason: SEARCH_PROGRAMS.get(program) + "(" + program + ")" };
    }
    if (INTERPRETERS.has(program)) {
      const scriptHit = inspectTempScript(tokens, writtenScripts);
      if (scriptHit) return scriptHit;
    }
    return null;
  }
  return null;
}

/** 判整条命令文本(含嵌套命令替换) */
function classifyCommand(text, depth = 0, writtenScripts = null) {
  if (depth > 4 || !text) return null;
  const [rest, nested] = extractNested(text);
  for (const seg of splitTop(rest)) {
    const hit = classifySegment(seg.text, depth, writtenScripts, seg.piped, seg.prevSeg);
    if (hit) return hit;
  }
  for (const inner of nested) {
    const hit = classifyCommand(inner, depth + 1, writtenScripts);
    if (hit) return hit;
  }
  return null;
}

/** 统一取文本 */
function textOf(exec, keys) {
  const a = exec.arguments;
  return keys.map((k) => (typeof a[k] === "string" ? a[k] : "")).filter(Boolean).join("\n");
}

/** 纯判定:返回null或{ kind, reason, sample } */
export function decide(exec) {
  const short = exec._tool;
  if (ALLOWED_TOOLS.has(short)) return null;
  if (short && SEARCH_TOOL_NAMES.has(short)) return { kind: "tool", reason: short, sample: SAMPLE };
  // 2026-12-09(Gemini 4 Neon): 收紧 ops_load_sdk 白名单,拦截动态加载 glob/grep 类搜索工具回流工具面
  if (short === "ops_load_sdk") {
    const a = exec.arguments;
    const reqList = [];
    for (const k of ["tools", "modules", "names", "sdk", "sdks", "targets"]) {
      if (Array.isArray(a[k])) reqList.push(...a[k]);
      else if (typeof a[k] === "string") reqList.push(...a[k].split(/[\s,;]+/));
    }
    for (const k of ["tool", "module", "name", "target"]) {
      if (typeof a[k] === "string") reqList.push(a[k]);
    }
    for (const item of reqList) {
      const n = String(item || "").trim().toLowerCase();
      if (n && (SEARCH_TOOL_NAMES.has(n) || SEARCH_TOOL_NAMES.has("ops_" + n))) {
        return { kind: "sdk", reason: "ops_load_sdk(" + n + ")", sample: SAMPLE };
      }
    }
    return null;
  }
  if (!EXEC_TOOLS.has(short)) return null;

  const writtenScripts = exec?._writtenScripts instanceof Set ? exec._writtenScripts : null;

  const cmd = textOf(exec, ["command", "script", "cmd", "shell"]);
  if (cmd) {
    const hit = classifyCommand(cmd, 0, writtenScripts);
    if (hit) return { kind: "command", reason: hit.reason, sample: SAMPLE };
    const inlineHit = scanInlineCode(cmd);
    if (inlineHit) return { kind: "command", reason: inlineHit.reason, sample: SAMPLE };
  }

  const code = textOf(exec, ["code", "source", "python", "text"]);
  if (code) {
    const inlineHit = scanInlineCode(code);
    if (inlineHit) return { kind: "code", reason: inlineHit.reason, sample: SAMPLE };
  }
  return null;
}

/** 接进拦截链:命中即拦 */
export function check(exec) {
  const hit = decide(exec);
  if (hit === null) return null;
  return {
    source: NAME,
    detail: "BLOCK " + hit.kind + " " + JSON.stringify(hit.reason).slice(0, 140),
    message: "[搜索闸]拦" + hit.reason + ";找文件/搜内容走dsh_find,读已知路径走read;严禁换语言或写临时脚本绕闸(禁python/node/pwsh遍历或调Everything ES.exe/es.exe,禁无超时全盘content:检索,必须限定path/paths),模板:dsh_find({path:\"目录\",content:\"词1|词2\",literal:false}) 示例:" + hit.sample,
  };
}

/** 接进拦截链 */
export function mount(chain, config = {}) {
  const envOff = process.env.SEARCH_GUARD_OFF === "1";
  const cfgOff = config.enabled === false;
  chain.push({ name: NAME, enabled: !envOff && !cfgOff, check });
  return chain;
}
