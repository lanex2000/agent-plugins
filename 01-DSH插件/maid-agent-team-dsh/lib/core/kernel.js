/**
 * 做什么:本包内核载体——技能注册、六段纪律、技能路由(2026-10-28由lane-rules-dsh/skill-router-dsh并入core-skills-dsh,2026-11-23随三包并入本包)
 * ①把<dir>/<技能>/SKILL.md注册进宿主技能表，DSH不做技能目录自动发现，必须显式register
 * ②注入6段纪律(原lane-rules-dsh)；③注入技能路由表(原skill-router-dsh)
 * 为什么合并(女仆长 2026-10-28 定稿):三件都是「往每轮注入规则/技能指针」，同一注入点、同一触发面；
 * 本件已承载skills/ 目录，留它做壳。
 * 判据:node --check；apply注册数＝有效技能目录数；路由表点到的技能件数＝skills目录枚举数；六段文本同源检查在活源`_shared`(副本内缺，见00-索引豁免)
 * 路由表点到的技能件数 === skills目录枚举数(buildPointer的total)。
 * 导出:name、inject、apply、registerSkillsFrom、applyRulesOnly、applyRouter、enumerateSkills、buildPointer、SKILL_ROOTS、
 * RULE_GUARD_NAMES
 * (inject = ["systemPrompt"] 是 2026-10-29 补的:10-28 CJS→ESM合并时漏声明，整件activate失败；
 * cordis里碰ctx.systemPrompt **必须**先在inject里声明，否则报cannot get property "systemPrompt" without inject。)
 * ⚠ 踩坑 2026-10-27:原实现三处静默return/continue且零日志 ⇒ 技能表空了没人知道(体检员原话)；现每类跳过/失败都带文件名与原因。
 * ⚠ 踩坑:parseSkillFile的正则 /^---\r?\n/ 必须同时吃LF与CRLF(技能件有CRLF的)，别把 \r? 去掉。
 * ⚠ 2026-10-28 合并注意:本件是ESM，原两件是CJS(module.exports)⇒ 逻辑照搬、形式改成import/export；
 * 配置入口从「两个插件各自的config」并成「本件config.rules / config.router」两段(见README与提交说明)。
 * 变更:2026-10-30补「变更」「⚠ 踩过」两字段；2026-11-04按插件规范S6重排头块:做什么置首行、五键各一行
 * 变更:2026-11-23三包并入maid-agent-team-dsh,本件成为内核core面的技能与注入载体
 * 变更:2026-11-24 skill工具的summary改读frontmatter description(原找「做什么」行,SKILL.md里不存在,恒空)
 * 2026-11-28(Gemini 4 Neon): findSkill加白名单与resolve边界校验并支持references按需读取,补logger可选链与fold-fallback卸载清理(判据:check-surface.mjs)
 * 2026-12-01(Gemini 4 Neon): 精简技能路由表移除6项已归档旧技能并对齐dev-workflow现役三册references(判据:check-surface.mjs)
 * 2026-12-08(Gemini 4 Neon): 技能路由引导补齐 maid-ask 与 tool-craft 并清除运行时注入串残留全角句号(判据:check-surface.mjs)
 * ⚠ 踩过:10-28 CJS→ESM合并时漏inject声明 ⇒ 整件activate失败；早先三处静默return/continue零日志，技能表空了没人知道(体检员原话)。
 * 入口:cordis插件lib/index.js；导出name/inject/apply/registerSkillsFrom/applyRulesOnly/
 * applyRouter/enumerateSkills/buildPointer/SKILL_ROOTS/RULE_GUARD_NAMES；配置config.rules/config.router。
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
// 6 段纪律表(段名/文件/order偏移)单一真源，2026-10-29 task-31 从本件与check-rules.mjs的重复里抽出
import { RULE_SECTIONS, ruleFilePath } from "../../../_shared/core/inject-sections.mjs";
import { defineTool } from "./define-tool.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const BQ = String.fromCharCode(96);   // 反引号不自写进源码：拼路由表行时用
const SKILLS_DIR = join(HERE, "..", "..", "skills");
const NAME = "maid-agent-team-dsh";
const MAX_LISTED = 32;                // count：日志里每类(跳过/失败)最多列几条，超出写「还有 N 条」
const SIBLING_ROOT = join(HERE, "..", "..", "..");
// 6 段纪律的段名/顺序/文件表**单一真源**在 _shared/core/inject-sections.mjs(2026-10-29 task-31 抽出)；
// 本件只消费。RULES_DIR仍在本件算一次，因为折叠兜底的hint文本里要拼这个绝对路径(注入文本，一个字不许动)
const RULES_DIR = join(SIBLING_ROOT, "_shared", "core", "rules");

/** section order偏移(单位＝cordis section order，相对config.order)。取值与原实现逐值相同，改它＝改注入顺序。 */
const ORDER = {
  ROUTER: -11,   // 路由表：在 code-maid(-10)之前，「去哪读」先于「具体准则」
  RULES: -10,    // code-maid 三段
  SOP: -9,       // dev-sop 三段
};

