/**
 * 做什么:fold-fallback.mjs —— 折叠兜底公共helper(单层wrapper、幂等登记、对称释放)
 * 入口:FOLD_FALLBACK_MARK、ensureSectionsOnAssemble、releaseFoldFallback、__peekFoldFallback
 * 判据:node --check 本文件;热重载释放后wrapper完全还原不叠层
 * 变更:2026-10-28 样式梳理(task-28):补五段头与「可吞:」注释;行为未改
 * 2026-11-28(Gemini 4 Neon): 返回对称dispose清理句柄并在全撤时即时还原systemPrompt.assemble,避免热重载叠层(判据:node --check)
 * 2026-11-29(deepseek): 闭包改读 registry.specs(原读局部 specs,撤登记后再装会错位);释放改原地 splice 保持数组引用
 * 2026-12-12: 仅在实际还原 assemble 时删 FOLD_FALLBACK_MARK;同 marker 不重复挂 ctx.effect 且按 entry 引用移除;清理无用 HINT_PUSHED/registry.hints
 * 2026-12-17(Gemini 4 Neon): v10 Cordis 钩子改 { prepend: true };注入时浅拷贝 sections 并按 order 排序,无改动原样返回
 * ⚠ 踩过:自定义兜底apply漏存会导致回调不执行;旧版releaseFoldFallback只清specs未还原assemble,热重载会叠层
 */

/** 统一幂等标记(宿主对象上的属性名) */
export const FOLD_FALLBACK_MARK = '__dshFoldFallback';

/** 按 ctx 维度记录已挂 effect 的 marker 槽位,防同 marker 重复挂 ctx.effect */
const CTX_EFFECTS = new WeakMap();
/** 按 ctx 维度记录事件监听注册表(优先走 ctx.on('system-prompt/assemble')) */
const CTX_EVENT_REGISTRIES = new WeakMap();
let FIRST_EVENT_HIT_LOGGED = false;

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

  const applySpecsToAssembly = (specs, assembly, args) => {
    try {
      const origSections = sectionsOf(assembly);
      if (origSections !== null) {
        let nextSections = null;
        let workingAssembly = assembly;
        let changed = false;
        const ensureCopied = () => {
          if (!nextSections) {
            nextSections = [...origSections];
            workingAssembly = { ...assembly, sections: nextSections };
          }
          return nextSections;
        };
        for (const item of [...specs]) {
          if (typeof item.apply === 'function') {
            try {
              const targetSecs = ensureCopied();
              const beforeLen = targetSecs.length;
              const beforeSnap = [...targetSecs];
              item.apply(workingAssembly, args);
              const afterSecs = sectionsOf(workingAssembly);
              if (afterSecs !== targetSecs || targetSecs.length !== beforeLen || targetSecs.some((s, i) => s !== beforeSnap[i])) {
                changed = true;
              }
            } catch { /* 可吞:兜底失败不影响组装 */ }
            continue;
          }
          const curSecs = nextSections || origSections;
          if (item.guardNames.some((n) => hasSection(curSecs, n))) continue;
          if (hasSection(curSecs, item.hint.name)) continue;
          const text = typeof item.hint.text === 'function' ? item.hint.text() : item.hint.text;
          ensureCopied().push({ name: item.hint.name, order: item.hint.order, text });
          changed = true;
        }
        if (!changed) return assembly;
        const finalSecs = sectionsOf(workingAssembly);
        if (finalSecs) finalSecs.sort((a, b) => (a?.order ?? 0) - (b?.order ?? 0));
        return workingAssembly;
      }
    } catch {
      // 可吞:注入失败不影响组装
    }
    return assembly;
  };

  const registerMarkerAndEffect = (registry, hook) => {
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
    return { installed: true, reason: 'ok', hook, dispose };
  };

  // 2026-12-17(Gemini 4 Neon): 优先注册 ctx.on('system-prompt/assemble', ..., { prepend: true }),仅在 ctx.on 不可用时降级 monkey-patch
  if (typeof ctx?.on === 'function') {
    let registry = CTX_EVENT_REGISTRIES.get(ctx);
    if (!registry) {
      const specs = [];
      const off = ctx.on('system-prompt/assemble', async (assembly, context, next) => {
        const out = typeof next === 'function' ? await next() : assembly;
        if (!FIRST_EVENT_HIT_LOGGED) {
          FIRST_EVENT_HIT_LOGGED = true;
          console.info('[dsh-fold-fallback] first-hit hook=event');
        }
        return applySpecsToAssembly(specs, out, [context]);
      }, { prepend: true });
      registry = { specs, off, hook: 'event' };
      CTX_EVENT_REGISTRIES.set(ctx, registry);
    }
    return registerMarkerAndEffect(registry, 'event');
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
      return applySpecsToAssembly(registry.specs, assembly, args);
    };
    registry = { specs, original, patched, hook: 'patch' };
    systemPrompt.assemble = patched;
    systemPrompt[FOLD_FALLBACK_MARK] = registry;
  }

  return registerMarkerAndEffect(registry, 'patch');
}

/** 撤掉某marker的登记(传入 targetEntry 时按引用精确匹配);全部撤空且外层未覆写时还原 systemPrompt.assemble 或注销事件 */
export function releaseFoldFallback(ctx, marker, targetEntry) {
  const evReg = ctx && typeof ctx === 'object' ? CTX_EVENT_REGISTRIES.get(ctx) : null;
  if (evReg) {
    const before = evReg.specs.length;
    const idx = targetEntry !== undefined
      ? evReg.specs.indexOf(targetEntry)
      : evReg.specs.findIndex((s) => s.marker === marker);
    if (idx >= 0) evReg.specs.splice(idx, 1);
    if (evReg.specs.length === 0) {
      if (typeof evReg.off === 'function') {
        try { evReg.off(); } catch { /* 可吞:卸载失败不影响调用方 */ }
      }
      CTX_EVENT_REGISTRIES.delete(ctx);
    }
    return evReg.specs.length !== before;
  }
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
export function __peekFoldFallback(target) {
  const evReg = target && typeof target === 'object' ? CTX_EVENT_REGISTRIES.get(target) : null;
  if (evReg) {
    return { wrapped: false, hook: 'event', specCount: evReg.specs.length, markers: evReg.specs.map((s) => s.marker) };
  }
  const r = target?.[FOLD_FALLBACK_MARK];
  return r ? { wrapped: target.assemble === r.patched, hook: 'patch', specCount: r.specs.length, markers: r.specs.map((s) => s.marker) } : null;
}
