/**
 * 做什么:dsh-inbox的鉴权面(token解析与定长比较)。
 * 为什么单独成件:鉴权只有两件，但「没有token就保持开放、绝不自动建文件」这条口径最容易被顺手改坏，单独成册好核对。
 * 判据:node --check；index.js导出仍name/inject/apply三名；红＝token解析/匹配不符或index导出少名。
 * ⚠ 2026-10-28 T08:自index.js原样搬出(行为未改)。
 * 入口:resolveToken/tokenMatches(index.js调用)；token来源:env INBOX_TOKEN ＞ ~/.dsh/inbox-token第一行。
 * 变更:2026-10-30 补「入口」「变更」「⚠ 踩过」(行为未改)。
 * ⚠ 踩过:只有ENOENT算「没配」，权限/编码等读错误必须炸；且绝不自动创建token文件(否则默认开鉴权、当场掐断投递)。
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getDshHome } from '../../../_shared/core/dsh-paths.mjs'

/**
 * 取token:环境变量INBOX_TOKEN → ~/.dsh/inbox-token第一行 → 空(不启用鉴权)。
 *
 * ⚠ 2026-10-27 大人令「双轨」:没有token就保持原行为(本机开放)，且**绝不自动创建**
 * token文件——自动建文件等于默认开启鉴权，会当场掐断女仆团投递通道。
 * ⚠ 只有ENOENT算「没配」；权限/编码等其它读错误必须炸出来，不许被当成「没配」静音。
 */
export function resolveToken() {
  const fromEnv = (process.env.INBOX_TOKEN || '').trim()
  if (fromEnv) return { token: fromEnv, source: 'env' }
  // 路径每次现算:homedir在模块加载期取会把「进程起时的家目录」冻住(也会挡住探针改USERPROFILE)
  const tokenFile = join(getDshHome(), 'inbox-token')
  let text
  try {
    text = readFileSync(tokenFile, 'utf8')
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
    return { token: '', source: 'none' }
  }
  const first = (text.split(/\r?\n/)[0] || '').trim()
  return first ? { token: first, source: 'file' } : { token: '', source: 'none' }
}

/** 定长比较:两边各自sha256成等长摘要再比，长度差异不会从耗时里漏出去。 */
export function tokenMatches(given, expected) {
  if (!given) return false
  return timingSafeEqual(createHash('sha256').update(given, 'utf8').digest(),
                         createHash('sha256').update(expected, 'utf8').digest())
}
