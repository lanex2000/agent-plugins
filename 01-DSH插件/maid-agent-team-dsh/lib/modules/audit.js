/**
 * 做什么:模块audit —— 载入审计与留痕(2026-10-02 大人令；2026-10-07 批1 收口径)
 * 入口:NAME、makeRecorder
 * 判据:node --check本文件；红＝node --check失败或导出契约不符
 * 变更:2026-10-28 样式梳理(task-28):补五段头与「可吞:」注释；行为未改
 * 2026-11-27(C组):audit档期每次写入重算，进程跨日不再续写前一天;recorder.file改为动态取值
 * ⚠ 踩过:见文内带 ⚠ 的段落(逐条都在注释里)
 */
/**
 * 模块audit —— 载入审计与留痕(2026-10-02 大人令；2026-10-07 批1 收口径)
 * 记两样：①每个Agent(按窗格)的插件载入；②纪律与门禁的**留痕行**(`note`；只记偏离：拦/红/未判定)
 * 落盘:<数据根>\logs\audit-<YYYYMMDD>.jsonl(一行一条JSON)，另在load-<date>.log写人读摘要
 * ⚠ **工具调用记账不在此处**：真源＝`lib\index.js`的`tools/execute`钩子，写`calls-<date>.log`
 * (含工具名/ok/耗时/拦下原因)。原先的`wrapToolRegister`＋`recorder.call`从未接线
 * (实测：4 个audit文件里`kind:"call"`共 **0** 行)⇒ 2026-10-07 批1 删除，
 * 免得同一职责两份产物(一个零调用、一个无人读)
 *
 * ⚠ 2026-10-07(批2·K14/K16)两条收口:
 * ① **档期＝本机日**(原`toISOString()`＝UTC日 ⇒ 与`ledger\回件台账-<本机日>.md`差一天，
 * 跨日检索找不到当天日志)；
 * ② **I1边界如实**：本模块对**每次工具调用**(含自标「只读」的`maid_board`/
 * `maid_ask`)写审计行 ⇒ **「只读」指不写业务数据，审计留痕除外**(要真正零写盘须关掉调用审计，
 * 不在本模块内静默做)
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

/* 2026-10-07 批1(女仆1·审计接线)：`wrapToolRegister`已删除。
 * 为什么是删而不是接线(二选一已判)：
 * ① 它零调用——全库引用只有本文件定义与`index.js:142`的一句**日志文案**(非调用)；
 * ② 它的产物无人读——`kind:"call"`在 4 个audit文件里共 0 行，且无任何读取方；
 * ③ 同一职责已有真源——`tools/execute`钩子写`calls-<date>.log`(工具名/ok/耗时/拦下原因)；
 * ④ 它本就不可能接上——包`ctx.tools.register`会撞宿主注册(index.js注释已记该事故)
 * 接线＝再写一份重复产物，不符合本批「去多余」口径 ⇒ 删 */
