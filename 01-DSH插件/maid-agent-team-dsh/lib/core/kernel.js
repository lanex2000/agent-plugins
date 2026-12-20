/**
 * 做什么:本包内核载体——技能注册、六段纪律、技能路由与统一 skill 工具(2026-11-23 随三包并入本包)
 * 入口:name、inject、apply、registerSkillsFrom、applyRulesOnly、applyRouter、enumerateSkills、buildPointer、findSkill、registerSkillTools、SKILL_ROOTS、RULE_GUARD_NAMES
 * 判据:node --check；apply注册数＝有效技能目录数；路由表点到的技能件数＝skills目录枚举数；check-section-owners与check-surface通过
 * 变更:2026-11-23~12-08 三包并入、findSkill 加白名单与 references 读取、精简路由并清零注入串全角句号
 * 2026-12-12(Gemini 4 Neon): 抽 bindFoldDispose 合并折叠卸载包装；合并 skill/skill_load 为统一入口 skill({name?, load?, maxLines?})；tools.register 外加 try/catch
 * 2026-12-20(Gemini 4 Neon): P2-2.4 支持 config.nativeSkillTool=true 与 router.enabled=false 避免与原生 dsh-tool-skill 冲突
 * ⚠ 踩过:10-28 CJS→ESM合并时漏inject声明 ⇒ 整件activate失败；脱离接收者调用ctx.logger.info会丢this抛TypeError
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { RULE_SECTIONS, ruleFilePath } from "../../../_shared/core/inject-sections.mjs";
import { defineTool } from "./define-tool.js";

// === 路径与顺序常量 ===
const HERE = dirname(fileURLToPath(import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const BQ = String.fromCharCode(96);
const SKILLS_DIR = join(HERE, "..", "..", "skills");
const NAME = "maid-agent-team-dsh";
const MAX_LISTED = 32;
const SIBLING_ROOT = join(HERE, "..", "..", "..");
const RULES_DIR = join(SIBLING_ROOT, "_shared", "core", "rules");

const ORDER = {
  ROUTER: -11,
  RULES: -10,
  SOP: -9,
};

/** 读frontmatter的单值/折行字段:支持YAML的>与|续行与普通多行标量 */
// === 技能解析与注册 ===
function frontField(front, key) {
  const lines = String(front ?? '').split(/\r?\n/);
  const at = lines.findIndex((l) => new RegExp('^' + key + ':\\s*').test(l));
  if (at < 0) return '';
  const first = lines[at].replace(new RegExp('^' + key + ':\\s*'), '').trim();
  const marker = /^[>|][+-]?$/.test(first);
  const literal = first.startsWith('|');
  const buf = [];
  for (let i = at + 1; i < lines.length; i += 1) {
    const l = lines[i];
    if (/^\s+\S/.test(l)) { buf.push(l.trim()); continue; }
    if (l.trim() === '') { buf.push(''); continue; }
    break;
  }
  const body = marker ? buf : [first, ...buf];
  const text = literal ? body.join('\n') : body.join(' ');
  return text.replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, literal ? '\n' : ' ').trim();
}

function parseSkillFile(raw, fallback) {
  const clean = String(raw ?? '').replace(/^\uFEFF/, '');
  const m = clean.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  const front = m ? m[1] : "";
  const content = (m ? m[2] : clean).trim();
  const name = ((front.match(/^name:\s*(.+)$/m) || [])[1] || fallback).trim();
  const description = frontField(front, 'description');
  return { name, description, content };
}

/** 统一绑定折叠兜底的幂等卸载器与降级告警，消除 applyRulesOnly / applyRouter 重复包装 */
function bindFoldDispose(ctx, folded, tag, label, logger = ctx.logger ?? console) {
  if (folded?.installed === true && typeof folded.dispose === "function") {
    if (typeof ctx.effect === "function") {
      let disposed = false;
      ctx.effect(() => () => { if (disposed) return; disposed = true; folded.dispose(); });
    } else {
      logger.warn?.("[" + tag + "] ctx.effect 不可用,热重载需宿主侧清理折叠包装");
    }
  } else if (folded?.installed !== true) {
    logger.warn?.("[" + tag + "] 折叠兜底未挂(" + (folded?.reason ?? "unknown") + "):persona折叠时" + label + "会静默消失");
  }
}

export const name = NAME;
export const inject = ['systemPrompt'];

