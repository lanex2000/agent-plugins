/**
 * 做什么:stream-hook.mjs —— llm/stream钩子的注册骨架(单一真源，2026-10-27 抽件)
 * 入口:installStreamHook、registerStream
 * 判据:node --check过；text-clean替换后node -e import过；开关env与日志文案grep逐字未变。
 * 变更:2026-10-28 样式梳理(task-28):补五段头与「可吞:」注释；行为未改
 * ⚠ 踩过:(暂无)
 *
 * 为什么抽：text-clean-dsh与ctx-dedupe-dsh都挂`llm/stream`，三件套逐字同构——
 * 读开关(config.enabled / env一字串)→ 判ctx.on可用 → 取logger兜底。
 * **只抽骨架，不合并两件**:它们的业务对象不同(options.messages vs text-delta)，
 * 失效模式与开关语义也不同，合并会把两个独立回滚点并成一个
 *
 * 关掉方式两种都认：config `enabled:false` / env `<switchEnv>=1`(与各件旧口径一致)。
 */

/**
 * 读开关 + 判挂点 + 取logger。返回 {enabled, logger, reason?}。
 * 关闭时**打一条info**、不可用时**打一条warn**——两件的文案模板相同，故收在这里。
 * @param {any} ctx
 * @param {{name: string, switchEnv: string, config?: object}} opts
 */
export function installStreamHook(ctx, { name, switchEnv, config = {} }) {
  const logger = ctx?.logger ?? console
  if (config?.enabled === false || process.env[switchEnv] === "1") {
    logger.info?.(`[${name}] 已关闭（enabled:false / ${switchEnv}=1）`)
    return { enabled: false, logger }
  }
  if (typeof ctx?.on !== "function") {
    logger.warn?.(`[${name}] 未挂：ctx.on 不可用`)
    return { enabled: false, reason: "no-on", logger }
  }
  return { enabled: true, logger }
}

/** 把包装函数挂到llm/stream(注册动作也只有这一处)。 */
export function registerStream(ctx, wrap) {
  return ctx.on("llm/stream", wrap)
}
