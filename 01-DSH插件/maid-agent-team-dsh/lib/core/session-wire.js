/**
 * 做什么:会话装配挂钩——唯一装配点,把 tools/execute 钩子挂到宿主.
 * 入口:wireSession(ctx, config, deps).
 * 判据:node --check;check-surface 保持 35 件 lib;桩 ctx 可挂 tools/execute.
 * 变更:2026-10-27 task-86 第3批B 自 index.js 切出.
 * 变更:2026-11-24 四件钩子只剩 tools/execute;旧探针与旧依赖注已清.
 * 变更:2026-12-16 保留纯透传空壳,清陈旧注释,统一 LF,标注 22 行.
 * 说明:本件不持有状态,不注册 ctx.on,不读配置;副作用全在 call-gate.mjs.
 * 范围:只负责装配,不参与工具权限判断与参数改写.
 * 说明:index.js 是唯一调用方,deps 由 index 传入,本件不自造.
 * 说明:导出仅 wireSession,无默认导出,无额外钩子.
 * ⚠ 踩过:依赖由 index 传入(LOGGER/RECORDER/CALLS/audit/procedure/DATA_ROOT/
 * ledgerRoot/spawnGate),本件不自造.
 * ⚠ 踩过:历史旧依赖未 import 曾被空 catch 吞错,本件现无此依赖.
 */

import { mountCallGate } from './call-gate.js';

// 纯透传:只为维持 lib 计数 35 件与 index 的单一装配入口(22行).
export function wireSession(ctx, config, deps) {
  mountCallGate(ctx, config, deps);
}
