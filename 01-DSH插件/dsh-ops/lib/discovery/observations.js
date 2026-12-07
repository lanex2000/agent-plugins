const observers = new WeakMap();
export function observeSelection(ctx, agent, pending) {
    const key = ctx.root ?? ctx;
    let state = observers.get(key);
    if (!state) {
        state = new Map();
        observers.set(key, state);
    }
    const row = { pending };
    state.set(agent, row);
    return () => { if (state.get(agent) === row)
        state.delete(agent); };
}
export function pendingSelection(ctx, agent) {
    return observers.get(ctx.root ?? ctx)?.get(agent)?.pending;
}
