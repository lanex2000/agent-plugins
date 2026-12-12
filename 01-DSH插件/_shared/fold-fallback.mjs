/**
 * 做什么:fold-fallback.mjs —— 折叠兜底公共helper(单层wrapper、幂等登记、对称释放)
 * 入口:FOLD_FALLBACK_MARK、ensureSectionsOnAssemble、releaseFoldFallback、__peekFoldFallback
 * 判据:node --check 本文件;热重载释放后wrapper完全还原不叠层
 * 变更:2026-10-28 样式梳理(task-28):补五段头与「可吞:」注释;行为未改
 * 2026-11-28(Gemini 4 Neon): 返回对称dispose清理句柄并在全撤时即时还原systemPrompt.assemble,避免热重载叠层(判据:node --check)
 * 2026-11-29(deepseek): 闭包改读 registry.specs(原读局部 specs,撤登记后再装会错位);释放改原地 splice 保持数组引用
 * 2026-12-12: 仅在实际还原 assemble 时删 FOLD_FALLBACK_MARK;同 marker 不重复挂 ctx.effect 且按 entry 引用移除;清理无用 HINT_PUSHED/registry.hints
 * ⚠ 踩过:自定义兜底apply漏存会导致回调不执行;旧版releaseFoldFallback只清specs未还原assemble,热重载会叠层
 */

/** 统一幂等标记(宿主对象上的属性名) */
export const FOLD_FALLBACK_MARK = '__dshFoldFallback';

/** 按 ctx 维度记录已挂 effect 的 marker 槽位,防同 marker 重复挂 ctx.effect */
const CTX_EFFECTS = new WeakMap();

function sectionsOf(assembly) {
  return assembly !== null && typeof assembly === 'object' && Array.isArray(assembly.sections)
    ? assembly.sections
    : null;
}

function hasSection(sections, name) {
  return sections.some((s) => s !== null && s !== undefined && s.name === name);
}

function resolveSystemPrompt(ctx) {
  if (ctx !== null && typeof ctx === 'object' && ctx.systemPrompt !== undefined && ctx.systemPrompt !== null) {
    return ctx.systemPrompt;
  }
  return typeof ctx?.get === 'function' ? ctx.get('systemPrompt') : null;
}

function restoreIfEmpty(systemPrompt) {
  const live = systemPrompt?.[FOLD_FALLBACK_MARK];
  if (!live || live.specs.length > 0) return;
  if (systemPrompt.assemble === live.patched) {
    systemPrompt.assemble = live.original;
    delete systemPrompt[FOLD_FALLBACK_MARK];
  }
}

/**
 * 为若干静态段装折叠兜底,返回对称清理句柄dispose
 */
export function ensureSectionsOnAssemble(ctx, spec = {}) {
  const marker = String(spec.marker ?? '');
  const guardNames = Array.isArray(spec.guardNames) ? spec.guardNames.filter(Boolean) : [];
  const hint = spec.hint ?? null;
  const applyFn = typeof spec.apply === 'function' ? spec.apply : null;
  const noopDispose = () => false;
  if (marker === '') return { installed: false, reason: 'bad-spec', dispose: noopDispose };
  if (applyFn === null && (guardNames.length === 0 || hint === null || typeof hint.name !== 'string')) {
    return { installed: false, reason: 'bad-spec', dispose: noopDispose };
  }

  const systemPrompt = resolveSystemPrompt(ctx);
  if (systemPrompt === null || systemPrompt === undefined || typeof systemPrompt.assemble !== 'function') {
    return { installed: false, reason: 'no-assemble', dispose: noopDispose };
  }

  let registry = systemPrompt[FOLD_FALLBACK_MARK];
  if (!registry) {
    const specs = [];
    const original = systemPrompt.assemble;
    const patched = async function (...args) {
      const assembly = await Reflect.apply(original, this, args);
      try {
        const sections = sectionsOf(assembly);
        if (sections !== null) {
          for (const item of [...registry.specs]) {
            if (typeof item.apply === 'function') {
              try { item.apply(assembly, args); } catch { /* 可吞:兜底失败不影响组装 */ }
              continue;
            }
            if (item.guardNames.some((n) => hasSection(sections, n))) continue;
            if (hasSection(sections, item.hint.name)) continue;
            const text = typeof item.hint.text === 'function' ? item.hint.text() : item.hint.text;
            sections.push({ name: item.hint.name, order: item.hint.order, text });
          }
        }
      } catch {
        // 可吞:注入失败不影响组装
      }
      return assembly;
    };
    registry = { specs, original, patched };
    systemPrompt.assemble = patched;
    systemPrompt[FOLD_FALLBACK_MARK] = registry;
  }

  // 幂等:同marker只登记一次,若重复调用则刷新配置
  const idx = registry.specs.findIndex((s) => s.marker === marker);
  const entry = { marker, guardNames, hint, apply: applyFn };
  if (idx >= 0) registry.specs[idx] = entry;
  else registry.specs.push(entry);

  const dispose = () => releaseFoldFallback(ctx, marker, entry);
  if (typeof ctx.effect === 'function') {
    let slots = CTX_EFFECTS.get(ctx);
    if (!slots) {
      slots = new Map();
      CTX_EFFECTS.set(ctx, slots);
    }
    const existing = slots.get(marker);
    if (existing) {
      existing.entry = entry;
    } else {
      const slot = { entry };
      slots.set(marker, slot);
      ctx.effect(() => () => {
        slots.delete(marker);
        releaseFoldFallback(ctx, marker, slot.entry);
      }, 'dsh-plugins:折叠兜底(' + marker + ')');
    }
  }
  return { installed: true, reason: 'ok', dispose };
}

/** 撤掉某marker的登记(传入 targetEntry 时按引用精确匹配);全部撤空且外层未覆写时还原 systemPrompt.assemble */
export function releaseFoldFallback(ctx, marker, targetEntry) {
  const systemPrompt = resolveSystemPrompt(ctx);
  const registry = systemPrompt?.[FOLD_FALLBACK_MARK];
  if (!registry) return false;
  const before = registry.specs.length;
  const idx = targetEntry !== undefined
    ? registry.specs.indexOf(targetEntry)
    : registry.specs.findIndex((s) => s.marker === marker);
  if (idx >= 0) registry.specs.splice(idx, 1);
  restoreIfEmpty(systemPrompt);
  return registry.specs.length !== before;
}

/** 仅供测试读内部态 */
export function __peekFoldFallback(systemPrompt) {
  const r = systemPrompt?.[FOLD_FALLBACK_MARK];
  return r ? { wrapped: systemPrompt.assemble === r.patched, specCount: r.specs.length, markers: r.specs.map((s) => s.marker) } : null;
}