/** 扫dir下每个技能目录并注册进ctx.get("skills")；返回成功条数 */
export function registerSkillsFrom(ctx, dir, provider = NAME, source = "core-skills") {
  const logger = ctx?.logger ?? console;
  const registry = typeof ctx?.get === "function" ? ctx.get("skills") : null;
  if (!registry || typeof registry.register !== "function") {
    logger.warn?.("[core-skills] " + provider + "：技能表不可用（ctx.get(skills) 拿不到 register）⇒ 本轮技能表为空，模型看不到任何技能：" + dir);
    return 0;
  }
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    logger.warn?.("[core-skills] " + provider + "：技能目录读不了 " + dir + "（" + (err?.message ?? err) + "）⇒ 本轮技能表为空");
    return 0;
  }
  const skipped = [];
  const failed = [];
  let ok = 0;
  let notDir = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      notDir += 1;
      continue;
    }
    const file = join(dir, entry.name, "SKILL.md");
    if (!existsSync(file)) {
      skipped.push(entry.name + "（无 SKILL.md）");
      continue;
    }
    try {
      const parsed = parseSkillFile(readFileSync(file, "utf8"), entry.name);
      if (!parsed.content) { skipped.push(entry.name + "（empty-content）"); continue; }
      if (!parsed.description) { skipped.push(entry.name + "（no-description）"); continue; }
      registry.register({
        name: parsed.name,
        description: parsed.description,
        content: parsed.content,
        path: file,
        provider,
        source,
        invocation: { modelInvocable: true, userInvocable: false },
      });
      ok += 1;
    } catch (err) {
      failed.push(entry.name + "（" + (err?.message ?? err) + "）");
    }
  }
  const parts = ["[core-skills] " + provider + " 注册：成功 " + ok + "／跳过 " + skipped.length + "／失败 " + failed.length];
  if (skipped.length) parts.push("跳过：" + skipped.slice(0, MAX_LISTED).join("、") + (skipped.length > MAX_LISTED ? "，还有 " + (skipped.length - MAX_LISTED) + " 条" : ""));
  if (failed.length) parts.push("失败：" + failed.slice(0, MAX_LISTED).join("、") + (failed.length > MAX_LISTED ? "，还有 " + (failed.length - MAX_LISTED) + " 条" : ""));
  parts.push("扫到 " + entries.length + " 项（非目录 " + notDir + "）");
  const line = parts.join("；") + "（" + dir + "）";
  if (failed.length) logger.warn?.(line); else logger.info?.(line);
  return ok;
}

// === 规则段挂载 ===
const readRules = (f) => readFileSync(ruleFilePath(f), "utf8").trimEnd();

export const RULE_GUARD_NAMES = RULE_SECTIONS.map((s) => s.name);

/** 6 段纪律 + 折叠兜底 */
export async function applyRulesOnly(ctx, config = {}) {
  const logger = ctx.logger ?? console;
  if (config.enabled === false) {
    logger.info?.("[lane-rules-dsh] config.rules.enabled=false ⇒ 6 段纪律本轮不注入（按配置关闭，非故障）");
    return 0;
  }
  const base = typeof config.order === "number" ? config.order : 0;

  for (const s of RULE_SECTIONS) {
    ctx.systemPrompt.section({ name: s.name, order: base + s.offset, text: readRules(s.file) });
  }

  const { ensureSectionsOnAssemble } = await import("../../../_shared/fold-fallback.mjs");
  const folded = ensureSectionsOnAssemble(ctx, {
    marker: "lane-rules-dsh",
    guardNames: RULE_GUARD_NAMES,
    hint: {
      name: "lane-rules:hint",
      order: base - 9,
      text: "【纪律段】写码/调试前先读 " + RULES_DIR + " 下的 code-maid.*.md 与 dev-sop.*.md 并照做（同一会话读一次即可）",
    },
  });
  bindFoldDispose(ctx, folded, "lane-rules-dsh", "纪律段", logger);
  logger.info?.("[lane-rules-dsh] 6段纪律注入完毕,order base=" + base);
  return 6;
}

// === 技能枚举与路由 ===
export const SKILL_ROOTS = [
  { provider: "maid-agent-team-dsh", dir: join(HERE, "..", "..", "skills") },
];

/** 扫技能目录 → [{ provider, dir, names }] */
export function enumerateSkills(roots = SKILL_ROOTS) {
  const out = [];
  for (const { provider, dir } of roots) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      if (e.code === "ENOENT") {
        (globalThis.console ?? console).info("[core-skills] 技能根不存在，已跳过：" + dir + "（插件未装＝正常；若该装未装请查 SIBLING_ROOT）");
        continue;
      }
      throw e;
    }
    const names = entries.filter((d) => d.isDirectory()).map((d) => d.name).sort();
    if (names.length) out.push({ provider, dir, names });
  }
  return out;
}

