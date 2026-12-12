/**
 * 做什么：inject-sections.mjs —— 「6 段纪律」段名/顺序/文件表的单一真源(2026-10-29 task-31 抽件)
 * 入口：RULE_SECTIONS、RULE_GUARD_NAMES、ruleFilePath(relFile)、RULES_DIR
 * 判据：node --check 本文件；行为判据＝maid-agent-team-dsh/lib/core/kernel.js 注入的 6 段文本/段名/order 与 rules/*.md 一致，
 *       `maid-agent-team-dsh/scripts/check-section-owners.mjs` 通过
 * 变更：2026-10-29 新建(task-31 整理)：统一 6 段纪律表(原分散于已并入的 core-skills-dsh 与已退役的 check-rules.mjs)；现由 maid-agent-team-dsh/lib/core/kernel.js 与 scripts/check-section-owners.mjs 消费
 * ⚠ 踩过：本表**只许加不许删**(共享件铁律)；order 是相对 base 的偏移量，不是绝对 order——
 *   applyRulesOnly 里 base 由 config.order 给(默认 0)，写成绝对值会让 config.order 失效。
 */
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))

/** 6 段纪律的文件目录(唯一真源)。 */
export const RULES_DIR = join(HERE, "rules")

/**
 * 6 段纪律：段名 → 文件 → order 偏移(相对 config.order，单位＝section order，与原实现逐值相同)。
 * 顺序即注入顺序；同一 order 的段按此数组顺序入栈。
 */
export const RULE_SECTIONS = [
  { name: "code-maid:rules", file: "code-maid.rules.md", offset: -10 },
  { name: "code-maid:quality-rules", file: "code-maid.quality.md", offset: -10 },
  { name: "code-maid:testing-rules", file: "code-maid.testing.md", offset: -10 },
  { name: "dev-sop:rules", file: "dev-sop.rules.md", offset: -9 },
  { name: "dev-sop:report-rules", file: "dev-sop.report.md", offset: -9 },
  { name: "dev-sop:answer-rules", file: "dev-sop.answer.md", offset: -9 },
]

/** 段名清单(折叠兜底的 guardNames；顺序与 RULE_SECTIONS 一致)。 */
export const RULE_GUARD_NAMES = RULE_SECTIONS.map((s) => s.name)

/** 规则件绝对路径：relFile 为 RULE_SECTIONS[].file。 */
export function ruleFilePath(relFile) {
  return join(RULES_DIR, relFile)
}
