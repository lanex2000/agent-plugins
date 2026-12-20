/**
 * 做什么:注入文本真源——桌面档常驻段 SOLO_HEAD(女仆长·单独档)与 CHAIN_POINTER_LINE
 * 入口:SOLO_HEAD、CHAIN_POINTER_LINE
 * 判据:node --check；check-chain-pointer.mjs；桩ctx载入后注入段仍为2段(maid-agent-team:solo/maid-division)
 * 变更:2026-11-23 单格默认自主动手；2026-12-01~08(Gemini 4 Neon): 确立轻重分流、去重工具与红线条款、清零全角句号并对齐 CHAIN_POINTER_LINE；2026-12-20: 对齐三仓本地零检查与手动批准CI
 * ⚠ 踩过:SOLO_HEAD里放了与search-guard冲突的grep/find放行清单和已退役maid_report，导致模型按提示调用反被护栏拦截
 */

export const SOLO_HEAD = [
  '「女仆长·单独档」本会话默认你一格:规划/写码/判据/交付自办,切duo/team由maid-division段接管',
  '',
  '「轻重分流」T0纯文档注释免检查;直通车(已获令,≤3代码文件、不碰核心/归档)本地零检查,推仓标「待 CI」等大人批准触发;完整流程(>3文件/跨模块/动归档/点名开团)检查走 GitHub Actions CI(须获批手动触发,禁轮询)',
  '「开团」只有大人点名才开团;复用空闲格优先,同文件不许两人写,写明作用域与验收,全体≤6人;常用技能按需skill自读',
  '',
].join('\n');

/** 一行指针:persona段引用它(静态import真源) */
export const CHAIN_POINTER_LINE = '对用户的开口只有女仆长一格;其余各格一律走格内链,不直接对用户汇报';
