/**
 * 做什么:dsh-toolbox/stream —— 建流前改 options.messages(dedupe) + 建流后清否定式防御表态(defensiveClean)
 * 入口:name、inject、apply、default
 * 判据:node --check 本文件;ctx-dedupe 去重/剥离用例通过;defensive-clean 的流式/围栏/开关用例通过
 * 变更:2026-12-16(Gemini 4 Neon): 摘除 text-clean 仅保留 dedupe;默认导出补齐 inject 与 obs/maid-lore 一致
 * 变更:2027-01-02: 挂载 defensiveClean(只改 text-delta,见 components/defensive-clean.js;支持 voiceGuard 别名配置)
 * ⚠ 踩过:text-clean 对 reasoning-delta 的清洗在 0.4.x 上不稳定,正文干净而思考仍带空格,故整件摘除
 */

import { mountDedupe } from './components/dedupe.js'
import { mountDefensiveClean } from './components/defensive-clean.js'

export const name = 'dsh-stream'
/** 不声明inject:拿不到宿主能力时静默不挂，绝不拖垮启动。 */
export const inject = []

export function apply(ctx, config = {}) {
  // 顶层enabled:false一票否决子组件;单个子件可再传自己的enabled:false
  const off = config?.enabled === false ? { enabled: false } : {}
  const dedupe = mountDedupe(ctx, { ...(config?.dedupe ?? {}), ...off })
  const rawClean = config?.defensiveClean ?? config?.voiceGuard
  const cleanCfg = rawClean && typeof rawClean === 'object' ? rawClean : { enabled: false, mode: 'off' }
  const defensiveClean = mountDefensiveClean(ctx, { ...cleanCfg, ...off })
  const logger = ctx?.logger ?? console
  // text-clean 已摘除;防御词只挂 defensiveClean,不要在这里做 reasoning-delta 清洗
  logger.info?.('[dsh-stream] 已挂：dedupe=' + (dedupe.enabled ? 'on' : 'off') + ' defensiveClean=' + (defensiveClean.enabled ? ('on/' + (defensiveClean.mode || 'shadow')) : 'off'))
  return { enabled: Boolean(dedupe.enabled || defensiveClean.enabled), dedupe, defensiveClean }
}

export default { name, inject, apply }
