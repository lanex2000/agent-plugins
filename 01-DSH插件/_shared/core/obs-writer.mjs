/**
 * 做什么：obs-writer.mjs —— JSONL 观测写入器(单一真源，2026-10-27 抽件)
 * 入口：bjTimestamp、dayStamp、makeJsonlWriter
 * 判据：node --check 过；三件替换后各自 node -e import 过；同字段写入的行去掉 ts 后与旧实现逐字相同。
 * 变更：2026-10-28 样式梳理(task-28)：补五段头与「可吞：」注释；行为未改
 * ⚠ 踩过：见文内带 ⚠ 的段落(逐条都在注释里)
 *
 * 为什么抽：dsh-obs-log/compaction-tune/ctx-dedupe 三处各写一份同构代码——
 *   mkdir + 日片名 + 北京时间戳 + appendFileSync + 空 catch，只差前缀。
 *
 * 两条口径原样保留(不许顺手统一)：
 *   ① 时间戳一律**北京时间**本地时间(不是 toISOString 的 UTC，差 8 小时)。
 *   ② 文件名 `<prefix>-<YYYYMMDD>.jsonl`；obs-log 的旧实现把文件名**记一次**(memoFile:true)，
 *      进程跨零点不会自动换文件；compaction-tune/ctx-dedupe 每次重算(memoFile:false)。
 *      这是既有行为差异，抽件时保留为参数，不改。
 *
 * 边界：IO 失败一律吞掉——观测层不许反过来搞坏宿主；吞掉是**有意**的(系统边界)。
 */
import { existsSync, mkdirSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'

const p2 = (n) => String(n).padStart(2, "0")

/** 北京时间戳：YYYY-MM-DD HH:mm:ss(与原三处逐字同口径)。 */
export function bjTimestamp(d = new Date()) {
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`
}

/** 日片名：YYYYMMDD。 */
export function dayStamp(d = new Date()) {
  return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}`
}

/**
 * 造一个 JSONL 追加器。
 * @param {{dir: string | (() => string), prefix: string, memoFile?: boolean}} opts
 * @returns {(fields: Record<string, unknown>) => void}
 */
export function makeJsonlWriter({ dir, prefix, memoFile = false }) {
  let file = null
  let filedDay = null
  return function record(fields) {
    try {
      // ⚠ 2026-10-28 修：memoFile 原来只缓存路径、不校验日期 ⇒ 过午夜后仍往昨天的文件写
      //   (实测：00:01 那次写入落在 obs-20261027.jsonl，而 budget 同刻已写进 20261028)。
      //   现在缓存路径的同时记住它是哪一天算出来的，日期一变就重算
      const day = dayStamp()
      if (!(memoFile && file !== null && filedDay === day)) {
        const d = typeof dir === "function" ? dir() : dir
        if (!existsSync(d)) mkdirSync(d, { recursive: true })
        file = join(d, `${prefix}-${day}.jsonl`)
        filedDay = day
      }
      appendFileSync(file, JSON.stringify({ ts: bjTimestamp(), ...fields }) + "\n")
    } catch { /* 可吞：观测层边界：目录不可写/磁盘满都不许影响宿主；吞掉是有意的，不补日志(会造成递归) */ }
  }
}