/** 读frontmatter的单值/折行字段(2026-11-26 D-2b):支持YAML的>与|续行，别把英文描述截半句。 */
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
  // 2026-11-26(D-2b):YAML普通多行标量(无>/|标记)也认——skills/audit就是这种写法。
  const body = marker ? buf : [first, ...buf];
  const text = literal ? body.join('\n') : body.join(' ');
  return text.replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, literal ? '\n' : ' ').trim();
}

function parseSkillFile(raw, fallback) {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  const front = m ? m[1] : "";
  const content = (m ? m[2] : raw).trim();
  const name = ((front.match(/^name:\s*(.+)$/m) || [])[1] || fallback).trim();
  const description = frontField(front, 'description');
  return { name, description, content };
}

export const name = NAME;

// 2026-10-29(女仆长修):cordis里碰ctx.systemPrompt **必须先在inject里声明**，否则整个插件
// activate失败，报:cannot get property "systemPrompt" without inject
// 本件一挂＝技能表＋6 段纪律注入＋路由表三样同时消失(日志只留一行 "1 entry did not activate")
// ⚠ 2026-10-28 把lane-rules/skill-router并进本件、同时CJS→ESM改写时漏掉了这一行；
// 同目录maid-agent-team-dsh与sister-mode-dsh都声明了，只有本件没有
// skills走ctx.get("skills") 的软取，不在此声明(取不到时registerSkillsFrom已按件留日志)
export const inject = ['systemPrompt'];

/** 扫dir下每个技能目录并注册进ctx.get("skills")；返回成功条数。任何取不到/读不了/坏件都留一行日志，不静默。
 *
 * source = 技能表里记的来源标签。默认core-skills(本插件自家技能)；别的插件import本函数注册自家技能时
 * 必须传自己的来源名，否则技能表里全显示成core-skills(2026-10-27 实测:maid 8 件会因此来源失真)。
 */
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
  let notDir = 0;      // count：不是目录的条目(散件)
  let noSkillMd = 0;   // count：目录里没有 SKILL.md
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      notDir += 1;
      continue;
    }
    const file = join(dir, entry.name, "SKILL.md");
    if (!existsSync(file)) {
      // 2026-10-29(task-31 杀死静默):原来这里直接continue，目录里缺SKILL.md的技能静默消失
      noSkillMd += 1;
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
  parts.push("扫到 " + entries.length + " 项（非目录 " + notDir + "）");   // 2026-10-29：静默跳过的两类也进摘要
  const line = parts.join("；") + "（" + dir + "）";
  if (failed.length) logger.warn?.(line); else logger.info?.(line);
  return ok;
}

// ── 规则注入(原lane-rules-dsh，2026-10-28 并入；段名/order/文本一字未改)──────────────
const readRules = (f) => readFileSync(ruleFilePath(f), "utf8").trimEnd();

/** 折叠兜底的guardNames:段名清单取自共享表(顺序＝注入顺序，与原硬编码数组逐项相同)。 */
export const RULE_GUARD_NAMES = RULE_SECTIONS.map((s) => s.name);

