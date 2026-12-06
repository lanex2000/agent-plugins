/**
 * 做什么:components/foreground.js —— 前台禁令(原fuck-long-timeouts，2026-10-27 并入dsh-guards)
 * 入口:isForegroundShell、decideForegroundCommand、check、mount
 * 判据:node --check本文件；node test/guards.cases.mjs全PASS；常见短命令(node/npm test/git/pytest及2>&1)放行,明显长耗时命令引导去后台
 * 变更:2026-10-28 样式梳理(task-28):补五段头与「可吞:」注释；行为未改
 * 2026-10-30 R3:拦截时记一行计数到 _logs/fg-ban.log
 * 2026-11-28(Gemini 4 Neon): 修正ARCHIVE_LOG路径跳3层至仓根_logs并补mkdirSync(判据:node --check)
 * 2026-12-01(Gemini 4 Neon): 第二阶段收口——由严苛只读白名单改为长耗时黑名单制,放行node/npm test/git/pytest及2>&1等常见短命令,仅拦包安装/docker build/长驻server/watch等明显长耗时命令
 * 2026-12-01(Gemini 4 Neon): 终检P1收口——nodemon/uvicorn/gunicorn与vite/next/nuxt/astro限定命令位匹配,vite仅拦无子命令或dev/serve/preview,消除文件名与vite build误杀
 * 2026-12-02(Gemini 4 Neon): 改用shared.stripSafeQuoted不再全剥引号(堵住pwsh -Command "npm install"绕过),并补.cmd/.exe后缀匹配(DSH-P1-6)
 * ⚠ 踩过:只读白名单会把node check.mjs、npm test、pytest、2>&1全拦死导致正常写码卡顿；裸词黑名单会误杀cat vite.config.js与cat nodemon.json
 *
 * 逃生口:env FG_BAN_OFF=1(与旧件同名同义)
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMAND_TOOLS, cmdText, commandSegments, stripComments, stripSafeQuoted, shortName } from "./shared.js";

// 2026-12-02(Gemini 4 Neon):复用shared.js的COMMAND_TOOLS(已含terminal_send)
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
  ops_bash: "长耗时命令禁前台执行[会卡会话]；0.4.x走ops_bash的run_in_background:true，job id形如bash-…，用job_output取结果；0.3.x走ops_run_background，job id形如j-…，用ops_job_output取结果",
  bash: "长耗时命令禁前台执行；走run_in_background:true，用job_output取结果",
  terminal_send: "长耗时命令禁前台执行；走run_in_background:true，用job_output取结果",
};

/** 2026-12-01(Gemini 4 Neon): 黑名单制——仅拦明显长耗时命令(包安装/容器构建/长驻server/watch),放行node/npm test/git/pytest/2>&1等日常短命令 */
export const LONG_RUNNING = [
  { label: "pkg-install", re: /\b(?:npm|pnpm|yarn|bun)(?:\.(?:cmd|exe))?\s+(?:install|i|ci|add|upgrade|update)\b/i },
  { label: "pkg-install", re: /\b(?:pip3?|pipx|conda|mamba|poetry)(?:\.exe)?\s+(?:install|update)\b/i },
  { label: "pkg-install", re: /\buv(?:\.exe)?\s+(?:pip\s+install|sync)\b/i },
  { label: "pkg-install", re: /\b(?:apt-get|apt|brew|choco|winget)(?:\.exe)?\s+(?:install|upgrade)\b/i },
  { label: "docker-build", re: /\b(?:docker|podman)(?:\.exe)?\s+(?:build|buildx\s+build|pull)\b/i },
  { label: "docker-up", re: /\b(?:docker(?:\.exe)?\s+compose|docker-compose(?:\.exe)?)\s+up\b(?![^\n;&|]*(?:\s-d\b|--detach\b))/i },
  { label: "server", re: /\b(?:npm|pnpm|yarn|bun)(?:\.(?:cmd|exe))?\s+(?:run\s+)?(?:dev|start|serve|watch|preview)\b/i },
  // 2026-12-01(Gemini 4 Neon): 限定命令位匹配，避免误杀cat nodemon.json等文件名参数
  { label: "server", re: /^\s*(?:(?:npx|pnpm(?:\.(?:cmd|exe))?\s+exec|yarn|bunx)(?:\.(?:cmd|exe))?\s+)?(?:nodemon|uvicorn|gunicorn)(?:\.(?:cmd|exe))?\b/i },
  { label: "server", re: /\bflask(?:\.exe)?\s+run\b/i },
  { label: "server", re: /\bmanage\.py\s+runserver\b/i },
  { label: "server", re: /\bpython3?(?:\.exe)?\s+-m\s+http\.server\b/i },
  // 2026-12-01(Gemini 4 Neon): vite限定命令位且仅拦无子命令或dev/serve/preview，放行vite build / vite --version及文件名
  { label: "server", re: /^\s*(?:(?:npx|pnpm(?:\.(?:cmd|exe))?\s+exec|yarn|bunx)(?:\.(?:cmd|exe))?\s+)?vite(?:\.(?:cmd|exe))?(?:\s+(?:dev|serve|preview)\b|\s*$)/i },
  { label: "server", re: /^\s*(?:(?:npx|pnpm(?:\.(?:cmd|exe))?\s+exec|yarn|bunx)(?:\.(?:cmd|exe))?\s+)?(?:next|nuxt|astro)(?:\.(?:cmd|exe))?\s+dev\b/i },
  { label: "watch", re: /\b(?:tsc|webpack|rollup|esbuild|jest|vitest|pytest-watch)(?:\.(?:cmd|exe))?\b[^\n;&|]*(?:--watch\b|\s-w\b)/i },
  { label: "heavy-build", re: /\b(?:cargo(?:\.exe)?\s+build|cmake(?:\.exe)?\s+--build)\b/i },
];

