/**
 * 做什么:dsh-toolbox/obs —— 观测件:单入口挂obs-log(形状照dsh-ops的mount* 模式)。
 * 入口:name、inject、apply、default
 * 判据:node --check本文件；红＝node --check失败或注册导出缺项
 * 变更:2026-10-28 样式梳理(task-28):补五段头与「可吞:」注释；行为未改
 * ⚠ 踩过:(暂无)
 */
/**
 * dsh-toolbox/obs —— 合成观测件:**单入口挂多组件**(形状照dsh-ops的mount* 模式)。
 * 判据：入口只挂载obs-log——`apply`调mountObsLog；
 * `node -e "import('./lib/obs/index.js')"`得name=dsh-obs且apply=function；组件判据见components/obs-log.js。
 *
 * 变更:2026-11-02 A-F4删compaction-tune(默认关且宿主无compaction服务)，只留obs-log。
 *
 * 边界:观测层只做只读记账，不参与对话与工具面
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
