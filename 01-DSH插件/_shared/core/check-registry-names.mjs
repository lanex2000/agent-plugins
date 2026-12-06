#!/usr/bin/env node
/**
 * 做什么：注册表 ↔ 盘上插件目录的归一判据——按 package.json.name 对齐，而不是按目录名
 * 入口：node _shared/core/check-registry-names.mjs [--verbose]
 * 判据：①注册表每条 path 存在且 package.json.name === 条目 name（不等即 FAIL）；
 *       ②盘上有 package.json 的插件目录除 EXEMPT 外都必须出现在注册表（漏注册即 FAIL）；
 *       ③盘上 profile 配置的 bundles 与注册表 profiles[].bundles 逐条比，缺一条即 FAIL（06-212）
 *       ④反证：把任意一条 name 改掉 → 必 FAIL；改回 → PASS
 * 变更：2026-11-01 建（执行-2 08-281 复裁自决）：T16 原判据按目录名比，sister-mode-dsh 的包名是
 *   @deepseek-harness-tui/sister-mode ⇒ 恒红；改成按 package.json.name 归一再比
 * 变更：2026-11-01（task-37 06-212）加第③条：bundles 以注册表为真源，盘上 profile 配置逐条对
 * ⚠ 踩过：bmpt-preset 有 package.json 但是 profile 预设不是插件（不进注册表），必须显式豁免，
 *   否则判据会一直报「漏注册」；_shared 的包名是 dsh-plugins-shared-tools，同样靠归一才比得上
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = 'E:/Dev/DSH-Plugins';
const REG = JSON.parse(readFileSync(join(ROOT, '_registry', '注册表.json'), 'utf8'));
const EXEMPT = new Set(['bmpt-preset']);
const VERBOSE = process.argv.includes('--verbose');
const fail = [];

const entries = REG.plugins || [];
const registered = new Set();
for (const e of entries) {
  const dir = String(e.path || '').replace(/\\/g, '/');
  if (!dir || !existsSync(join(dir, 'package.json'))) {
    fail.push(e.name + '：path 不存在或缺 package.json（' + e.path + '）');
    continue;
  }
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  if (pkg.name !== e.name) fail.push(e.name + '：注册表名 ≠ package.json.name（' + pkg.name + '）@' + dir);
  registered.add(pkg.name);
  if (VERBOSE) console.log('[registry] ' + e.name + ' ← ' + dir);
}

const onDisk = readdirSync(ROOT, { withFileTypes: true })
  .filter((d) => d.isDirectory() && !EXEMPT.has(d.name) && existsSync(join(ROOT, d.name, 'package.json')))
  .map((d) => {
    try { return { dir: d.name, name: JSON.parse(readFileSync(join(ROOT, d.name, 'package.json'), 'utf8')).name }; }
    catch { return { dir: d.name, name: null }; }
  })
  .filter((x) => x.name);
for (const p of onDisk) if (!registered.has(p.name)) fail.push(p.dir + '：盘上有包未进注册表（' + p.name + '）');

const PROFILE_ROOT = String(REG.caliber && REG.caliber.profiles ? REG.caliber.profiles : "<USERPROFILE>/.dsh/profiles").replace(/\\/g, "/");
let profChecked = 0;
for (const p of REG.profiles || []) {
  const f = join(PROFILE_ROOT, p.name, "package.json");
  if (!existsSync(f)) continue;
  profChecked += 1;
  const live = (JSON.parse(readFileSync(f, "utf8")).dsh || {}).profile || {};
  const liveB = live.bundles || [];
  const want = p.bundles || [];
  const miss = want.filter((x) => !liveB.includes(x));
  const extra = liveB.filter((x) => !want.includes(x));
  if (miss.length || extra.length) {
    fail.push("profile " + p.name + "：注册表 " + want.length + " 条 / 盘上 " + liveB.length + " 条"
      + (extra.length ? "，注册表缺 " + extra.join(",") : "") + (miss.length ? "，盘上缺 " + miss.join(",") : ""));
  }
}

const summary = entries.length + ' 条注册 / ' + onDisk.length + ' 个盘上包 / bundles ' + (profChecked - fail.filter((x) => String(x).startsWith("profile ")).length) + '/' + profChecked + ' 档一致 / ' + fail.length + ' 问题';
console.log('[registry-names] ' + summary);
for (const f of fail) console.log('[registry-names] ✗ ' + f);
console.log((fail.length ? 'FAIL ' : 'PASS ') + summary);
process.exit(fail.length ? 1 : 0);
