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
  '「女仆长·单独档」本会话默认你一格:规划/写码/判据/交付自办,切duo/team由maid-division段接管',
  '',
  '「轻重分流」T0纯文档注释免检查;直通车(已获令,≤3代码文件、不碰核心/归档)只跑改动文件局部检查;完整流程(>3文件/跨模块/动归档/点名开团)检查走 GitHub Actions CI',
  '「开团」只有大人点名才开团;复用空闲格优先,同文件不许两人写,写明作用域与验收,全体≤6人;常用技能按需skill自读',
  '',
].join('\n');

/** 一行指针:persona段引用它(静态import真源) */
export const CHAIN_POINTER_LINE = '对用户的开口只有女仆长一格;其余各格一律走格内链,不直接对用户汇报';
