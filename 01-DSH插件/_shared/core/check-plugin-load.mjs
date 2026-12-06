#!/usr/bin/env node
/**
 * 做什么:逐插件 import() lib/index.js,用桩 ctx 调 apply,断言不 throw 且 name/inject 在
 * 入口:node check-plugin-load.mjs [--root <dir>] [--only <name>]
 * 判据:全部 PASS 且 rc=0;任一插件 apply 抛错或 name 缺失即 FAIL rc=1
 * 变更:2026-11-02 task-5 09-354 新建
 * 2026-11-28(Gemini 4 Neon): 改用 fileURLToPath 解析根目录修复非 Windows 路径截断(判据:node _shared/core/check-plugin-load.mjs)
 * ⚠ 踩过:new URL('.', import.meta.url).pathname.slice(1) 在 Linux/macOS 会截掉首斜杠导致相对路径漂移
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const argOf = (name, dflt) => {
  const eq = process.argv.find((a) => a.startsWith(name + '='));
  if (eq) return eq.slice(name.length + 1);
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
};
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(argOf('--root', path.resolve(here, '..', '..')));
const only = argOf('--only', '');

function stubCtx() {
  const noop = () => {};
  return {
    tools: { register: noop, unregister: noop },
    systemPrompt: { section: noop, remove: noop },
    on: noop,
    off: noop,
    logger: { debug: noop, info: noop, warn: noop, error: noop },
    config: {},
    services: { get: () => undefined, set: noop },
    provide: noop,
    get: () => undefined,
    set: noop,
    emit: noop,
    effect: noop,
    timeout: noop,
    interval: noop,
    setInterval: () => 0,
    clearInterval: noop,
    setTimeout: () => 0,
    clearTimeout: noop,
    middleware: noop,
    command: noop,
    router: { get: noop, post: noop },
  };
}

const dirs = fs.readdirSync(root, { withFileTypes: true })
  .filter((e) => e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.'))
  .map((e) => e.name)
  .filter((n) => fs.existsSync(path.join(root, n, 'lib', 'index.js')))
  .filter((n) => !only || n === only)
  .sort();

let fail = 0;
for (const name of dirs) {
  const entry = path.join(root, name, 'lib', 'index.js');
  try {
    const mod = await import(pathToFileURL(entry).href);
    const plug = mod.default ?? mod;
    if (!plug || typeof plug !== 'object') throw new Error('no default export object');
    if (!plug.name) throw new Error('missing name');
    if (plug.inject !== undefined && !Array.isArray(plug.inject)) throw new Error('inject not array');
    if (typeof plug.apply === 'function') await plug.apply(stubCtx());
    console.log('[plugin:smoke] PASS ' + name + ' name=' + plug.name + ' inject=' + (plug.inject ? plug.inject.length : 0));
  } catch (e) {
    fail++;
    console.log('[plugin:smoke] FAIL ' + name + ' ' + String(e && e.message ? e.message : e).slice(0, 160));
  }
}
console.log('[plugin:smoke] ' + (dirs.length - fail) + '/' + dirs.length + ' PASS');
process.exit(fail === 0 ? 0 : 1);
