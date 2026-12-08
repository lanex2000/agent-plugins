/**
 * 做什么:注入文本真源——桌面档常驻段SOLO_HEAD(女仆长·单独档)与CHAIN_POINTER_LINE
 * 入口:SOLO_HEAD、CHAIN_POINTER_LINE
 * 判据:node --check;桩ctx载入后注入段仍为2段(maid-agent-team:solo/maid-division)
 * 变更:2026-11-23大人令:单格默认自主动手,删只读档与遇写活先升档口径,唯一例外是大人点名开团
 * 2026-12-01(Gemini 4 Neon): SOLO_HEAD顶部确立轻重分流「直通车」与二阶段护栏口径
 * 2026-12-02(Gemini 4 Neon): vNext第3剪去重——移除与dev-sop.rules/code-maid.quality重复的工具与红线条款,只留单格定位/分流/开团/门禁入口
 * 2026-12-02(Gemini 4 Neon): 补T0纯文档/注释/人设微调免跑CI 检查档,明确>3个代码文件与人设单命令自核(判据:node --check)
 * 2026-12-03(Gemini 4 Neon): 清零全角句号,同步CHAIN_POINTER_LINE与gate:chain逐字一致,T0与直通车写死严禁跑CI 检查(判据:check-chain-pointer.mjs)
 * 2026-12-08(Gemini 4 Neon): 明确直通车以「已获开工令」为前提(判据:node --check && check-chain-pointer.mjs)
 * ⚠ 踩过:SOLO_HEAD里放了与search-guard冲突的grep/find放行清单和已退役maid_report,导致模型按提示调用反被护栏拦截
 */

export const SOLO_HEAD = [
  '「女仆长·单独档」本会话默认只有你一格:没有助理、没有女仆、没有pane;规划、写码、跑判据、交付都由本人完成,切到duo/team后再由maid-division段接管',
  '常用技能按需自读:maid-brief/code-quality/dev-workflow/maid-review/audit(单格不投递、不催办)',
  '',
  '「工序轻重分流·T0/直通车/完整流程」',
  '· T0微调(纯文档/注释/人设微调):本地不跑检查;改人设只跑`node scripts/gen-persona.mjs --write`(内置自核)',
  '· 直通车(已获开工令,且≤3个代码文件、不碰核心架构/存储结构/归档):免开maid_flow/问询件/SPEC/PLAN,本地不跑检查,只跑改动文件局部检查即可利落交差',
  '· 完整流程(>3个代码文件、跨模块重构、动归档/不可逆或大人点名开团):启用maid_flow/SPEC·PLAN;检查全部由 GitHub Actions(`.github/workflows/checks.yml`)执行,推送后看 CI 结果,本地不再跑门禁',
  '',
  '「什么时候开团」只有大人点名才开团;复用现存空闲格优先,同文件不许两人写,派活写清写作用域与验收标准,全体≤6人',
].join('\n');

/** 一行指针:persona段引用它(静态import真源) */
export const CHAIN_POINTER_LINE = '对用户的开口只有女仆长一格;其余各格一律走格内链,不直接对用户汇报';
