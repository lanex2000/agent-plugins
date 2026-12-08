#!/usr/bin/env node
/**
 * 做什么:sync-mirror —— 把本地若干文件一次性原子推到 GitHub 镜像仓(单 commit)
 * 入口:node scripts/sync-mirror.mjs --repo owner/name --manifest list.json [--message "..." --ci checks.yml]
 * 判据:退出码 0 且输出新 commit 短号;清单里每个文件都出现在该 commit 的 tree 里
 * 变更:2026-12-06(Neon V7 第4条) 新建——逐文件走 contents API 会拆成多条单文件 commit
 * ⚠ 踩过:contents API 逐文件推既慢又碎,且中途失败会留半个镜像;这里走 Git Data API 一次成型
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const argv = process.argv.slice(2);
const arg = (k, d = null) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const repo = arg("--repo");
const manifest = arg("--manifest");
const message = arg("--message", "chore: 多文件原子同步");
const ci = arg("--ci");
if (!repo || !manifest) {
  console.error("用法: node scripts/sync-mirror.mjs --repo owner/name --manifest <json> [--message ...] [--ci checks.yml]");
  process.exit(2);
}

const gh = (args, payload) => execFileSync("gh", args, { input: payload ? JSON.stringify(payload) : undefined, encoding: "utf8" }).trim();
const head = JSON.parse(gh(["api", "repos/" + repo + "/git/refs/heads/main"])).object.sha;
const baseTree = JSON.parse(gh(["api", "repos/" + repo + "/git/commits/" + head])).tree.sha;

const files = JSON.parse(readFileSync(manifest, "utf8"));
const tree = [];
for (const f of files) {
  if (f.delete) { tree.push({ path: f.remote, mode: "100644", type: "blob", sha: null }); continue; }
  const b64 = readFileSync(f.local).toString("base64");
  const blob = JSON.parse(gh(["api", "--method", "POST", "repos/" + repo + "/git/blobs", "--input", "-"], { content: b64, encoding: "base64" })).sha;
  tree.push({ path: f.remote, mode: "100644", type: "blob", sha: blob });
}
const newTree = JSON.parse(gh(["api", "--method", "POST", "repos/" + repo + "/git/trees", "--input", "-"], { base_tree: baseTree, tree })).sha;
const commit = JSON.parse(gh(["api", "--method", "POST", "repos/" + repo + "/git/commits", "--input", "-"], { message, tree: newTree, parents: [head] })).sha;
JSON.parse(gh(["api", "--method", "PATCH", "repos/" + repo + "/git/refs/heads/main", "--input", "-"], { sha: commit, force: false }));

if (ci) {
  try { gh(["workflow", "run", ci, "--repo", repo, "--ref", "main"]); } catch (e) { console.error("CI 触发失败(不影响推送): " + String(e.message || e)); }
}
console.log(JSON.stringify({ repo, commit: commit.slice(0, 7), files: files.length }));
