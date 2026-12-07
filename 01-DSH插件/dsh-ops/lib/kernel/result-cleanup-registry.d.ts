/** On-disk record shape version; a record with another version is ignored, never migrated. */
export declare const CLEANUP_REGISTRY_VERSION = 1;
/** Hard bound on the number of pending records read or written per pass. */
export declare const MAX_CLEANUP_RECORDS = 4096;
/** Why the last cleanup attempt did not complete. */
export type CleanupReason = 'read-only' | 'authority-changed' | 'cache-grant-changed' | 'timeout' | 'eperm' | 'other';
/** One root that still owes cleanup, as persisted under the temp directory. */
export interface CleanupRecord {
    version: number;
    root: string;
    /** sha256 of the session id; the ledger never stores the session id itself. */
    sessionHeading: string;
    workspaceRoot: string;
    createdAt: number;
    lastAttemptAt: number;
    attempts: number;
    lastReason: CleanupReason;
    /** Random id of the process that first registered the root. */
    hostBoot: string;
    state: 'pending';
}
/** What {@link registerCleanupRoot} needs from the caller. */
export interface CleanupRootInfo {
    sessionHeading: string;
    workspaceRoot: string;
}
/** Point the ledger at an explicit directory; production never calls this. */
export declare function setCleanupRegistryDir(dir: string | undefined): void;
/** The directory holding one record per pending root. */
export declare function cleanupRegistryDir(): string;
/** Replace the boot id; only a test that simulates a restart needs this. */
export declare function resetCleanupHostBoot(): void;
/** Record that this process currently owns the root (GC must exclude it). */
export declare function markCleanupRootLive(root: string): void;
/** Record that this process no longer owns the root; a pending record may still exist. */
export declare function releaseCleanupRootLive(root: string): void;
/** Roots this process is using right now. */
export declare function liveCleanupRoots(): ReadonlySet<string>;
/** Roots this process created and has not yet reclaimed. */
export declare function ownedCleanupRoots(): ReadonlySet<string>;
/** Forget every process-local fact about the root, including its owned flag. */
export declare function forgetCleanupRoot(root: string): void;
/** How long the record rename keeps being retried; the same sharing window as #352. */
export declare const RECORD_RENAME_RETRY_DELAYS_MS: readonly number[];
/**
 * Rename a record file, tolerating the brief window in which Windows still holds a freshly written
 * file. Only sharing/ownership errors are retried — a permission that will never change still
 * reports a failure after the last delay. The injection points keep the bound assertable instead
 * of sleeping on a real Windows window in a test.
 * @param from - the temporary record path.
 * @param to - the final record path.
 * @param options - rename/wait/delay overrides for tests.
 */
export declare function renameRecordFile(from: string, to: string, { rename, delays, wait, }?: {
    rename?: (from: string, to: string) => void;
    delays?: readonly number[];
    wait?: (ms: number) => void;
}): void;
/**
 * Register a root before its storage handle is returned. An existing record keeps its original
 * creation facts and attempt history; a rewrite only refreshes the ownership facts.
 * @param root - the absolute result-cache root.
 * @param info - bounded ownership facts.
 * @param now - current time, for tests.
 * @returns the persisted record, or undefined when the ledger cannot be written.
 */
export declare function registerCleanupRoot(root: string, info: CleanupRootInfo, now?: number): CleanupRecord | undefined;
/**
 * Record a failed cleanup attempt, keeping the root pending for a later authorized retry.
 * @param root - the absolute result-cache root.
 * @param reason - classified failure, bounded to a known value.
 * @param now - current time, for tests.
 * @returns the updated record, or undefined when the root was never registered.
 */
export declare function recordCleanupFailure(root: string, reason: CleanupReason, now?: number): CleanupRecord | undefined;
/** Remove a record whose cleanup completed (or whose root no longer exists). */
export declare function completeCleanupRoot(root: string): void;
/** Every pending record, in directory order, bounded to {@link MAX_CLEANUP_RECORDS}. */
export declare function listPendingCleanup(dir?: string): CleanupRecord[];
/** Number of pending records, without parsing their bodies. */
export declare function pendingCleanupCount(dir?: string): number;