/** 纯判定(单测入口):返回 { ok, why }。不碰fs，不碰ctx */
export function decideForegroundCommand(raw) {
  const cmd = String(raw ?? "").trim();
  if (!cmd) return { ok: false, why: "empty" };
  // 2026-12-02(Gemini 4 Neon):先经stripComments与stripSafeQuoted再切段判定,放行纯注释行(# skip npm install)
  const bare = stripSafeQuoted(stripComments(cmd));
  const segs = commandSegments(bare);
  if (!segs.length) return { ok: true, why: "ok" };
  for (const seg of segs) {
    for (const rule of LONG_RUNNING) {
      if (rule.re.test(seg)) return { ok: false, why: "long_running:" + rule.label };
    }
  }
  return { ok: true, why: "ok" };
}

/** 一行留痕:放行与拦截同一张日志、同一种格式 */
function logLine(verdict, tn, cmd, why) {
  try {
    // 2026-11-27:只记命令首个词与长度——原来记前80字符,token、连接串、私有prompt全落盘
    const _s = String(cmd || "");
    const brief = (_s.trim().split(/\s+/)[0] || "").slice(0, 24) + " …";
    mkdirSync(dirname(ARCHIVE_LOG), { recursive: true });
    appendFileSync(
      ARCHIVE_LOG,
      new Date().toISOString() + " " + verdict + " tool=" + (tn || "?") + " head=" + JSON.stringify(brief) + " why=" + (why || "-") + " chars=" + String(cmd || "").length + "\n",
      { encoding: "utf8" },
    );
  } catch {
    // 可吞:留痕用途，写不进去不影响放行/拦截本身(2026-10-30，R3)
  }
}

/** 兼容旧调用点:拦截记一行 */
function logBlock(tn, args, why) {
  logLine("BLOCK", tn, cmdText(args), why);
}

/** 兼容旧调用点:放行记一行 */
function logPass(tn, args) {
  logLine("ALLOW", tn, cmdText(args), "ok");
}

/** 纯判定:返回null或 { source, detail, message } */
export function check(exec) {
  const tn = exec?.name ?? exec?.tool?.name ?? "";
  const args = exec?.arguments ?? {};
  const hit = isForegroundShell(exec?._tool || tn, args);
  if (!hit) return null;
  const rawCmd = exec?._normalized ? exec._cmd : cmdText(args);
  const d = decideForegroundCommand(rawCmd);
  if (d.ok) {
    logPass(tn, args);
    return null;
  }
  logBlock(tn, args, d.why);
  return {
    source: "foreground",
    detail: "BLOCK " + tn + " " + JSON.stringify(args).slice(0, 200) + " why=" + d.why,
    message: "[后台闸]" + tn + "｜" + (HINT[hit] || "长耗时命令请改用后台作业"),
  };
}

/** 把自己接进拦截链。enabled由config与逃生口共同决定 */
export function mount(chain, config = {}) {
  chain.push({
    name: "foreground",
    enabled: config.enabled !== false && process.env.FG_BAN_OFF !== "1",
    check,
  });
  return chain;
}
