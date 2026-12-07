/** The receipt directory below DSH_HOME. */
export declare const PENDING_DIR_PATH = "dsh-ops/pending";
/** The record schema this build writes and reads. */
export declare const PENDING_VERSION = 1;
/** The kinds "provision-shells" may keep. */
export type PendingKind = 'bash' | 'pwsh';
/** Every record kind this module accepts. */
export declare const PENDING_KINDS: readonly PendingKind[];
/** Default byte budget for kept scratch directories. */
export declare const PENDING_KEEP_BYTES: number;
/** Default count budget for kept scratch directories. */
export declare const PENDING_KEEP_COUNT = 4;
/** Default age budget; an older record is reclaimed even inside the other budgets. */
export declare const PENDING_KEEP_AGE_MS: number;
/** The names this module is allowed to reclaim: its own prefix, or a renamed aside of one. */
export declare const PENDING_SCRATCH_NAME: RegExp;
/** One stored record. */
export interface PendingRecord {
    version: 1;
    kind: PendingKind;
    pinSha256: string;
    scratch: string;
    bytes: number;
    reason: string;
    at: string;
}
/** One record as it is now, with a decision attached. */
export interface PendingItem extends PendingRecord {
    /** Measured bytes of the registered directory. */
    measuredBytes: number;
    /** Measured file count. */
    files: number;
    /** What a sweep at this budget would do. */
    decision: 'reclaimable' | 'kept' | 'unverified';
    /** Why the item is kept or unverified; absent for a reclaimable item. */
    detail?: string;
}
/** The records and what a sweep would do, without changing anything. */
export interface PendingPlan {
    items: PendingItem[];
    invalid: string[];
}
/** What one sweep did. */
export interface PendingSweepResult {
    removed: string[];
    kept: string[];
    unverified: string[];
    bytes: number;
}
/** Inputs shared by the plan and the sweep. */
export interface PendingOptions {
    /** The DSH home holding the records; defaults to the process environment's. */
    home?: string;
    /** The temporary root the records must point into. */
    tmpRoot?: string;
    keepBytes?: number;
    keepCount?: number;
    keepAgeMs?: number;
    now?: () => number;
}
/** The receipt directory for one home. */
export declare function pendingRoot(home: string): string;
/**
 * Measure a tree without following links out of it.
 * @param directory - the directory to measure.
 * @returns the byte and file totals.
 */
export declare function directoryBytes(directory: string): {
    bytes: number;
    files: number;
};
/**
 * Register one kept scratch directory.
 *
 * The path is canonicalized first, so what a later sweep validates is the path it
 * will rename and delete, not a caller's spelling of it.
 * @param options - the record to write.
 * @param options.root - the pending directory.
 * @param options.kind - which shell's download failed.
 * @param options.pinSha256 - the pin the bytes were expected to match.
 * @param options.scratch - the directory this process is keeping.
 * @param options.reason - one line an operator can act on.
 * @param options.now - clock override.
 * @returns the record as written.
 */
export declare function recordPendingScratch({ root, kind, pinSha256, scratch, reason, now }: {
    root: string;
    kind: PendingKind;
    pinSha256: string;
    scratch: string;
    reason: string;
    now?: () => number;
}): PendingRecord;
/** Read every record; a malformed one is named, never interpreted. */
export declare function readPendingRecords(root: string): {
    records: PendingRecord[];
    invalid: string[];
};
/** Drop one record file; absent is success. */
export declare function discardPendingRecord(root: string, kind: PendingKind, pinSha256: string): void;
/**
 * Plan a sweep without touching the filesystem.
 *
 * Eligibility is decided by the record and the directory it names: the path must
 * already be canonical, its parent must be the canonical temporary root (one
 * segment, no traversal), the basename must be this module's prefix, and the
 * entry must be a real directory. Anything else is "unverified" and stays.
 * @param options - the budget and clock.
 * @returns every item with its decision, plus unreadable record files.
 */
export declare function planPendingSweep(options?: PendingOptions): PendingPlan;
/**
 * Reclaim the registered scratch directories a plan marked reclaimable.
 *
 * Every deletion is a rename to a sibling ".reclaim-<ts>" name first, then a
 * recursive remove: a remove that fails leaves the aside directory and its
 * rewritten record for the next sweep instead of a half-deleted tree under the
 * original name.
 * @param options - the budget, clock, and injectable filesystem for tests.
 * @returns what was removed, kept, left unverified, and the bytes freed.
 */
export declare function sweepPendingScratch(options?: PendingOptions & {
    rename?: (from: string, to: string) => void;
    remove?: (target: string) => void;
    log?: (message: string) => void;
}): PendingSweepResult;