/** 6 段纪律 + 折叠兜底。config.enabled === false可单独关；config.order默认 0(原lane-rules同)。 */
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
      // 2026-12-08(Gemini 4 Neon): 清除注入 hint 里的残留全角句号
      text: "【纪律段】写码/调试前先读 " + RULES_DIR + " 下的 code-maid.*.md 与 dev-sop.*.md 并照做（同一会话读一次即可）",
    },
  });
  if (folded?.installed === true && typeof folded.dispose === "function") {
    if (typeof ctx.effect === "function") {
      // 2026-12-01(Gemini 4 Neon):热重载时幂等注销折叠包装防叠层
      let disposed = false;
      ctx.effect(() => () => { if (disposed) return; disposed = true; folded.dispose(); });
    } else {
      logger.warn?.("[lane-rules-dsh] ctx.effect 不可用,热重载需宿主侧清理折叠包装");
    }
  }
  if (folded?.installed !== true) {
    logger.warn?.("[lane-rules-dsh] 折叠兜底未挂(" + (folded?.reason ?? "unknown") + "):persona折叠时纪律段会静默消失");
  }
  logger.info?.("[lane-rules-dsh] 6段纪律注入完毕,order base=" + base);
  return 6;
}

// ── 技能路由(原skill-router-dsh，2026-10-28 并入；路由正文与枚举逻辑一字未改)────────────
/** 三个技能根(同一生态里所有装SKILL.md的插件)。加插件就往这里加一行。 */
export const SKILL_ROOTS = [
  // 2026-11-23合并:技能全在本包skills/，不再扫兄弟包
  { provider: "maid-agent-team-dsh", dir: join(HERE, "..", "..", "skills") },
  // ⚠ 2026-11-01(执行-3 L727):原第三根指rea-dsh/skills，但该插件目录与注册表都没有它
  // 每次注入都打一条「技能根不存在」噪音，且路由文案把它当已装件 ⇒ 先删，装回来再加一行
];

/** 扫技能目录 → [{ provider, dir, names }](只列有件的那几根)。
 * ⚠ 目录不存在＝该插件没装，属正常环境差异(ENOENT跳过)；其它读错误(权限等)照抛，不许静默。 */
