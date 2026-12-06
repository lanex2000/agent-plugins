/**
 * 做什么:obs-writer —— 公开镜像里的转发壳，真源在 _shared/core/obs-writer.mjs
 * 入口:bjTimestamp、dayStamp、makeJsonlWriter（全部原样再导出）
 * 判据:node --check 过；消费方 import 不变
 * 变更:2026-12-06 两处实现只差标点却各自漂移(45 字节)，收成单一真源，本件只做再导出
 * ⚠ 踩过:早前两份各写一份，改一边忘另一边；此后只许改 _shared
 */
export * from '../../../_shared/core/obs-writer.mjs'
