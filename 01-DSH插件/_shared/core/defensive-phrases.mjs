/**
 * 做什么: defensive-phrases.mjs —— 女仆「否定式防御表态」词表单一真源（来源 _shared/core/rules/dev-sop.answer.md 第③条）
 * 入口: DEFENSIVE_PHRASES（按长度倒序冻结数组）
 * 判据: 与 dev-sop.answer.md 第③条逐词一致；消费侧只 import 本模块，不另抄词表
 * 变更: 2027-01-02: 新建，给 dsh-toolbox/stream/components/defensive-clean.js 提供词表
 * 踩过: 别把「没X」泛化成没[一-龥]；别把风格高频词（轻颤/耳根热/唔……）混进来；短词不得排在长词前
 */

// 来源 rule③；只收否定自身动作的短语，风格高频词由人设/生成前清单处理.
const SOURCE_PHRASES = [
  '没挪', '没躲', '没退', '没往后退', '没有躲', '没躲开', '没拿开',
  '没停', '没敢动', '没能并拢', '没拦', '没推开', '不躲', '没使劲',
  '我不问了', '我这边不催你', '我不啰嗦了',
]

// 长词先匹配，避免『没躲』先吃掉『没躲开』.
export const DEFENSIVE_PHRASES = Object.freeze(
  [...new Set(SOURCE_PHRASES)].sort((a, b) => b.length - a.length),
)

export default DEFENSIVE_PHRASES