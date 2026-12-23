/**
 * 做什么:_shared/core/auq-match.mjs —— ask_user_question / maid_ask 审批与开团题面匹配单一真源
 * 入口:AUQ_NO_RE、AUQ_YES_RE、AUQ_TEAM_Q_RE、AUQ_WORK_L2_RE、AUQ_HOLD_L1_RE
 * 判据:dsh-toolbox npm run check 与 maid-agent-team-dsh 离线自测全绿
 * 变更:2026-12-23(小Neon-A): 自 call-gate.js 收敛抽出, 供 ask-lifecycle.js 与 call-gate.js 共用, 彻底消除双侧正则漂移
 */

export const AUQ_NO_RE = /(?:不同意|不要|不用|先不|暂不|不开|不批准|不确认|不通过|不可以|不允许|不准许|没同意|未同意|不开团|别开团|不想开团|暂不开团|不叫|别叫|暂不叫|不拉人|别拉人|不解锁|别解锁|别开工|不开始|别开始|不继续|别继续|不补|别补|先别|先自己|自己动手|保持单格|保持单独|保持\s*solo|算了|拒绝|(?<!可随时|随时可)取消|否决|延后|稍后|暂缓|先缓|再等等|\b(?:no|deny|reject|cancel|nope|defer|later)\b|^\s*否(?:\s|[，,。.;；]|$)|[，,。.;；]\s*否(?:\s|[，,。.;；]|$))/i;
export const AUQ_YES_RE = /(?:同意|开团|批准|确认|允许|准许|可以|叫人|叫吧|叫呗|拉人|开启小组|开启女仆|解锁|开工|开干|读稿|开始|继续|就这么办|照办|按这个|就这样|\b(?:yes|ok|approve|approved|confirm|confirmed|allow|agree|go ahead|proceed|start)\b|^\s*(?:y|好|好的|行)\s*$)/i;
export const AUQ_TEAM_YES_RE = /(?:\b(?:duo|team)\b|再补|补\s*\d*\s*(?:位|个|名)?女仆|长\s*\d+\s*\+|助理\s*\d+|女仆\s*\d+|双人小组|三人小组|四人小组|开团|进团|建团|组团)/i;
export const AUQ_TEAM_Q_RE = /(?:maid_team|maid_mode|开团|进团|建团|组团|叫人|拉人|叫女仆|唤.{0,3}女仆|拉.{0,3}女仆|女仆团|女仆组|双人小组|\bduo\b|\b(?:maid|agent)[-_ ]?team\b|\bteam[-_ ]?mode\b)/i;
export const AUQ_WORK_L2_RE = /(?:开工|上工令|解锁(?:写盘|并开工|开工|读稿)?|解除待命|解除只读|开干|standby\s*=\s*false)/i;
export const AUQ_HOLD_L1_RE = /(?:仅待命|先待命|不解除待命|别解除待命|保持待命|standby\s*=\s*true)/i;
