/**
 * 做什么:components/foreground.js —— 前台长耗时禁令:拦包安装/容器构建/长驻server/watch等明显长耗时命令,引导走后台作业
 * 入口:NAME、isForegroundShell、LONG_RUNNING、decideForegroundCommand、check、mount
 * 判据:node --check;node test/guards.cases.mjs 全PASS(常见短命令放行,长耗时命令引导去后台)
 * 变更:2026-12-20(Gemini 4 Neon): 收敛现役实现——复用COMMAND_TOOLS;黑名单制全部约束在命令位(含.cmd/.exe后缀);经stripDocHeredoc->stripComments->stripSafeQuoted净化并剥离段首环境变量/壳包装器递归判定;ops_bash提示统一指宿主pwsh后台作业;留痕写仓根_logs/fg-ban.log且仅记首词与长度
 * ⚠ 踩过:严苛只读白名单会挡住node/npm test/pytest/2>&1等正常短命令;裸词黑名单会误杀cat vite.config.js与cat nodemon.json
 * 逃生口:env FG_BAN_OFF=1
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMAND_TOOLS, commandSegments, stripComments, stripDocHeredoc, stripSafeQuoted, shortName } from "./shared.js";

// === 常量与规则表 ===
export const NAME = "foreground";
// 复用 shared.js 的 COMMAND_TOOLS(含 terminal_send)
const FG_SHELL = new Set(COMMAND_TOOLS);

/** 计数字段落点:仓库根 _logs/fg-ban.log(与既有日志同处) */
const ARCHIVE_LOG = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "_logs", "fg-ban.log");

/** 该调用是否属于「前台阻塞」；返回命中的工具末段，或null */
export function isForegroundShell(name, args = {}) {
  const key = shortName(name);
  if (!FG_SHELL.has(key)) return null;
  if (args && (args.run_in_background === true || args.runInBackground === true)) return null;
  return key;
}

/** 拦截文案:极简口径 */
const HINT = {
  pwsh: "长耗时命令禁前台执行[会卡会话]；走run_in_background:true，用job_output取结果",
  pwsh_local: "长耗时命令禁前台执行[会卡会话]；走run_in_background:true，用job_output取结果",
  ops_bash: "长耗时命令禁前台执行[会卡会话]；走宿主pwsh的run_in_background:true，用job_output取结果", // 旧工具名键保留兼容;提示统一指宿主pwsh
  bash: "长耗时命令禁前台执行；走run_in_background:true，用job_output取结果",
  terminal_send: "长耗时命令禁前台执行；走run_in_background:true，用job_output取结果",
};

const BIN_PRE = "^(?:[^\\s;&|]*[\\\\/])?";
const RUNNER_PRE = "^(?:(?:npx|pnpm(?:\\.(?:cmd|exe))?\\s+exec|yarn|bunx)(?:\\.(?:cmd|exe))?\\s+)?(?:[^\\s;&|]*[\\\\/])?";
const ENV_PREFIX_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s]*)\s+)+/;
const SHELL_WRAP_RE = /^(?:"(?:[^"\n]*[\\/])?(?:pwsh|powershell|bash|sh|zsh|dash|cmd)(?:\.exe)?"|'(?:[^'\n]*[\\/])?(?:pwsh|powershell|bash|sh|zsh|dash|cmd)(?:\.exe)?'|(?:[^\s;&|("']*[\\/])?(?:pwsh|powershell|bash|sh|zsh|dash|cmd)(?:\.exe)?)\s+(?:(?:-\S+|\/\S+)\s+)*?(?:-Command|-command|-c|\/c)\s+(?:"([\s\S]*)"|'([\s\S]*)'|(.+))$/i;