/** 拼路由表 */
export function buildPointer(roots = SKILL_ROOTS) {
  const groups = enumerateSkills(roots);
  const total = groups.reduce((n, g) => n + g.names.length, 0);
  const list = groups.length
    ? "· " + groups.map((g) => g.names.join("／")).join("／") + "；名字现取，不在本轮注入"
    : "· （技能目录一个都没读到：检查本包根下是否有skills/，以及SKILL_ROOTS的路径）";
  return [
    "【女仆 · 技能路由（按需自读，别凭记忆）】",
    "· 先拆任务 ⇒ maid-brief；写码与收口护栏 ⇒ code-quality ＋ dev-workflow/references/01",
    "· 工程纪律与现役坐标 ⇒ dev-workflow 首屏；细则见 references 三册（按名取，01 写码与交付／02 现役坐标与坑／lessons 坑表）",
    "· 派单／台账／复核／清点 ⇒ maid-brief／maid-ledger／maid-review／maid-inventory；重启 ⇒ maid-ab-restart",
    "· 问询拍板 ⇒ maid-ask；自造工具／脚手架 ⇒ tool-craft",
    "· 审计／缺陷排障 ⇒ audit／bug；其余未点名技能一律 skill 现取",
    "**技能清单（" + total + " 件）**：" + list,
    "读法：一次只读当前这一步要用的那件（大件 30–40 KB ✗）",
  ].join("\n");
}

/** 注入路由表 + 折叠兜底 */
export async function applyRouter(ctx, config = {}) {
  const logger = ctx.logger ?? console;
  if (config.enabled === false) {
    logger.info?.("[skill-router-dsh] config.router.enabled=false ⇒ 路由表本轮不注入（按配置关闭，非故障）");
    return "";
  }
  const order = typeof config.order === "number" ? config.order : ORDER.ROUTER;
  const text = buildPointer();
  ctx.systemPrompt.section({ name: "skill-router:map", order, text });
  logger.info?.("[skill-router-dsh] 路由表已注入：order=" + order + "｜段长 " + text.length + " 字符｜技能根 " + SKILL_ROOTS.length + " 个");

  const { ensureSectionsOnAssemble } = await import("../../../_shared/fold-fallback.mjs");
  const folded = ensureSectionsOnAssemble(ctx, {
    marker: "skill-router-dsh",
    guardNames: ["skill-router:map"],
    hint: {
      name: "skill-router:hint",
      order,
      text: "【技能路由】动手前先按需 " + BQ + "skill" + BQ + " 取对应技能件（路由表见 " + SELF + " 的 buildPointer）",
    },
  });
  bindFoldDispose(ctx, folded, "skill-router-dsh", "路由表", logger);
  return text;
}

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SKILL_REF_RE = /^([a-z0-9][a-z0-9._-]{0,63})\/references\/([\p{L}\p{N}._-]{1,128})$/u;

// === 技能查询与工具 ===
export function findSkill(name, roots = SKILL_ROOTS) {
  const raw = String(name ?? "").trim();
  if (!raw || raw.includes("..") || raw.includes("\\") || raw.includes("\0")) return null;
  const refMatch = SKILL_REF_RE.exec(raw);
  if (!refMatch && !SKILL_NAME_RE.test(raw)) return null;
  for (const { provider, dir } of roots) {
    const base = resolve(dir);
    if (!refMatch) {
      const target = resolve(base, raw, "SKILL.md");
      if (target.startsWith(base + sep) && existsSync(target)) return { provider, file: target };
      continue;
    }
    const refDir = resolve(base, refMatch[1], "references");
    if (!refDir.startsWith(base + sep) || !existsSync(refDir)) continue;
    const req = refMatch[2];
    for (const cand of [req, req.endsWith(".md") ? null : req + ".md"].filter(Boolean)) {
      const target = resolve(refDir, cand);
      if (target.startsWith(refDir + sep) && existsSync(target)) return { provider, file: target };
    }
    try {
      const hits = readdirSync(refDir).filter((f) => f.startsWith(req + "-") && /\.md$/i.test(f));
      if (hits.length === 1) {
        const target = resolve(refDir, hits[0]);
        if (target.startsWith(refDir + sep)) return { provider, file: target };
      }
    } catch { /* 可吞:目录读不了就试下一个技能根 */ }
  }
  return null;
}

