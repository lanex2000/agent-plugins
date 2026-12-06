/**
 * session-wire.js —— 会话装配挂钩(2026-10-27 task-86 第 3 批B自index.js切出)
 * 做什么:把工具调用钩子(tools/execute)挂到宿主上——现在只剩这一处装配。
 * 入口:wireSession。
 * 为什么单列:装配动作都是「往宿主钩子上挂行为」，与工具面/注入段无关；混在index里读不出装配全貌。
 * 2026-11-24:早先四件只剩tools/execute一件，余者已随桌面优先重构下线
 * ⚠ 依赖由index传入(LOGGER/RECORDER/CALLS/audit/procedure/DATA_ROOT/
 * ledgerRoot/spawnGate)——本件不自造
 * 单例状态，避免初始化顺序变；`anchors`/`gitx`是无状态模块，直接静态import。
 * ⚠ 2026-10-28 修(独立检查C2/C3):这两族原来**既没import也没进deps** ⇒ 改件留痕与收口门禁
 * 在tools/execute里ReferenceError，又被本件下面的空catch吞掉(台账一条不落、门禁永不跑)，无人察。
 * 判据:桩ctx抓ctx.on名单(改前改后逐条相同)＋ hatchGate arm→block冒烟 ＋ 审计note仍落一行；红＝ctx.on名单变化或arm→block失败。
 * 变更:2026-10-28 第二次全面更新:补齐五段头(行为未改);2026-11-24 头块注明钩子只剩tools/execute一件
 * ⚠ 踩过:2026-10-28(独立检查C2/C3)anchors/gitx既没import也没进deps ⇒ 改件留痕与收口门禁
 * 在tools/execute里ReferenceError，又被空catch吞掉(台账一条不落、门禁永不跑)。
 */

import { mountCallGate } from './call-gate.js';

export function wireSession(ctx, config, deps) {
  mountCallGate(ctx, config, deps);
}
