/**
 * 做什么:模块 audit —— 载入审计与留痕(记 Agent 载入与门禁偏离 note,落 <数据根>/logs/audit-<YYYYMMDD>.jsonl)
 * 入口:NAME、makeRecorder
 * 判据:node --check 本文件；红＝node --check 失败或导出契约不符
 * 变更:2026-10-07 删零调用的 wrapToolRegister 并统一本机日/北京时间；2026-10-28 补五段头；2026-11-27 档期按写入时刻动态重算
 * ⚠ 踩过:工具调用记账真源在 lib/index.js 的 tools/execute 钩子(calls-<date>.log),不在本件；本件档期与时间戳一律本机日/北京时间
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stampDay, stampTime } from '../core/log.js';

export const NAME = 'audit';

// ⚠ 2026-10-07(批2·M1)：**版本真源＝`package.json`的`version`**
// 此前此处硬编`'0.3.5'`，与包内`"version"`(0.3.1)及`lib\index.js:101-108`的`PKG_VERSION`
// 三处不一 ✗ ⇒ 现两处各自读**同一文件**(不再各写一个字面量)；读不到才用占位，不炸
let gitWarned = false;   // 2026-10-28(P0-3)：仓库锚取失败只告警一次，避免每次工具调用刷屏
const PKG_VERSION = (() => {
  try { return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version ?? '0.0.0'; }
  catch (e) {
 // 2026-10-28(复核O5):原来静默回 '0.0.0'，假版本会进审计且无从排查 ⇒ 留痕后仍占位(审计不该因版本读不到中断)
    console.warn('[maid-agent-team] package.json 版本读取失败，审计暂用占位 0.0.0：', e && e.message);
    return '0.0.0';
  }
})();

export function makeRecorder(pluginRoot, enrich) {
  const dir = join(pluginRoot, 'logs');
  try { mkdirSync(dir, { recursive: true }); } catch (e) { console.error('[maid-audit] 建目录失败：' + (e?.message ?? e)); }
  // 2026-11-27(C组):档期按写入时刻现算——此前在makeRecorder时定死，进程跨日后审计仍写前一天
  const fileNow = () => join(dir, `audit-${stampDay()}.jsonl`);
 // 2026-10-07(大人令)：**时间戳一律北京时间**——原`toISOString()`输出UTC，
 // 与台账(本地`nowStamp()`)差 8 小时。格式保持`YYYY-MM-DD HH:mm:ss`，排序不受影响
  const stamp = () => stampTime();
 // 归属标记:TUI退役后只有一个会话进程 ⇒ 恒记desktop，附pid便于多开时对号
  const pane = () => 'desktop(pid=' + process.pid + ')';
  const write = (rec) => {
 // ⚠ 2026-10-07(批2·K15):写不进不再静默——留stderr一行，审计断档可察
 // 2026-10-23(git嵌入):每行带仓库锚(HEAD/分支)，事后能把审计与提交对上；
 // enrich出错绝不影响写审计(锚是旁路)
 // 2026-10-23 修正:**载入行不打仓库锚**——那时还没动任何件，锚只能取cwd，
 // 记下来就是假信息(实测:载入行全记成profiles仓)。只有工具调用行才带git
    let git = null;
    if (!(rec && rec.kind === 'load')) {
 // 2026-10-28(P0-3):原来静默置null，锚丢了没人知道 ⇒ 留痕一次(每次工具调用都warn会刷屏，故节流)
      try { git = typeof enrich === 'function' ? enrich() : null; } catch (e) { git = null; if (!gitWarned) { gitWarned = true; console.warn('[maid-audit] 仓库锚取失败（审计照写，仅本次锚缺）：' + (e?.message ?? e)); } }
    }
    try { appendFileSync(fileNow(), JSON.stringify({ ts: stamp(), pane: pane(), git, ...rec }) + '\n', 'utf8'); }
    catch (e) { console.error('[maid-audit] 审计写失败：' + (e?.message ?? e)); }
    return rec;
  };
  return {
    get file() { return fileNow(); },
    pane,
    load: (extra = {}) => write({ kind: 'load', plugin: 'maid-agent-team-dsh', version: (process.env.MAID_TEAM_VERSION || PKG_VERSION), ...extra }),
    note: (text) => write({ kind: 'note', text }),
  };
}

/* 2026-10-07: wrapToolRegister 已删除(零调用、产物无人读、与 tools/execute 钩子重复) */
