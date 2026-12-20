/**
 * 做什么:G1 flow↔board迁移开关与状态映射(窗口期只许一侧写)
 * 入口:MODES、MARKER、FLOW_BOARD_MAP、getMode、setMode、state、assertFlowWritable
 * 判据:mode=board-only时flow写入口抛错；check-flow-window对mtime与映射做红绿判定
 * 变更:2026-11-02 补头；2026-11-06 删未用映射；2026-12-12 MARKER 改为动态解析 MAID_FLOW_DIR 并改用 atomicWriteJson
 * ⚠ 踩过:getMode先读env FLOW_MIGRATION再读migration.json，落盘改了mode仍被env盖住 ⇒ 排查先看env
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson } from '../../../_shared/core/atomic-fs.mjs';
import { getDshHome } from '../../../_shared/core/dsh-paths.mjs';

export const MODES = ['off', 'board-only', 'flow-only'];
export function MARKER() {
  return join(process.env.MAID_FLOW_DIR || join(getDshHome(), 'flow'), 'migration.json');
}

/** flow状态 → board状态；check-flow-window用它判映射一致 */
export const FLOW_BOARD_MAP = Object.freeze({
  pending: 'pending',
  in_review: 'in_progress',
  approved: 'completed',
  changes_requested: 'in_progress',
});

export function getMode() {
  const env = String(process.env.FLOW_MIGRATION || '').trim().toLowerCase();
  if (MODES.includes(env)) return env;
  let raw;
  // 只有「标记不存在」算off;读坏或读不到必须炸,防止迁移窗口悄悄失效
  try { raw = readFileSync(MARKER(), 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') return 'off';
    throw e;
  }
  let m;
  try { m = JSON.parse(raw).mode; } catch (e) { throw new Error('migration.json 损坏，未按 off 继续：' + e.message); }
  if (!MODES.includes(m)) throw new Error('migration.json 的 mode 非法：' + String(m));
  return m;
}

export function setMode(mode, by = 'maid-flow') {
  const m = String(mode || '').trim().toLowerCase();
  if (!MODES.includes(m)) throw new Error('mode 只能是 ' + MODES.join(' / '));
  return atomicWriteJson(MARKER(), { mode: m, at: new Date().toISOString(), by }, 2);
}

export function state() {
  const mode = getMode();
  const markerPath = MARKER();
  let marker = null;
  try { marker = existsSync(markerPath) ? JSON.parse(readFileSync(markerPath, 'utf8')) : null; } catch { /* 坏件按无标记处理 */ }
  return { mode, marker, flowWritable: mode !== 'board-only', boardWritable: mode !== 'flow-only', map: FLOW_BOARD_MAP };
}

/** flow写入口闸:窗口期board-only直接拒 */
export function assertFlowWritable(op = 'write') {
  if (getMode() === 'board-only') {
    const e = new Error('[FLOW_MIGRATION] 迁移窗口 board-only：flow 只读，拒绝 ' + op);
    e.code = 'FLOW_MIGRATION_BOARD_ONLY';
    throw e;
  }
}
