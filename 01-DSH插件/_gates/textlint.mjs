#!/usr/bin/env node
// scan-guard:allow 判据件：按目录做文本卫生扫描是其本职，不做找件
/**
 * textlint.mjs —— 中文文本卫生扫描(空格/全角标点/短句句号/长句)
 * 用法：node textlint.mjs [--include-code] [--json|--md] <root> [out.md]
 * 判据：node textlint.mjs --json <某目录> 输出各类计数与前3条示例
 * 变更：2026-12-02(Gemini 4 Neon):默认不扫.js/.mjs等代码注释(仅--include-code启用),doubleSpace跳过含|的Markdown表格行
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, extname } from 'node:path';
const rawArgs = process.argv.slice(2);
const includeCode = rawArgs.includes('--include-code');
const args = rawArgs.filter((a) => a !== '--include-code');
const mode = args[0] === '--md' ? 'md' : 'json';
const target = (args[0] === '--md' || args[0] === '--json') ? args[1] : args[0];
const outFile = args[0] === '--md' ? args[2] : undefined;
const BT = String.fromCharCode(96);
const CJK = '\u4e00-\u9fa5';
const SKIP = new Set(['.png','.jpg','.jpeg','.gif','.webp','.zip','.7z','.tar','.xz','.db','.zstd','.exe','.dll','.woff','.woff2','.ico','.pdf','.xlsx','.docx','.pptx']);
const CODE = new Set(['.js','.mjs','.cjs','.py','.ps1','.ts']);
const TEXT = new Set(['.md','.txt','.yml','.yaml','.json','.toml','.ini']);
// TL_SKIP_DIRS：逗号分隔的目录名，整棵跳过。文案池(pools)这类纯数据目录由调用方声明
const SKIP_DIRS = new Set(['node_modules', '.git', ...(process.env.TL_SKIP_DIRS || '').split(',').map((x) => x.trim()).filter(Boolean)]);
function walk(dir, acc, depth) {
  if (depth > 8) return acc;
  let es = [];
  try { es = readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of es) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) { walk(p, acc, depth + 1); continue; }
    const ext = extname(e.name).toLowerCase();
    if (SKIP.has(ext) || (!TEXT.has(ext) && !(includeCode && CODE.has(ext)))) continue;
    try { if (statSync(p).size > 2097152) continue; } catch { continue; }
    acc.push(p);
  }
  return acc;
}
const R = { spaceCJK: [], fullWidth: [], doubleSpace: [], periodShort: [], longSentence: [] };
const keepTerms = /(DSH TUI|DeepSeek Harness|Real-ESRGAN|Visual Studio|Windows PowerShell|FINAL FANTASY)/;
function scan(file, no, raw, isCode) {
  let t = raw;
  if (isCode) {
    if (!/^\s*(\/\/|\*|\/\*)/.test(t)) return;
    t = t.replace(/^\s*(\/\/|\*+\/?)/, '');
  }
  const noInline = t.replace(/`[^`]*`/g, 'X').replace(/\|\s*\|/g, '|X|');
  // 只查「汉字↔字母词」；数字两侧的空格放行(「14项」「2026-10-28样式」是正常写法)
  if (new RegExp('[' + CJK + ']\\s+[A-Za-z]').test(noInline) || new RegExp('[A-Za-z]\\s+[' + CJK + ']').test(noInline)) {
    if (!keepTerms.test(noInline)) R.spaceCJK.push([file, no, noInline.trim().slice(0, 80)]);
  }
  if (/[（）／]/.test(noInline)) R.fullWidth.push([file, no, noInline.trim().slice(0, 80)]);
  // Markdown表格行含|对齐空格不计doubleSpace
  if (!noInline.includes('|') && /[^\s] {2,}[^\s]/.test(noInline)) R.doubleSpace.push([file, no, noInline.trim().slice(0, 80)]);
  const s = noInline.trim();
  if (/。\s*\*\/?$/.test(t.trim()) && s.length <= 30) R.periodShort.push([file, no, s.slice(0, 80)]);
  for (const part of s.split(/[。！？；]/)) if (part.length > 96) R.longSentence.push([file, no, part.trim().slice(0, 50) + '…' + part.length]);
}
const files = [];
if (statSync(target).isFile()) {
  const ext = extname(target).toLowerCase();
  if (TEXT.has(ext) || (includeCode && CODE.has(ext))) files.push(target);
} else walk(target, files, 0);
const fence = BT + BT + BT;
for (const f of files) {
  const isCode = CODE.has(extname(f).toLowerCase());
  let text = '';
  try { text = readFileSync(f, 'utf8'); } catch { continue; }
  if (text.indexOf('\uFFFD') >= 0) continue;
  let inFence = false;
  const ls = text.split(/\r?\n/);
  for (let i = 0; i < ls.length; i++) {
    const line = ls[i];
    if (!isCode && line.trim().startsWith(fence)) { inFence = !inFence; continue; }
    if (inFence) continue;
    scan(f, i + 1, line, isCode);
  }
}
const summary = { files: files.length, spaceCJK: R.spaceCJK.length, fullWidth: R.fullWidth.length, doubleSpace: R.doubleSpace.length, periodShort: R.periodShort.length, longSentence: R.longSentence.length };
if (mode === 'md') {
  const L = ['# 文本卫生扫描', '', '| 类 | 命中 |', '| --- | --- |'];
  for (const k of Object.keys(summary)) L.push('| ' + k + ' | ' + summary[k] + ' |');
  for (const k of Object.keys(R)) {
    if (!R[k].length) continue;
    L.push('', '## ' + k, '');
    for (const row of R[k].slice(0, 40)) L.push('- ' + row[0] + ':' + row[1] + ' ' + row[2]);
  }
  writeFileSync(outFile ?? 'textlint.md', L.join('\n'), 'utf8');
  console.log(JSON.stringify(summary));
} else {
  console.log(JSON.stringify(summary, null, 1));
  for (const k of Object.keys(R)) if (R[k].length) console.log('-- ' + k + ': ' + JSON.stringify(R[k].slice(0, 3)));
}
// --strict：机械三类不为零就退出1(闸用；longSentence只报不拦)
const bad = summary.spaceCJK + summary.fullWidth + summary.doubleSpace;
if (process.env.STRICT === '1' && bad > 0) {
  console.log('[textlint] 机械三类合计 ' + bad + ' 处，闸不过');
  process.exit(1);
}