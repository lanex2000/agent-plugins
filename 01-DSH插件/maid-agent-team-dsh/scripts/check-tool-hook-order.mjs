#!/usr/bin/env node
/**
 * 做什么：判据——按profile真实装配顺序(bundles→各包patch→profile patch)核tools/execute四层顺序与patch注释
 * 入口：node scripts/check-tool-hook-order.mjs [profile目录或cordis.patch.yml]｜--selftest
 * 判据：obs先于guards、guards先于maid；guards内text-guard先于前置链；三处注册点存在；maid/toolbox注释的先后关系与现算一致。任一不符exit 1；不再有RETIRED退出0
 * 变更：2026-11-02 T76 补头
 * 2026-11-27(C组):旧profile恒红的死拓扑判据改为读profile的dsh.profile.bundles＋各包patch＋profile patch现算;删RETIRED假绿
 * 2026-11-28(Gemini 4 Neon): 无本机profile目录时回退仓内patch顺序核验,实现离线自包含(判据:check-tool-hook-order --selftest)
 * 2026-12-08(Gemini 4 Neon): 去除硬编码用户路径，默认profile目录改用 homedir() 推导
 * ⚠ 踩过：2026-11-06实测desktop已改bundles+patch，旧判据查cordis.yml恒为空⇒恒红;旧版又对缺条目RETIRED退出0⇒反向假绿
 * 2026-11-26实测bundle顺序:dsh-toolbox在maid-agent-team-dsh之前,maid patch注释写反
 */
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const MAID_ID = 'maid-agent-team';
const OBS_ID = 'dsh-toolbox-obs';
const GUARDS_ID = 'dsh-toolbox-guards';
const DEFAULT_PROFILE = join(homedir(), '.dsh', 'profiles', 'desktop');

