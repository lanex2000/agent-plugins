/**
 * 做什么:dsh-toolbox/obs —— 合成观测件,单入口挂 obs-log(形状照 dsh-ops 的 mount* 模式;只读记账,不参与对话与工具面)
 * 入口:name、inject、apply、default
 * 判据:node --check 本文件;apply 调 mountObsLog;import 得 name=dsh-obs 且 apply=function
 * 变更:2026-11-02(Gemini 4 Neon): 删除 compaction-tune(默认关且宿主无 compaction 服务),仅保留 obs-log
 * ⚠ 踩过:观测层不声明 inject(缺服务恰恰是最该记的事)
 */
import { mountObsLog } from './components/obs-log.js'

export const name = 'dsh-obs'

/** 观测层**不声明inject**:缺服务恰恰是最该记的事(原dsh-obs-log的坑，别加回来)。 */
export const inject = []

/**
 * @param {any} ctx cordis上下文
 * @param {{obsLog?: {enabled?: boolean, dir?: string}}} [config]
 */
export function apply(ctx, config = {}) {
  mountObsLog(ctx, config.obsLog ?? {})
}

export default { name, inject, apply }
