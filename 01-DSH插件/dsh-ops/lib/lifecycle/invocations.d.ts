/** Known cancellation before user code starts: no operation effects are possible. */
export declare class InvocationNotStarted extends Error {
    constructor();
}
/** Distinguishes an owned deadline from caller cancellation and worker signal death. */
export declare class InvocationDeadlineError extends Error {
    constructor();
}
/** Provider-neutral in-flight invocation ownership. Cancellation is cooperative, never a sandbox. */
export declare class InvocationLifetime {
    readonly active: Map<AbortController, Promise<unknown>>;
    private stopped;
    run<T>(signal: AbortSignal | undefined, execute: (signal: AbortSignal, controller: AbortController) => Promise<T>, provider?: Set<AbortController>, timeoutMs?: number): Promise<T>;
    cancel(reason: string): void;
    stop(reason?: string, drain?: boolean): Promise<number>;
}