export function enumerateSkills(roots = SKILL_ROOTS) {
  const out = [];
  for (const { provider, dir } of roots) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      // 可吞:只有ENOENT(该技能根不存在)跳过；其余错误**原样重抛** —— 这是按目录存在性分流，不是吞
      // 2026-10-29(task-31 杀死静默):跳过也要留痕——原实现这里零日志，插件没装/路径写错都看不出来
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

/** 拼路由表:**规则段**人工写(谁在什么时机读哪件)，**清单段**由目录枚举生成。 */
export function buildPointer(roots = SKILL_ROOTS) {
  const groups = enumerateSkills(roots);
  const total = groups.reduce((n, g) => n + g.names.length, 0);
  const list = groups.length
    ? "· " + groups.map((g) => g.names.join("／")).join("／") + "；名字现取，不在本轮注入"
    : "· （技能目录一个都没读到：检查本包根下是否有skills/，以及SKILL_ROOTS的路径）";
  // 2026-12-08(Gemini 4 Neon): 补齐 maid-ask 与 tool-craft 路由引导并清除残留全角句号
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

/** 注入路由表 + 折叠兜底。config.enabled === false可单独关；order默认 -11(原skill-router同)。 */
export async function applyRouter(ctx, config = {}) {
  if (config.enabled === false) {
    (ctx.logger ?? console).info?.("[skill-router-dsh] config.router.enabled=false ⇒ 路由表本轮不注入（按配置关闭，非故障）");
    return "";
  }
  // 默认 -11(ORDER.ROUTER):在code-maid(-10)**之前**，让「去哪读」先于「具体准则」出现
  const order = typeof config.order === "number" ? config.order : ORDER.ROUTER;
  const text = buildPointer();
  ctx.systemPrompt.section({ name: "skill-router:map", order, text });
  (ctx.logger ?? console).info?.("[skill-router-dsh] 路由表已注入：段长 " + text.length + " 字符｜技能根 " + SKILL_ROOTS.length + " 个");
  // 2026-10-22 修:把logger.info取出来单独调用会丢this —— cordis的LoggerService
  // 是getter/computed，脱离接收者调用直接抛TypeError: this is not a function，整条loader entry因此不激活
  if (typeof ctx.logger?.info === "function") {
    ctx.logger.info("[skill-router-dsh] pointer injected at order " + order);
  }

  // 折叠兜底(2026-10-07 · 块4 批):本段此前**无兜底** —— complete persona折叠时路由表静默消失
  // (而它正是「别凭记忆」的那张表 ✗)。走公共helper _shared/fold-fallback.mjs
  const { ensureSectionsOnAssemble } = await import("../../../_shared/fold-fallback.mjs");
  const folded = ensureSectionsOnAssemble(ctx, {
    marker: "skill-router-dsh",
    guardNames: ["skill-router:map"],
    hint: {
      name: "skill-router:hint",
      order,
      // 2026-12-08(Gemini 4 Neon): 清除注入 hint 里的残留全角句号
      text: "【技能路由】动手前先按需 " + BQ + "skill" + BQ + " / " + BQ + "skill_load" + BQ + " 取对应技能件（路由表见 " + SELF + " 的 buildPointer）",
    },
  });
  if (folded?.installed === true && typeof folded.dispose === "function") {
    if (typeof ctx.effect === "function") {
      // 2026-12-01(Gemini 4 Neon):热重载时幂等注销折叠包装防叠层
      let disposed = false;
      ctx.effect(() => () => { if (disposed) return; disposed = true; folded.dispose(); });
    } else {
      ctx.logger?.warn?.("[skill-router-dsh] ctx.effect 不可用,热重载需宿主侧清理折叠包装");
    }
  }
  if (folded?.installed !== true && typeof ctx.logger?.warn === "function") {
    ctx.logger.warn("[skill-router-dsh] 折叠兜底未挂（" + (folded?.reason ?? "unknown") + "）：persona 折叠时路由表会静默消失");
  }
  return text;
}

/** 工具工厂取自core/define-tool.js(同一份三级解析，别在这儿再写一版) */
/** 按名找技能件:返回 { provider, file } 或null(找不到由调用方报原因，不静默)。 */
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
// 2026-11-30(修):细则件是中文名(01-流程与体例.md),原来只放行ASCII ⇒ 路由表点到的六册全读不到
const SKILL_REF_RE = /^([a-z0-9][a-z0-9._-]{0,63})\/references\/([\p{L}\p{N}._-]{1,128})$/u;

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
    // 2026-11-30(修):路由表宣传的短前缀(如 01)与省.md写法要真能解析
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

/** 2026-11-01(13-442):把skill/skill_load注册进工具面。
 *
 * 为什么要有:路由表只用自然语言要求「按需skill」，模型没有可调的工具就没法真去取件，
 * 只能凭记忆写 —— 本仓反复踩过的假绿来源。注册后skill给路径、skill_load给正文。
 * ⚠ 守卫放在「宿主没有tools能力」这一层:DSH headless档可能不挂tools，这属环境差异不是错误。
 */
export async function registerSkillTools(ctx, logger = console) {
  // 2026-11-03 修(启用失败排障):原来直接摸ctx.tools —— cordis里没在inject声明就取服务会抛
  // cannot get property "tools" without inject，整个插件activate失败
  // ⇒ 技能表＋6 段纪律＋路由表三样一起消失，日志只留一行 "1 entry did not activate"
  // 工具面按「软取」处理:ctx.get('tools') 不算注入依赖，取不到就只少两个工具，其余照装
  const tools = typeof ctx?.get === "function" ? ctx.get("tools") : null;
  if (typeof tools?.register !== "function") {
    logger.info?.("[core-skills] 工具面不可用（ctx.get(tools).register 缺失）⇒ skill／skill_load 未注册");
    return 0;
  }
  let n = 0;

  // 2026-11-03 修(第二次启用失败):宿主tools.register对每个工具**强制**要output
  // { schema, render, presentationMeta? }，缺了抛TypeError: tool "skill" must declare output
  // 两个工具的输出统一成「ok/found/text必有，其余按需」，render只吐一段文本
  // 2026-11-30(修):skill的summary要拼进渲染文本,原来只吐路径,摘要写了没人看
  const renderText = (_args, value) => [{ type: "text", text: String(value?.text ?? "") + (value?.summary ? "\n" + String(value.summary) : "") }];

  tools.register(defineTool({
    name: "skill",
    // 2026-12-08(Gemini 4 Neon): 清除工具描述里的残留全角句号
    description: "列出全部技能（按插件分组）；给 name 则返回该技能的 SKILL.md 绝对路径与首行说明",
    // 2026-11-26(D-1补·P1):defineTool的parameters要「参数名→值schema」扁平表，不是JSON Schema；
    //   真机日志JsonSchemaError: parameters.type must be a value schema object(原写法每次载入都抛)。
    parameters: { name: { type: "string", description: "技能名，例如 code-quality；留空＝列全部" } },
    output: {
      // 2026-11-26(D-1补·P1):output.schema也走同一套value schema DSL——required写在属性里，不写顶层数组。
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean", required: true },
          found: { type: "boolean", required: true },
          text: { type: "string", required: true },
          total: { type: "number", required: true },
          file: { type: "string" },
          provider: { type: "string" },
          summary: { type: "string" },
        },
      },
      render: renderText,
    },
    async execute(args = {}) {
      const want = String(args.name ?? "").trim();
      if (!want) {
        const groups = enumerateSkills();
        const total = groups.reduce((k, g) => k + g.names.length, 0);
        const text = groups.map((g) => g.provider + "（" + g.names.length + "）：" + g.names.join("／")).join("\n") || "（技能目录一个都没读到）";
        return { ok: true, found: true, text, total };
      }
      const hit = findSkill(want);
      if (!hit) return { ok: true, found: false, text: "找不到技能：" + want + "（扫 " + SKILL_ROOTS.length + " 个技能根）", total: 0 };
      // 2026-11-24:原来找「做什么」行取摘要,可SKILL.md是frontmatter格式,这行永远不存在 ⇒ 摘要恒空;改读frontmatter的description
      let summary = "";
      try { summary = parseSkillFile(readFileSync(hit.file, "utf8"), want).description || ""; } catch { summary = ""; }
      return { ok: true, found: true, text: hit.file, total: 1, file: hit.file, provider: hit.provider, summary };
    },
  }));
  n += 1;

  tools.register(defineTool({
    name: "skill_load",
    // 2026-12-08(Gemini 4 Neon): 清除工具描述里的残留全角句号
    description: "读某技能的 SKILL.md 正文（默认最多 400 行，防大件吃满上下文）",
    // 同skill:扁平参数表；必填写在属性里(required:true)，不是外层required数组。
    parameters: {
      name: { type: "string", description: "技能名，例如 dev-workflow", required: true },
      maxLines: { type: "number", description: "最多返回多少行，默认 400" },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean", required: true },
          found: { type: "boolean", required: true },
          text: { type: "string", required: true },
          file: { type: "string" },
          lines: { type: "number", required: true },
          truncated: { type: "boolean", required: true },
        },
      },
      render: renderText,
    },
    async execute(args = {}) {
      const want = String(args.name ?? "").trim();
      const hit = findSkill(want);
      if (!hit) return { ok: true, found: false, text: "找不到技能：" + want, lines: 0, truncated: false };
      const cap = Number.isFinite(Number(args.maxLines)) && Number(args.maxLines) > 0 ? Number(args.maxLines) : 400;
      const lines = readFileSync(hit.file, "utf8").split("\n");
      const body = lines.slice(0, cap).join("\n");
      return { ok: true, found: true, text: body, file: hit.file, lines: Math.min(cap, lines.length), truncated: lines.length > cap };
    },
  }));
  n += 1;

  logger.info?.("[core-skills] 工具面已注册：skill／skill_load（" + n + " 件）");
  return n;
}

export async function apply(ctx, config = {}) {
  // ⚠ 返回值必须留空:Cordis会拿apply的返回值当effect校验，
  // 返回数字/对象都不合法，插件直接报TypeError: Invalid effect(2026-10-31 实测)
  registerSkillsFrom(ctx, SKILLS_DIR, NAME);
  await registerSkillTools(ctx, ctx.logger ?? console);
  await applyRulesOnly(ctx, config.rules ?? {});
  await applyRouter(ctx, config.router ?? {});
}
