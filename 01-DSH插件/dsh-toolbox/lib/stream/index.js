/**
 * 做什么:dsh-toolbox/stream —— 只挂dedupe一件；text-clean已于 2026-11-05 摘除(大人令)
 * 入口:name、inject、apply、default
 * 判据:node --check本文件；红＝node --check失败或注册导出缺项
 * 变更:2026-11-05 摘text-clean(思考段空格始终没治住，留着只增噪声)；其余行为未改
 * 2026-12-16(Gemini 4 Neon): 默认导出补齐 inject 与 obs/maid-lore 保持一致
 * ⚠ 踩过:text-clean对reasoning-delta的清洗在 0.4.x上不稳定，正文干净而思考仍带空格 ⇒ 整件摘除
 */
/**
 * dsh-toolbox/stream —— dedupe一件:建流前改options.messages(去重/剥历史推理)
 *
 * 依赖:node内置；./components/dedupe.js；lib/stream/stream-hook.js
 * 被谁用:DSH宿主(cordis patch插入本件，apply时挂一条llm/stream钩子)
 * 不许做:不把别的件塞回来当"顺手"(2026-11-05 text-clean摘除就是教训:多挂一件多一个噪声源)
 * 入口:apply(ctx, config) → mountDedupe
 * 判据:ctx-dedupe去重/剥离用例；node --check
 * 变更:2026-11-05 摘text-clean；2026-10-27 两件合一
 */

import { mountDedupe } from './components/dedupe.js'

export const name = 'dsh-stream'
/** 不声明inject:拿不到宿主能力时静默不挂，绝不拖垮启动。 */
export const inject = []

export function apply(ctx, config = {}) {
  // 顶层enabled:false一票否决两组件(旧件都是各自config.enabled:false，合成后保留这个总闸)
  const off = config?.enabled === false ? { enabled: false } : {}
  const dedupe = mountDedupe(ctx, { ...(config?.dedupe ?? {}), ...off })
  const logger = ctx?.logger ?? console
  // 2026-11-05 大人令:text-clean摘除(思考段空格始终没治住，留着只增噪声)
  logger.info?.('[dsh-stream] 已挂：dedupe=' + (dedupe.enabled ? 'on' : 'off'))
  return { enabled: Boolean(dedupe.enabled), dedupe }
}

export default { name, inject, apply }
