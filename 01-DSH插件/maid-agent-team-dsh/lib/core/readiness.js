/**
 * 做什么:载入前置自检——从RULE_SECTIONS与lib真实import闭包派生_shared与规则Markdown,在日志/注册/注入副作用前核齐
 * 入口:SHARED_DIR_NAME、collectSharedImports、checkReadiness
 * 判据:node --check;checkReadiness().ok=false时entry不建日志、不注册工具、不注入段;缺规则Markdown必红
 * 变更:2026-11-27(C组)建:此前入口只硬编四件_shared,规则Markdown与新增共享件漏检,且自检晚于日志副作用
 * 变更:2026-12-14: collectSharedImports的模块级/g正则IMPORT_SPEC改用matchAll克隆匹配,杜绝lastIndex跨调用残留
 * ⚠ 踩过:清单硬编会漂——共享件或规则段一加,自检仍绿;故依赖一律从源码import与RULE_SECTIONS现算,不抄第二份表
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PLUGIN_ROOT } from './paths.js';

function isSubpath(root, target) {
  if (!target) return false;
  const r = process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root);
  const t = process.platform === 'win32' ? resolve(target).toLowerCase() : resolve(target);
  const rel = relative(r, t);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

// === 共享引用常量 ===
export const SHARED_DIR_NAME = '_shared';
const IMPORT_SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/g;
const CODE_EXT = /\.(?:js|mjs|cjs)$/i;

/** 去掉注释再扫import:共享件注释里有示例import,照扫会把示例当依赖 */
// === 依赖扫描解析 ===
function stripComments(text) {
  return String(text)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** 解析相对import到真实文件:无扩展名时按js/mjs/cjs与index补齐 */
function resolveLocal(fromFile, spec) {
  const abs = resolve(dirname(fromFile), spec);
  const cands = [abs, abs + '.js', abs + '.mjs', abs + '.cjs', join(abs, 'index.js'), join(abs, 'index.mjs')];
  for (const c of cands) {
    try { if (statSync(c).isFile()) return c; } catch { /* 试下一个候选 */ }
  }
  return null;
}

/** 从入口沿本地import闭包走,含_shared件自身的传递import;收集每条_shared依赖(静态、export-from、动态import) */
export function collectSharedImports(pluginRoot = PLUGIN_ROOT) {
  const sharedRoot = join(pluginRoot, '..', SHARED_DIR_NAME);
  const libRoot = join(pluginRoot, 'lib');
  const files = new Map();
  const conflicts = [];
  const queue = [join(libRoot, 'index.js')];
  const seen = new Set();
  const sharedQueue = [];
  const seenShared = new Set();
  const record = (abs, from) => {
    const rel = relative(sharedRoot, abs);
    if (rel.startsWith('..') || rel === '') {
      conflicts.push({ rel: rel.split(sep).join('/'), abs, from, why: 'import解析到_shared之外' });
      return;
    }
    const key = rel.split(sep).join('/');
    const sources = files.get(key) ?? [];
    if (!sources.includes(from)) sources.push(from);
    files.set(key, sources);
    if (!seenShared.has(abs)) { seenShared.add(abs); sharedQueue.push(abs); }
  };
  while (queue.length || sharedQueue.length) {
    const fromLib = queue.length > 0;
    const file = fromLib ? queue.shift() : sharedQueue.shift();
    if (fromLib) {
      if (seen.has(file)) continue;
      seen.add(file);
    }
    let text = '';
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    const from = fromLib ? relative(pluginRoot, file).split(sep).join('/') : SHARED_DIR_NAME + '/' + relative(sharedRoot, file).split(sep).join('/');
    const code = stripComments(text);
    // 2026-12-14: 改用matchAll自带克隆正则,不依赖模块级/g正则的lastIndex复位(原实现已显式复位,此处彻底去状态)
    for (const m of code.matchAll(IMPORT_SPEC)) {
      const spec = m[1];
      if (!spec.startsWith('.')) continue;
      const abs = resolveLocal(file, spec);
      if (abs && isSubpath(sharedRoot, abs)) {
        record(abs, from);
      } else if (fromLib && abs && isSubpath(libRoot, abs) && CODE_EXT.test(abs)) {
        queue.push(abs);
      } else if (abs && spec.includes(SHARED_DIR_NAME + '/')) {
        conflicts.push({ rel: relative(sharedRoot, abs).split(sep).join('/'), abs, from, why: 'import解析到_shared之外' });
      } else if (!abs && spec.includes(SHARED_DIR_NAME + '/')) {
        const missing = resolve(dirname(file), spec);
        conflicts.push({ rel: relative(sharedRoot, missing).split(sep).join('/'), abs: missing, from, why: 'import无法解析' });
      }
    }
  }
  return { sharedRoot, files, conflicts, closure: [...seen].map((p) => relative(pluginRoot, p).split(sep).join('/')) };
}

/** 单件存在且非空;目录不算 */
// === 就绪度校验 ===
function fileOk(p) {
  try {
    const st = statSync(p);
    return { ok: st.isFile() && st.size > 0, bytes: st.size };
  } catch { return { ok: false, bytes: 0 }; }
}

/**
 * 前置依赖总检:共享件来自lib真实import,规则Markdown来自共享真源RULE_SECTIONS。
 * 不写盘、不建目录、不打日志,调用方据ok决定整包挂不挂。
 */
export async function checkReadiness({ pluginRoot = PLUGIN_ROOT } = {}) {
  const issues = [];
  const imports = collectSharedImports(pluginRoot);
  const sharedRoot = imports.sharedRoot;
  const shared = [];
  for (const [rel, sources] of [...imports.files.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const abs = join(sharedRoot, rel);
    const f = fileOk(abs);
    shared.push({ rel, path: abs, bytes: f.bytes, ok: f.ok, sources });
    if (!f.ok) issues.push({ kind: 'shared', rel, path: abs, why: f.bytes > 0 ? '不是非空文件' : '缺失或为空', sources });
  }
  for (const c of imports.conflicts) issues.push({ kind: 'shared-path', rel: c.rel, path: c.abs, why: c.why, sources: [c.from] });

  const tableRel = 'core/inject-sections.mjs';
  const tablePath = join(sharedRoot, ...tableRel.split('/'));
  let mod = null;
  try {
    mod = await import(pathToFileURL(tablePath).href);
  } catch (e) {
    if (!issues.some((i) => i.rel === tableRel)) {
      issues.push({ kind: 'shared-import', rel: tableRel, path: tablePath, why: String(e?.message ?? e) });
    }
  }

  const rules = [];
  const extras = [];
  if (mod) {
    if (!Array.isArray(mod.RULE_SECTIONS) || mod.RULE_SECTIONS.length === 0) {
      issues.push({ kind: 'rule-table', rel: tableRel, path: tablePath, why: 'RULE_SECTIONS 不是非空数组' });
    } else {
      const referenced = new Set();
      for (const s of mod.RULE_SECTIONS) {
        const relFile = String(s?.file ?? '');
        referenced.add(relFile);
        let abs = '';
        try {
          abs = typeof mod.ruleFilePath === 'function'
            ? mod.ruleFilePath(relFile)
            : join(sharedRoot, 'core', 'rules', relFile);
        } catch {
          abs = join(sharedRoot, 'core', 'rules', relFile);
        }
        const f = fileOk(abs);
        rules.push({ name: String(s?.name ?? ''), file: relFile, path: abs, bytes: f.bytes, ok: f.ok });
        if (!f.ok) issues.push({ kind: 'rule', name: String(s?.name ?? ''), file: relFile, path: abs, why: '规则Markdown缺失或为空' });
      }
      try {
        const dir = mod.RULES_DIR || join(sharedRoot, 'core', 'rules');
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          if (!e.isDirectory() && /\.md$/i.test(e.name) && !referenced.has(e.name)) extras.push(e.name);
        }
      } catch { /* 可吞:规则目录枚举失败;缺件已按RULE_SECTIONS逐条记红 */ }
    }
  }

  return { ok: issues.length === 0, sharedRoot, shared, rules, extras, issues };
}