/** 黑名单制——全部规则约束在命令位,仅拦明显长耗时命令(包安装/容器构建/长驻server/watch) */
export const LONG_RUNNING = [
  { label: "pkg-install", re: new RegExp(BIN_PRE + "(?:npm|pnpm|yarn|bun)(?:\\.(?:cmd|exe))?\\s+(?:install|i|ci|add|upgrade|update)\\b", "i") },
  { label: "pkg-install", re: new RegExp(BIN_PRE + "(?:pip3?|pipx|conda|mamba|poetry)(?:\\.exe)?\\s+(?:install|update)\\b", "i") },
  { label: "pkg-install", re: new RegExp(BIN_PRE + "(?:python3?|py)(?:\\.exe)?(?:\\s+(?:-[XW]\\s+[^\\s;&|]+|-\\S+))*\\s+-m\\s+pip\\s+(?:install|uninstall|download)\\b", "i") },
  { label: "pkg-install", re: new RegExp(BIN_PRE + "uv(?:\\.exe)?\\s+(?:pip\\s+install|sync)\\b", "i") },
  { label: "pkg-install", re: new RegExp(BIN_PRE + "(?:apt-get|apt|brew|choco|winget)(?:\\.exe)?\\s+(?:install|upgrade)\\b", "i") },
  { label: "docker-build", re: new RegExp(BIN_PRE + "(?:docker|podman)(?:\\.exe)?\\s+(?:build|buildx\\s+build|pull)\\b", "i") },
  { label: "docker-up", re: new RegExp(BIN_PRE + "(?:docker(?:\\.exe)?\\s+compose|docker-compose(?:\\.exe)?)\\s+up\\b(?![^\\n;&|]*(?:\\s-d\\b|--detach\\b))", "i") },
  { label: "server", re: new RegExp(BIN_PRE + "(?:npm|pnpm|yarn|bun)(?:\\.(?:cmd|exe))?\\s+(?:run\\s+)?(?:dev|start|serve|watch|preview)\\b", "i") },
  { label: "server", re: new RegExp(RUNNER_PRE + "(?:nodemon|uvicorn|gunicorn)(?:\\.(?:cmd|exe))?\\b", "i") },
  { label: "server", re: new RegExp(BIN_PRE + "flask(?:\\.exe)?\\s+run\\b", "i") },
  { label: "server", re: new RegExp("^(?:(?:[^\\s;&|]*[\\\\/])?python3?(?:\\.exe)?\\s+)?(?:[^\\s;&|]*[\\\\/])?manage\\.py\\s+runserver\\b", "i") },
  { label: "server", re: new RegExp(BIN_PRE + "python3?(?:\\.exe)?\\s+-m\\s+http\\.server\\b", "i") },
  { label: "server", re: new RegExp(RUNNER_PRE + "vite(?:\\.(?:cmd|exe))?(?:\\s+(?:dev|serve|preview)\\b|\\s*$)", "i") },
  { label: "server", re: new RegExp(RUNNER_PRE + "(?:next|nuxt|astro)(?:\\.(?:cmd|exe))?\\s+dev\\b", "i") },
  { label: "watch", re: new RegExp(RUNNER_PRE + "(?:tsc|webpack|rollup|esbuild|jest|vitest|pytest-watch)(?:\\.(?:cmd|exe))?\\b[^\\n;&|]*(?:--watch\\b|\\s-w\\b)", "i") },
  { label: "heavy-build", re: new RegExp(BIN_PRE + "(?:cargo(?:\\.exe)?\\s+build|cmake(?:\\.exe)?\\s+--build)\\b", "i") },
];

// === 分段净化与判定 ===
function stripSegHead(seg) {
  let s = String(seg || "").trim();
  while (s) {
    const next = s.replace(ENV_PREFIX_RE, "").replace(/^(?:sudo|doas|nohup|command|env)\s+(?:-\S+\s+)*/i, "").trim();
    if (next === s) break;
    s = next;
  }
  return s;
}

function checkSegments(raw, depth = 0) {
  if (depth > 3) return null;
  const bare = stripSafeQuoted(stripComments(stripDocHeredoc(raw)));
  for (const seg of commandSegments(bare)) {
    const head = stripSegHead(seg);
    if (!head) continue;
    for (const rule of LONG_RUNNING) {
      if (rule.re.test(head)) return "long_running:" + rule.label;
    }
    const wrapped = SHELL_WRAP_RE.exec(head);
    if (wrapped) {
      const inner = wrapped[1] ?? wrapped[2] ?? wrapped[3] ?? "";
      const innerHit = checkSegments(inner, depth + 1);
      if (innerHit) return innerHit;
    }
  }
  return null;
}

/** 纯判定(单测入口):返回 { ok, why },不碰fs与ctx */
export function decideForegroundCommand(raw) {
  const cmd = String(raw ?? "").trim();
  if (!cmd) return { ok: false, why: "empty" };
  const hit = checkSegments(cmd, 0);
  return hit ? { ok: false, why: hit } : { ok: true, why: "ok" };
}

// === 留痕与对外入口 ===
/** 一行留痕:放行与拦截同一张日志、同一种格式 */
function logLine(verdict, tn, cmd, why) {
  try {
    // 只记命令首词与长度,防 token/连接串/私有 prompt 落盘
    const _s = String(cmd || "");
    const brief = (_s.trim().split(/\s+/)[0] || "").slice(0, 24) + " …";
    mkdirSync(dirname(ARCHIVE_LOG), { recursive: true });
    appendFileSync(
      ARCHIVE_LOG,
      new Date().toISOString() + " " + verdict + " tool=" + (tn || "?") + " head=" + JSON.stringify(brief) + " why=" + (why || "-") + " chars=" + String(cmd || "").length + "\n",
      { encoding: "utf8" },
    );
  } catch {
    // 可吞:留痕写入失败不影响放行/拦截本身
  }
}

/** 纯判定:返回null或 { source, detail, message } */
export function check(exec, mode = "block") {
  const tn = exec.name ?? exec.tool?.name ?? exec._tool;
  const args = exec.arguments;
  const hit = isForegroundShell(exec._tool, args);
  if (!hit) return null;
  const rawCmd = exec._cmd;
  const d = decideForegroundCommand(rawCmd);
  if (d.ok) {
    logLine("ALLOW", tn, rawCmd, "ok");
    return null;
  }
  const m = String(mode || "block").toLowerCase();
  const verdict = (m === "warn" || m === "warn-once") ? "WARN" : "BLOCK";
  logLine(verdict, tn, rawCmd, d.why);
  return {
    source: NAME,
    detail: verdict + " " + tn + " " + JSON.stringify(args).slice(0, 200) + " why=" + d.why,
    message: "[后台闸]" + tn + "｜" + (HINT[hit] || "长耗时命令请改用后台作业"),
  };
}

/** 把自己接进拦截链。enabled由config与逃生口共同决定 */
export function mount(chain, config = {}) {
  chain.push({
    name: NAME,
    enabled: config.enabled !== false && process.env.FG_BAN_OFF !== "1",
    check,
  });
  return chain;
}
