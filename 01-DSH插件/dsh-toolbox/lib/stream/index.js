/**
 * 做什么:dsh-toolbox/stream —— 建流前改 options.messages(只挂 dedupe 一件;text-clean 已于 2026-11-05 摘除)
 * 入口:name、inject、apply、default
 * 判据:node --check 本文件;ctx-dedupe 去重/剥离用例通过
 * 变更:2026-12-16(Gemini 4 Neon): 摘除 text-clean 仅保留 dedupe;默认导出补齐 inject 与 obs/maid-lore 一致
 * ⚠ 踩过:text-clean 对 reasoning-delta 的清洗在 0.4.x 上不稳定,正文干净而思考仍带空格,故整件摘除
 */

import { mountDedupe } from './components/dedupe.js'

export const name = 'dsh-stream'
/** 不声明inject:拿不到宿主能力时静默不挂，绝不拖垮启动。 */
export const inject = []

export function apply(ctx, config = {}) {
  // 顶层enabled:false一票否决子组件(当前仅保留dedupe;旧件各自config.enabled:false,合成后保留这个总闸)
  const off = config?.enabled === false ? { enabled: false } : {}
  const dedupe = mountDedupe(ctx, { ...(config?.dedupe ?? {}), ...off })
  const logger = ctx?.logger ?? console
  // text-clean 已摘除(思考段空格始终没治住,留着只增噪声)
  logger.info?.('[dsh-stream] 已挂：dedupe=' + (dedupe.enabled ? 'on' : 'off'))
  return { enabled: Boolean(dedupe.enabled), dedupe }
}

export default { name, inject, apply }