/** 把统一入口 skill 注册进工具面 */
export async function registerSkillTools(ctx, logger = console) {
  const tools = typeof ctx?.get === "function" ? ctx.get("tools") : null;
  if (typeof tools?.register !== "function") {
    logger.info?.("[core-skills] 工具面不可用（ctx.get(tools).register 缺失）⇒ skill 未注册");
    return 0;
  }
  const renderText = (_args, value) => [{ type: "text", text: String(value?.text ?? "") + (value?.summary ? "\n" + String(value.summary) : "") }];

  try {
    const offSkill = tools.register(defineTool({
      name: "skill",
      description: "技能清单与正文读取统一入口：留空 name 列全部技能；给 name 默认加载 SKILL.md 或 references 正文（默认最多 300 行，可用 maxLines 钳制在 1..600）；传 load=false 时仅返绝对路径与摘要",
      parameters: {
        name: { type: "string", description: "技能名，例如 dev-workflow 或 dev-workflow/references/01；留空＝列全部" },
        load: { type: "boolean", description: "给 name 时是否读取正文，默认 true；传 false 仅返路径与摘要" },
        maxLines: { type: "number", description: "加载正文时最多返回多少行，默认 300（范围 1..600）" },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            ok: { type: "boolean", required: true },
            found: { type: "boolean", required: true },
            text: { type: "string", required: true },
            total: { type: "number" },
            file: { type: "string" },
            provider: { type: "string" },
            summary: { type: "string" },
            lines: { type: "number" },
            truncated: { type: "boolean" },
          },
        },
        render: renderText,
      },
      async execute(args) {
        const a = args && typeof args === "object" ? args : {};
        const want = String(a.name ?? "").trim();
        if (!want) {
          const groups = enumerateSkills();
          const total = groups.reduce((k, g) => k + g.names.length, 0);
          const text = groups.map((g) => g.provider + "（" + g.names.length + "）：" + g.names.join("／")).join("\n") || "（技能目录一个都没读到）";
          return { ok: true, found: true, text, total };
        }
        const hit = findSkill(want);
        if (!hit) {
          return { ok: true, found: false, text: "找不到技能：" + want + "（扫 " + SKILL_ROOTS.length + " 个技能根）", total: 0, lines: 0, truncated: false };
        }
        if (a.load === false) {
          let summary = "";
          try { summary = parseSkillFile(readFileSync(hit.file, "utf8"), want).description || ""; } catch { summary = ""; }
          return { ok: true, found: true, text: hit.file, total: 1, file: hit.file, provider: hit.provider, summary };
        }
        const rawCap = a.maxLines == null || a.maxLines === "" || typeof a.maxLines === "boolean" ? NaN : Number(a.maxLines);
        const cap = Number.isFinite(rawCap) ? Math.max(1, Math.min(600, Math.trunc(rawCap))) : 300;
        let fileText = "";
        try {
          fileText = readFileSync(hit.file, "utf8");
        } catch (e) {
          return { ok: false, found: false, text: "读取技能文件失败：" + String(e?.message ?? e), total: 0, file: hit.file, provider: hit.provider, lines: 0, truncated: false };
        }
        const lines = fileText.split("\n");
        const body = lines.slice(0, cap).join("\n");
        return { ok: true, found: true, text: body, total: 1, file: hit.file, provider: hit.provider, lines: Math.min(cap, lines.length), truncated: lines.length > cap };
      },
    }));
    if (typeof ctx.effect === "function" && typeof offSkill === "function") ctx.effect(() => offSkill);

    logger.info?.("[core-skills] 工具面已注册：skill（1 件）");
    return 1;
  } catch (e) {
    logger.warn?.("[core-skills] 工具面注册失败（skill 未注册）：" + String(e?.message ?? e));
    return 0;
  }
}

// === 内核总入口 ===
export async function apply(ctx, config = {}) {
  registerSkillsFrom(ctx, SKILLS_DIR, NAME);
  // 2026-12-20: P2-2.4 原生 dsh-tool-skill 接管 skill 工具与路由表时, 自建同名工具与 skill-router:map 关闭, 防同名冲突
  if (config.nativeSkillTool !== true) {
    await registerSkillTools(ctx, ctx.logger ?? console);
  }
  await applyRulesOnly(ctx, config.rules ?? {});
  if (config.router && config.router.enabled === false) {
    // 路由表注入关闭(由原生 skill 工具的 description 承担)
  } else {
    await applyRouter(ctx, config.router ?? {});
  }
}
