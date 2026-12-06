/**
 * 做什么:模块anchors —— **改件自动留痕**(本插件的核心补充，女仆插件没有)
 * 入口:sha16、buildTouchRecord、makeLedger、describeTouch
 * 判据:node --check本文件；红＝node --check失败或导出契约不符
 * 变更:2026-10-28 样式梳理(task-28):补五段头与「可吞:」注释；行为未改
 * ⚠ 踩过:见文内带 ⚠ 的段落(逐条都在注释里)
 */
/**
 * 模块anchors —— **改件自动留痕**(本插件的核心补充，女仆插件没有)
 *
 * ## 为什么要有它
 * 女仆插件的「改前锚」靠**人自觉**：`proc-guard`只能事后启发式提醒(P6)
 * 实测证据:连本插件的作者都在 2026-10-03 改插件前**没取改前锚**
 * ⇒ 靠自觉的纪律必然漏。本件把它**自动化**:
 *
 * 钩子在`edit`/`write` **前后各算一次sha16**，把「改前锚 → 改后锚」
 * 连同行尾profile落进`logs/ledger-<date>.jsonl`
 *
 * 于是「三步留痕」变成:**改前锚/改后锚由工具完成**，人只需写「改动清单」
 *
 * ## 口径
 * - 锚＝sha256 **前 16 位小写**(与全仓既有口径一致)
 * - 只记**真的变了**的件(改前＝改后 ⇒ 不落痕，免得台账灌水)
 * - 写不进日志**绝不拦活**(留痕是旁路，不是主路)
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { stampTime } from '../core/log.js';

/** 文件sha256前 16 位；读不到返回null(不存在/无权限)。 */
export function sha16(filePath) {
  try {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex').slice(0, 16);
  } catch (e) {
 // 可吞:文件不存在＝没有锚；其余留痕
    if (e && e.code !== 'ENOENT') console.warn('[anchors] sha16 读取失败：', e.message);
    return null;
  }
}

// 2026-10-07(块1 体检后收口)：`sizeOf`已删——生产零调用(全库命中＝定义 1 ＋
// 测试 2)，测试里也只断言"不存在文件返回null"这一条自身行为，无下游消费者
// 留痕记录用不到字节数：`buildTouchRecord`记的是**锚**(sha16)与行尾profile

/**
 * 纯函数:构造一条「改件留痕」记录
 * @param {{ path:string, tool?:string, before?:string|null, after?:string|null,
 * beforeEol?:string, afterEol?:string, at?:string }} p
 * @returns {null | object} 未变更(改前＝改后)时返回null
 */
export function buildTouchRecord(p = {}) {
  const before = p.before ?? null;
  const after = p.after ?? null;
 // 未变更 ⇒ 不落痕
  if (before !== null && after !== null && before === after) return null;
  return {
 // 2026-10-07(大人令)：**时间戳一律北京时间**——原`toISOString()`是UTC(差 8 小时)
    at: p.at ?? stampTime(),
    tool: p.tool ?? 'unknown',
    path: String(p.path ?? ''),
    anchorBefore: before,
    anchorAfter: after,
    kind: before === null ? 'new' : after === null ? 'deleted' : 'modified',
    eolBefore: p.beforeEol ?? null,
    eolAfter: p.afterEol ?? null,
    eolBroke: Boolean(p.beforeEol && p.beforeEol !== 'none' && p.beforeEol !== 'absent' && p.beforeEol !== p.afterEol),
 // 2026-10-23(大人令·git嵌入):留痕带仓库锚——改的这一刻在哪个分支、哪个commit，
 // 事后能反查到"这处改动属于哪次提交"，不靠人回忆
    git: p.git ?? null,
  };
}

/** 台账追加器。写不进也绝不抛(留痕是旁路) */
export function makeLedger(pluginRoot) {
  const dir = join(pluginRoot, 'logs');
  try { mkdirSync(dir, { recursive: true }); } catch (e) { console.error('[maid-ledger] 建目录失败：' + (e?.message ?? e)); }
 // ⚠ 2026-10-07(批2·K14)：档期＝**本机日**(原`toISOString()`＝UTC日，与台账差一天)
  const d = new Date();
  const day = '' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  const file = join(dir, `ledger-${day}.jsonl`);
  const append = (rec) => {
    try {
      if (rec) appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8');
      return true;
    } catch (e) {
 // ⚠ 2026-10-07(批2·K15):返回false已有调用方判，但**同时**留stderr，别只靠返回值
      console.error('[maid-ledger] 留痕写失败：' + (e?.message ?? e));
      return false;
    }
  };
  return { file, append };
}

/** 一行式人读摘要(日志/通知用) */
export function describeTouch(rec) {
  if (!rec) return '（未变更·未落痕）';
  const arrow = `${rec.anchorBefore ?? '∅'}→${rec.anchorAfter ?? '∅'}`;
  const eol = rec.eolBroke ? ` ⚠行尾 ${rec.eolBefore}→${rec.eolAfter}` : '';
  return `${rec.kind}｜${rec.path}｜${arrow}${eol}`;
}
