/**
 * Why the private restricted Bash runtime could not be prepared, as a
 * distinguishable failure (#512).
 *
 * `confinedBash` has always known the difference between five conditions: the
 * pinned payload layout is missing, the IPC compatibility receipt does not match
 * this installation, a staging copy was interrupted or refused, an unverifiable
 * generation could not be quarantined, and the cache lifecycle lock was left by
 * a process that died. Before this module the session layer wrapped every one of
 * them in one parameterless `catch` and replaced the reason with a single
 * paragraph that ended "Do not retry" — so a caller could neither tell an
 * unfixable payload from a recoverable staging interruption nor learn what to do
 * about either. The staging path is deliberately recoverable (`bash-ipc.ts`:
 * verify → quarantine → stage again), so telling the model not to retry was wrong
 * for exactly the failures that a retry repairs.
 *
 * The message keeps the `EXECUTOR_UNAVAILABLE:` prefix because the host shell
 * contract derives `failure.code` from that prefix (`shells/failure.ts`); the
 * sub-reason is a second segment so the caller can see which stage failed without
 * changing that contract.
 *
 * @module dsh-ops/bash-runtime-failure
 */
/**
 * The named stages a confined-Bash preparation can fail at.
 *
 * The names are part of the model-facing text, so they are stable and lowercase,
 * matching the sub-reason vocabulary the issue asked for (#512).
 */
export type BashRuntimeFailureCode = 
/** The pinned MSYS payload layout (or its `msys-2.0.dll`) is missing. */
'bash-runtime-missing'
/** The resolved bash is not the pinned MSYS build restricted modes can run. */
 | 'bash-runtime-incompatible'
/** The payload and this installation's IPC compatibility receipt disagree. */
 | 'bash-ipc-mismatch'
/** Copying, verifying or publishing the private generation did not complete. */
 | 'bash-staging-failed'
/** An unverifiable generation exists but could not be moved aside. */
 | 'bash-generation-quarantine-failed'
/** The cache lifecycle lock is held, or was left by an interrupted process. */
 | 'bash-lifecycle-lock-busy'
/** The cache path itself is unusable (a link, or not a directory). */
 | 'bash-cache-unusable';
/** One classified preparation failure: an `Error` carrying its stage. */
export interface BashRuntimeFailure extends Error {
    readonly code: BashRuntimeFailureCode;
}
/**
 * Build one classified failure.
 *
 * `cause` keeps the underlying filesystem error available to logs and tests
 * without flattening it into the message twice.
 * @param code - the stage that failed.
 * @param message - the concrete condition, without the `EXECUTOR_UNAVAILABLE:` prefix.
 * @param options.cause - the original error, if this wraps one.
 * @returns an `Error` whose `code` is the stage.
 */
export declare function bashRuntimeFailure(code: BashRuntimeFailureCode, message: string, { cause }?: {
    cause?: unknown;
}): BashRuntimeFailure;
/**
 * The stage of a thrown value, when it carries one.
 *
 * Duck-typed rather than `instanceof` so a failure that crossed a module
 * boundary (a second copy of this module, a serialized error) is still reported
 * as the condition it is.
 * @param error - the thrown value.
 * @returns the stage, or `undefined` for an unclassified error.
 */
export declare function bashRuntimeFailureCode(error: unknown): BashRuntimeFailureCode | undefined;
/**
 * The model-facing `EXECUTOR_UNAVAILABLE` text for one preparation failure.
 *
 * Three shapes are kept apart on purpose:
 * · `bash-runtime-incompatible` already owns a complete, actionable message
 *   (`restrictedRemedy` in `bash-ipc.ts`), so it is passed through unchanged —
 *   re-wrapping it lost the "which bash, why, what to change" facts before.
 * · Every other classified stage gets its name and its own remedy.
 * · An unclassified error keeps its original message and makes no claim about
 *   retryability, which is the honest answer when the stage is unknown.
 * @param error - what `confinedBash` (or the lifecycle lock) raised.
 * @returns the message the caller sees.
 */
export declare function executorUnavailableMessage(error: unknown): string;
/**
 * Whether the failure is one this code considers recoverable by another call.
 * Kept exported so a future retry decision has one source of truth; nothing
 * retries automatically today, because the repository forbids retries that hide
 * a flaky cause (AGENTS.md, hard rule 4).
 * @param error - the thrown value.
 * @returns `true` only for a classified, retryable stage.
 */
export declare function isRetryableBashRuntimeFailure(error: unknown): boolean;
