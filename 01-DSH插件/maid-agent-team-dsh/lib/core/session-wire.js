/**
 * 做什么:会话装配挂钩——唯一装配点，纯透传调用 mountCallGate 把 tools/execute 钩子挂到宿主
 * 入口:wireSession(ctx, config, deps)
 * 判据:node --check；check-surface 通过；桩 ctx 可挂 tools/execute
 * 变更:2026-10-27 自 index.js 切出；2026-11-24 收敛至仅透传 tools/execute 钩子；2026-12-16 清理陈旧注释，保持纯透传空壳
 * ⚠ 踩过:依赖由 index 传入(LOGGER/RECORDER/CALLS/audit/procedure/DATA_ROOT/ledgerRoot/spawnGate)，本件不自造、不持有状态；副作用全在 call-gate.js
 */

import { mountCallGate } from './call-gate.js';

// 纯透传:维持 index 的单一装配入口(实际 lib 现量以 check-surface.mjs 为准).
export function wireSession(ctx, config, deps) {
  mountCallGate(ctx, config, deps);
}
