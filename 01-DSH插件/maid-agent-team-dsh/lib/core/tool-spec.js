/**
 * tool-spec.js —— 工具定义脚手架(2026-10-30 task-153:把重复的defineTool({...}) 骨架收成一处)
 * 做什么:toolSpec(name, description, parameters, props, render, execute, presentCall) 生成defineTool需要的选项对象
 * 入口:toolSpec
 * 判据:node --check；注册名单由scripts/check-surface.mjs与scripts/check-section-owners.mjs复核；红＝注册名单与面核不符
 * 变更:2026-10-30 新建(行为等价:输出schema仍为type=object/additionalProperties=false/各字段required=true)
 * ⚠ 踩过:① 2026-10-30 抽出后忘同步render/presentCall参数顺序，桩ctx一跑就报execute不是函数 ⇒ 现按位置解构、不用下标
 * ② 2026-11-01(执行-3 G-003):五段头缺「⚠ 踩过」一条，commentaudit headerMiss一直计它，补上
 */

/**
 * 生成一个工具定义
 * @param {string} name - 工具名
 * @param {string} description - 描述
 * @param {object} parameters - 入参schema
 * @param {Array<[string, string]>} props - 出参 [字段, 类型] 列表(一律required: true)
 * @param {Function} render - 结果渲染
 * @param {Function} execute - 执行体
 * @param {Function} [presentCall] - 调用卡片(可选)
 * @returns {object} defineTool选项
 */
export function toolSpec(name, description, parameters, props, render, execute, presentCall) {
  const properties = {};
  for (const [key, type] of props) properties[key] = { type, required: true };
  const spec = { name, description, parameters, output: { schema: { type: 'object', additionalProperties: false, properties }, render }, execute };
  if (presentCall !== undefined) spec.presentCall = presentCall;
  return spec;
}
