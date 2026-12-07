export declare const GENERATION_NAME: RegExp;
export declare const RETIRED_NAME: RegExp;
export declare const QUARANTINE_NAME: RegExp;
/** Check every existing component with lstat: includes Windows junctions, not just POSIX links. */
export declare function noLinks(target: string): boolean;
export declare function assertNoLinks(target: string): void;
export declare function plainDirectory(target: string): boolean;
/** Check the entire tree before recursive copy, verification or removal. Never traverse a link. */
export declare function plainTree(target: string): boolean;
export declare function withLifecycleLock<T>(root: string, run: () => T, { attempts, delayMs, wait, }?: {
    attempts?: number;
    delayMs?: number;
    wait?: (ms: number) => void;
}): T;
/** Explicit operator-only recovery, after stopping every host and confined descendant. */
export declare function recoverBashLifecycleLock(root: string, { confirmedStopped }?: {
    confirmedStopped?: boolean;
}): void;
export declare function markManaged(directory: string): void;
/** Only new managed, never-leased trees are automatically idle. Leases intentionally persist:
 * killing/exiting a host does not prove its shell descendants have exited. Manual cleanup requires
 * stopping ALL confined shells. This fail-safe policy can exceed the usual two-generation bound. */
export declare function idleGeneration(directory: string): boolean;
/** Offline assertions must not override contradictory evidence of a live lease owner. */
export declare function hasLiveLease(directory: string): boolean;
export declare function leaseGeneration(directory: string): void;
