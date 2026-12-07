/** The resource classes this command knows, and the only ones it may print or touch. */
export type CacheKind = 'pending-scratch' | 'niubash-sibling' | 'ipc-quarantine' | 'audit-tmp' | 'exec-tree';
/** Every kind, in report order. */
export declare const CACHE_KINDS: readonly CacheKind[];
/** One inventory row: what is there, who owns it, and what a reclaim may do. */
export interface CacheItem {
    kind: CacheKind;
    path: string;
    bytes: number;
    files: number;
    /** The ownership evidence that makes this row actionable. */
    evidence: string;
    /** Reclaimable only after the offline confirmation; everything else is kept or unverified. */
    decision: 'reclaimable' | 'kept' | 'unverified';
    /** Why the item is not reclaimable; absent for a reclaimable item. */
    detail?: string;
    /** What a reclaim actually did to this row; absent on a status preview. */
    action?: 'deleted' | 'reused' | 'restored' | 'kept' | 'unverified';
}
/** The whole inventory plus byte totals. */
export interface CacheInventory {
    root: {
        home: string;
        temp: string;
    };
    items: CacheItem[];
    totals: {
        reclaimableBytes: number;
        keptBytes: number;
        unverifiedBytes: number;
        files: number;
    };
    /** Record files that could not be read; they authorize nothing. */
    unreadable: string[];
}
/** The audit-store writer temporary this command may reclaim: "<id>.<uuid>.tmp". */
export declare const AUDIT_TMP_NAME: RegExp;
/** Inputs shared by status and reclaim. */
export interface CacheOptions {
    /** The DSH home; defaults to the process environment's. */
    home?: string;
    /** Additional audit-store roots ("<root>/.dsh-ops") the operator names explicitly. */
    roots?: string[];
    /** The temporary root; defaults to the platform's. */
    tmpRoot?: string;
    now?: number;
    log?: (message: string) => void;
}
/** A refusal that must end the command with exit code 2, not a partial deletion. */
export declare class CacheSafetyError extends Error {
}
/**
 * Build the inventory without changing anything.
 * @param options - the home, named audit roots and clock.
 * @returns every candidate row, its evidence, and byte totals.
 */
export declare function cacheInventory({ home, roots, tmpRoot, now }?: CacheOptions): CacheInventory;
/** What one apply run did, with the same rows as the inventory. */
export interface CacheReclaimResult extends CacheInventory {
    deletedBytes: number;
    errors: number;
}
/**
 * Apply the inventory, or return it unchanged when apply is false.
 *
 * An apply run refuses outright without the offline confirmation: several of
 * these roots belong to processes that may still be running, and a partial
 * deletion is worse than a refusal.
 * @param options - the run inputs.
 * @returns the rows with their action and the bytes actually freed.
 */
export declare function cacheReclaim({ apply, allHostsStopped, kinds, ...options }?: CacheOptions & {
    apply?: boolean;
    allHostsStopped?: boolean;
    kinds?: readonly CacheKind[];
}): CacheReclaimResult;
/** The inventory for one row, as one printable line. */
export declare function formatCacheItem(item: CacheItem): string;
/**
 * "dsh-ops cache": report what OPS can reproduce on disk, and with --yes reclaim it.
 * @param action - "status" or "reclaim".
 * @param options - the CLI flags.
 * @returns the exit code: 0 success or preview, 1 a deletion failed, 2 a safety refusal.
 */
export declare function commandCache(action: string, { yes, dryRun, allHostsStopped, kinds, roots, json, home, now, }?: {
    yes?: boolean;
    dryRun?: boolean;
    allHostsStopped?: boolean;
    kinds?: readonly CacheKind[];
    roots?: string[];
    json?: boolean;
    home?: string;
    now?: number;
}): number;
