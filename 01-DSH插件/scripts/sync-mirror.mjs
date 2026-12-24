#!/usr/bin/env node
/**
 * 做什么:sync-mirror —— 把本地若干文件一次性原子推到 GitHub 镜像仓(单 commit)
 * 入口:node scripts/sync-mirror.mjs --repo owner/name --manifest list.json [--message "..." --ci checks.yml] [--allow-protected]
 * 判据:退出码 0 且输出新 commit 短号;清单里每个文件都出现在该 commit 的 tree 里
 * 变更:2026-12-12(Gemini 4 Neon): Git Data API 单 commit 原子同步;构建 tree 前硬护栏拒推/改 _logs/、.bak、.log 并拒删受保护 CI 用例(除非传 --allow-protected);remote 路径统一 \\→/ 并剥离前导 ./ 与 /
 * ⚠ 踩过:contents API 逐文件推既慢又碎,且中途失败会留半个镜像;这里走 Git Data API 一次成型
 */
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";

const argv = process.argv.slice(2);
const arg = (k, d = null) => {
  const i = argv.indexOf(k);
  if (i < 0) return d;
  const v = argv[i + 1];
  return v && !v.startsWith("-") ? v : null;
};
const repo = arg("--repo");
const manifest = arg("--manifest");
const message = arg("--message", "chore: 多文件原子同步");
const ciIdx = argv.indexOf("--ci");
const ci = ciIdx >= 0 ? argv[ciIdx + 1] : null;
const allowProtected = argv.includes("--allow-protected");
if (!repo || !manifest) {
  console.error("用法: node scripts/sync-mirror.mjs --repo owner/name --manifest <json> [--message ...] [--ci checks.yml] [--allow-protected]");
  process.exit(2);
}
if (ciIdx >= 0 && (!ci || ci.startsWith("-") || !/^[A-Za-z0-9._-]+\.ya?ml$/.test(ci))) {
  console.error("[sync-mirror] 非法 --ci 参数(仅允许明确传入不含路径的 workflow 文件名,如 checks.yml): " + String(ci ?? ""));
  process.exit(2);
}

const normRemote = (p) => {
  const s = String(p ?? "").replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "");
  if (s.split("/").includes("..")) {
    throw new Error("禁止包含 .. 路径穿越段: " + s);
  }
  return s;
};
let files;
try {
  files = JSON.parse(readFileSync(manifest, "utf8")).map((f) => ({
    ...f,
    remote: normRemote(f?.remote),
  }));
} catch (e) {
  console.error("[sync-mirror] 护栏拦截，已中止同步: " + String(e?.message || e));
  process.exit(1);
}

// 同步前硬护栏，从源头杜绝误推日志/备份/敏感运行态产物与误删受保护 CI 用例
const FORBIDDEN_PUSH_RE = /(?:^|\/)(?:_logs|state)\/|\.bak(?:\.|$)|\.(?:log|zstd|tmp|lock)$|(?:^|\/)\.env(?:\.[^/]+)?$/i;
const PROTECTED_CASE_RE = /^01-DSH插件\/dsh-toolbox\/test\/[^/]+\.cases\.mjs$/;
const guardErrors = [];
for (const f of files) {
  if (!f.remote) {
    guardErrors.push("存在空的 remote 路径");
    continue;
  }
  if (!f.delete && FORBIDDEN_PUSH_RE.test(f.remote)) {
    guardErrors.push("禁止推送/修改日志、备份或敏感运行态路径: " + f.remote);
  }
  if (f.delete && PROTECTED_CASE_RE.test(f.remote) && !allowProtected) {
    guardErrors.push("禁止删除受保护 CI 用例(如需强制删除请传入 --allow-protected): " + f.remote);
  }
}
if (guardErrors.length) {
  console.error("[sync-mirror] 护栏拦截，已中止同步:");
  for (const err of guardErrors) console.error("  - " + err);
  process.exit(1);
}

const gh = (args, payload) => execFileSync("gh", args, { input: payload ? JSON.stringify(payload) : undefined, encoding: "utf8", timeout: 30000, windowsHide: true }).trim();
const head = JSON.parse(gh(["api", "repos/" + repo + "/git/refs/heads/main"])).object.sha;
const baseTree = JSON.parse(gh(["api", "repos/" + repo + "/git/commits/" + head])).tree.sha;

const tree = [];
for (const f of files) {
  if (f.delete) { tree.push({ path: f.remote, mode: "100644", type: "blob", sha: null }); continue; }
  const mode = (statSync(f.local).mode & 0o111) ? "100755" : "100644";
  const b64 = readFileSync(f.local).toString("base64");
  const blob = JSON.parse(gh(["api", "--method", "POST", "repos/" + repo + "/git/blobs", "--input", "-"], { content: b64, encoding: "base64" })).sha;
  tree.push({ path: f.remote, mode, type: "blob", sha: blob });
}
const newTree = JSON.parse(gh(["api", "--method", "POST", "repos/" + repo + "/git/trees", "--input", "-"], { base_tree: baseTree, tree })).sha;
const commit = JSON.parse(gh(["api", "--method", "POST", "repos/" + repo + "/git/commits", "--input", "-"], { message, tree: newTree, parents: [head] })).sha;
JSON.parse(gh(["api", "--method", "PATCH", "repos/" + repo + "/git/refs/heads/main", "--input", "-"], { sha: commit, force: false }));

if (ci) {
  try { gh(["workflow", "run", ci, "--repo", repo, "--ref", "main"]); } catch (e) { console.error("CI 触发失败(不影响推送): " + String(e.message || e)); }
}
console.log(JSON.stringify({ repo, commit: commit.slice(0, 7), files: files.length }));