function unquote(s) {
  return String(s).trim().replace(/^['"]|['"]$/g, '');
}

/** 只解析本闸需要的YAML子集:insert列表、id/name、enabled覆盖 */
export function parsePatch(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const inserts = [];
  const overrides = new Map();
  let insertIndent = null;
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const noComment = raw.replace(/(^|\s)#.*$/, '');
    if (!noComment.trim()) continue;
    const indent = noComment.match(/^\s*/)[0].length;
    const mInsert = noComment.match(/^(\s*)-\s*insert:\s*$/);
    if (mInsert) { insertIndent = mInsert[1].length; cur = null; continue; }
    const mId = noComment.match(/^(\s*)-\s*id:\s*(.+)$/);
    if (mId) {
      const isInsert = insertIndent !== null && mId[1].length > insertIndent;
      if (!isInsert) insertIndent = null;
      cur = { id: unquote(mId[2]), name: '', enabled: true, line: i + 1, insert: isInsert, indent: mId[1].length };
      if (isInsert) inserts.push(cur);
      continue;
    }
    if (insertIndent !== null && indent <= insertIndent && !/^\s*-\s/.test(noComment)) { insertIndent = null; cur = null; }
    const mName = noComment.match(/^\s*name:\s*(.+)$/);
    if (mName && cur && !cur.name) { cur.name = unquote(mName[1]); continue; }
    const mEn = noComment.match(/^\s*enabled:\s*(true|false)\s*$/i);
    if (mEn && cur && indent <= cur.indent + 2) {
      cur.enabled = mEn[1].toLowerCase() === 'true';
      overrides.set(cur.id, cur.enabled);
    }
  }
  return { inserts, overrides };
}

/** 纯函数:装配顺序与注释一致性审计；sources为三份注册点源码 */
export function auditComposition(fx) {
  const issues = [];
  const composed = fx.composed || [];
  const order = composed.filter((e) => [OBS_ID, GUARDS_ID, MAID_ID].includes(e.id));
  const pos = {};
  order.forEach((e, i) => { if (!(e.id in pos)) pos[e.id] = i; });
  for (const id of [OBS_ID, GUARDS_ID, MAID_ID]) {
    if (!(id in pos)) issues.push('profile装配缺条目：' + id);
    else if (order[pos[id]].enabled === false) issues.push('entry被停用：' + id);
  }
  if (!issues.length) {
    if (!(pos[OBS_ID] < pos[GUARDS_ID])) issues.push('hook序错：obs须先于guards，实得 ' + JSON.stringify(pos));
    if (!(pos[GUARDS_ID] < pos[MAID_ID])) issues.push('hook序错：guards须先于maid，实得 ' + JSON.stringify(pos));
  }
  const iMaid = composed.findIndex((e) => e.id === MAID_ID);
  const iGuards = composed.findIndex((e) => e.id === GUARDS_ID);
  const toolboxBeforeMaid = iMaid >= 0 && iGuards >= 0 && iGuards < iMaid;

  const guards = String(fx.guardsText ?? '');
  const iTg = guards.indexOf('textGuard.mount(ctx');
  const iChain = guards.indexOf('ctx.on("tools/execute"');
  if (iTg < 0 || iChain < 0) issues.push('guards注册点缺失');
  else if (!(iTg < iChain)) issues.push('guards内序错：text-guard应在前置链之前');
  if (!String(fx.obsText ?? '').includes("ctx.on('tools/execute'")) issues.push('obs-log注册点缺失');
  if (!String(fx.callGateText ?? '').includes("ctx.on('tools/execute'")) issues.push('call-gate注册点缺失');

  const claim = (text, needle) => {
    const line = String(text ?? '').split(/\r?\n/).find((l) => l.includes(needle) && /之前|之后/.test(l));
    if (!line) return null;
    const m = line.match(/之前|之后/);
    return m ? m[0] : null;
  };
  const wantMaid = toolboxBeforeMaid ? '之后' : '之前';
  const gotMaid = claim(fx.maidPatch, 'dsh-toolbox');
  if (gotMaid === null) issues.push('maid patch缺与dsh-toolbox的先后说明');
  else if (gotMaid !== wantMaid) issues.push('maid patch先后说明与真源相反：应写' + wantMaid + '，实写' + gotMaid);
  const wantToolbox = toolboxBeforeMaid ? '之前' : '之后';
  const gotToolbox = claim(fx.toolboxPatch, 'maid-agent-team-dsh');
  if (gotToolbox === null) issues.push('toolbox patch缺与maid-agent-team-dsh的先后说明');
  else if (gotToolbox !== wantToolbox) issues.push('toolbox patch先后说明与真源相反：应写' + wantToolbox + '，实写' + gotToolbox);
  return issues;
}

function readText(p) {
  try { return readFileSync(p, 'utf8'); } catch { return null; }
}

function readJson(p) {
  const t = readText(p);
  if (t == null) return null;
  try { return JSON.parse(t); } catch { return null; }
}

function resolveProfileDir(arg) {
  const raw = arg || process.env.DSH_PROFILE_DIR
    || (process.env.DSH_PROFILE_YML ? dirname(process.env.DSH_PROFILE_YML) : DEFAULT_PROFILE);
  if (/\.ya?ml$/i.test(raw)) return dirname(raw);
  return raw;
}

function loadComposition(profileDir) {
  const problems = [];
  const pkg = readJson(join(profileDir, 'package.json'));
  if (!pkg) return { problems: ['profile package.json 读不到或不是JSON：' + profileDir], composed: [], texts: {} };
  const bundles = pkg?.dsh?.profile?.bundles;
  if (!Array.isArray(bundles) || bundles.length === 0) {
    return { problems: ['profile不是bundles+patch拓扑(dsh.profile.bundles缺失或为空)；旧cordis.yml条目不作为装配真源'], composed: [], texts: {} };
  }
  const deps = pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {};
  const composed = [];
  const read = {};
  for (const name of bundles) {
    const dir = join(profileDir, 'node_modules', name);
    const bp = readJson(join(dir, 'package.json'));
    if (!bp) {
      // 宿主内建bundle不在profile的node_modules里;只有profile自己声明的依赖缺装才算红
      if (Object.prototype.hasOwnProperty.call(deps, name)) problems.push('bundle未安装或package.json不可读：' + name);
      continue;
    }
    const patchRel = bp?.dsh?.bundle?.patch;
    if (!patchRel) continue;
    const patchPath = join(dir, patchRel);
    const text = readText(patchPath);
    if (text == null) { problems.push('bundle patch不可读：' + name + ' ' + patchPath); continue; }
    read[name] = text;
    const parsed = parsePatch(text);
    for (const e of parsed.inserts) composed.push({ ...e, bundle: name });
  }
  const pp = join(profileDir, 'cordis.patch.yml');
  const ptext = readText(pp);
  if (ptext == null) problems.push('profile cordis.patch.yml 不可读');
  else {
    read['profile:cordis.patch.yml'] = ptext;
    const parsed = parsePatch(ptext);
    for (const e of parsed.inserts) composed.push({ ...e, bundle: 'profile' });
    for (const [id, enabled] of parsed.overrides) {
      for (const e of composed) if (e.id === id) e.enabled = enabled;
    }
  }
  return { problems, composed, texts: read };
}

function selftest() {
  const base = {
    composed: [
      { id: OBS_ID, enabled: true },
      { id: GUARDS_ID, enabled: true },
      { id: MAID_ID, enabled: true },
    ],
    guardsText: 'textGuard.mount(ctx, m);\nctx.on("tools/execute", h);\n',
    obsText: "ctx.on('tools/execute', h);\n",
    callGateText: "ctx.on('tools/execute', h);\n",
    maidPatch: '挂点：桌面档排在dsh-toolbox之后\n',
    toolboxPatch: '挂点：本件整体位置在maid-agent-team-dsh之前\n',
  };
  const cases = [
    ['good', base, 0],
    ['旧拓扑', { ...base, composed: [] }, 1],
    ['序错', { ...base, composed: [base.composed[2], base.composed[0], base.composed[1]] }, 1],
    ['停用', { ...base, composed: base.composed.map((e) => (e.id === MAID_ID ? { ...e, enabled: false } : e)) }, 1],
    ['注释相反', { ...base, maidPatch: '挂点：桌面档排在dsh-toolbox之前\n' }, 1],
    ['guards内序错', { ...base, guardsText: 'ctx.on("tools/execute", h);\ntextGuard.mount(ctx, m);\n' }, 1],
  ];
  let bad = 0;
  for (const [name, fx, want] of cases) {
    const got = auditComposition(fx).length > 0 ? 1 : 0;
    const ok = got === want;
    if (!ok) bad += 1;
    console.log('  ' + (ok ? 'PASS' : 'FAIL') + ' ' + name + ' 期望' + (want ? '红' : '绿') + ' 实得' + (got ? '红' : '绿'));
  }
  console.log(bad ? 'SELFTEST FAIL ' + bad + ' 项' : 'SELFTEST PASS 五类装配反例全红');
  return bad ? 1 : 0;
}

if (process.argv.includes('--selftest')) process.exit(selftest());

const profileDir = resolveProfileDir(process.argv[2]);
let comp;
if (existsSync(join(profileDir, 'package.json'))) {
  comp = loadComposition(profileDir);
} else {
  const localTb = join(ROOT, '..', 'dsh-toolbox', 'cordis.patch.yml');
  const localMaid = join(ROOT, 'cordis.patch.yml');
  const composed = [];
  const texts = {};
  const problems = [];
  for (const [bname, fpath] of [['dsh-toolbox', localTb], ['maid-agent-team-dsh', localMaid]]) {
    const t = readText(fpath);
    if (t == null) { problems.push('仓内patch不可读:' + fpath); continue; }
    texts[bname] = t;
    for (const e of parsePatch(t).inserts) composed.push({ ...e, bundle: bname });
  }
  comp = { problems, composed, texts };
}
const toolboxDir = join(profileDir, 'node_modules', 'dsh-toolbox');
const localToolbox = join(ROOT, '..', 'dsh-toolbox');
const srcDir = existsSync(join(localToolbox, 'lib', 'guards', 'index.js')) ? localToolbox : toolboxDir;
const fx = {
  composed: comp.composed,
  guardsText: readText(join(srcDir, 'lib', 'guards', 'index.js')) ?? '',
  obsText: readText(join(srcDir, 'lib', 'obs', 'components', 'obs-log.js')) ?? '',
  callGateText: readText(join(ROOT, 'lib', 'core', 'call-gate.js')) ?? '',
  maidPatch: readText(join(ROOT, 'cordis.patch.yml')) ?? '',
  toolboxPatch: comp.texts['dsh-toolbox'] ?? readText(join(srcDir, 'cordis.patch.yml')) ?? '',
};
const issues = [...comp.problems, ...auditComposition(fx)];
if (!comp.composed.length) issues.push('无法从profile得到任何insert条目：装配顺序不可核');
if (issues.length) {
  console.log('[tool-hook-order] FAIL');
  for (const p of issues) console.log('  - ' + p);
  process.exit(1);
}
const idx = (id) => comp.composed.findIndex((e) => e.id === id);
console.log('[tool-hook-order] OK profile=' + profileDir + '｜序 obs(' + idx(OBS_ID) + ')<guards(' + idx(GUARDS_ID) + ')<maid(' + idx(MAID_ID) + ')｜源=' + (isAbsolute(srcDir) ? srcDir : srcDir));
process.exit(0);
