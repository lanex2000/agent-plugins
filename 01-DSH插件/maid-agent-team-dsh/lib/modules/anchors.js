/**
 * 做什么:模块anchors —— **改件自动留痕**(本插件的核心补充，女仆插件没有)
 * 入口:sha16、buildTouchRecord、makeLedger、describeTouch
 * 判据:node --check本文件；红＝node --check失败或导出契约不符
 * 变更:2026-10-28 样式梳理(task-28);2026-12-12 makeLedger 改为 append 内按本机当前日期动态拼接台账文件名
 * ⚠ 踩过:见文内带 ⚠ 的段落(逐条都在注释里)
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { stampTime } from '../core/log.js';

/** 文件sha256前 16 位；读不到返回null(不存在/无权限)。 */
// === 哈希与触达记录 ===
export function sha16(filePath) {
  try {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex').slice(0, 16);
  } catch (e) {
    if (e && e.code !== 'ENOENT') console.warn('[anchors] sha16 读取失败：', e.message);
    return null;
  }
}

/**
 * 纯函数:构造一条「改件留痕」记录
 * @param {{ path:string, tool?:string, before?:string|null, after?:string|null,
 * beforeEol?:string, afterEol?:string, at?:string }} p
 * @returns {null | object} 未变更(改前＝改后)时返回null
 */
export function buildTouchRecord(p = {}) {
  const before = p.before ?? null;
  const after = p.after ?? null;
  if (before !== null && after !== null && before === after) return null;
  return {
    at: p.at ?? stampTime(),
    tool: p.tool ?? 'unknown',
    path: String(p.path ?? ''),
    anchorBefore: before,
    anchorAfter: after,
    kind: before === null ? 'new' : after === null ? 'deleted' : 'modified',
    eolBefore: p.beforeEol ?? null,
    eolAfter: p.afterEol ?? null,
    eolBroke: Boolean(p.beforeEol && p.beforeEol !== 'none' && p.beforeEol !== 'absent' && p.beforeEol !== p.afterEol),
    git: p.git ?? null,
  };
}

/** 按本机当前日期拼接台账文件路径(避免跨午夜仍写旧日期文件) */
// === 账本文件读写 ===
function ledgerFile(dir) {
  const d = new Date();
  const day = '' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  return join(dir, `ledger-${day}.jsonl`);
}

/** 台账追加器。写不进也绝不抛(留痕是旁路) */
export function makeLedger(pluginRoot) {
  const dir = join(pluginRoot, 'logs');
  try { mkdirSync(dir, { recursive: true }); } catch (e) { console.error('[maid-ledger] 建目录失败：' + (e?.message ?? e)); }
  // ⚠ 2026-10-07(批2·K14): 档期＝**本机日**(原 `toISOString()`＝UTC日, 与台账差一天)
  const append = (rec) => {
    try {
      if (rec) appendFileSync(ledgerFile(dir), JSON.stringify(rec) + '\n', 'utf8');
      return true;
    } catch (e) {
      // ⚠ 2026-10-07(批2·K15): 返回false已有调用方判, 但**同时**留stderr, 别只靠返回值
      console.error('[maid-ledger] 留痕写失败：' + (e?.message ?? e));
      return false;
    }
  };
  return {
    get file() { return ledgerFile(dir); },
    append,
  };
}

/** 一行式人读摘要(日志/通知用) */
// === 触达摘要格式 ===
export function describeTouch(rec) {
  if (!rec) return '（未变更·未落痕）';
  const arrow = `${rec.anchorBefore ?? '∅'}→${rec.anchorAfter ?? '∅'}`;
  const eol = rec.eolBroke ? ` ⚠行尾 ${rec.eolBefore}→${rec.eolAfter}` : '';
  return `${rec.kind}｜${rec.path}｜${arrow}${eol}`;
}
