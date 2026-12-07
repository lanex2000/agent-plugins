/** The only directory name the collector may remove. */
export declare const RESULT_CACHE_ROOT_NAME: RegExp;
/** Operator-visible retention budget; the config resolver owns the shipped defaults. */
export interface ResultCacheBudget {
    /** Aggregate root count over every `dsh-ops-results-*` root; 0 reports without evicting data. */
    maxRoots: number;
    /** Aggregate byte count over every `dsh-ops-results-*` root; 0 reports without evicting data. */
    maxTotalBytes: number;
    /** Minimum idle time before a root is touched; 0 disables the grace period. */
    maxAgeMs: number;
    /** When false the collector reports only and removes nothing. */
    sweepEnabled: boolean;
}
/** How a root looks from the outside. */
export type ResultCacheRootState = 'empty' | 'lock-only' | 'data' | 'live' | 'unknown';
/** One scanned root, bounded to plain facts. */
export interface ResultCacheRootReport {
    name: string;
    state: ResultCacheRootState;
    bytes: number;
    files: number;
    ageMs: number;
    pending: boolean;
    reclaimable: boolean;
    reason?: string;
}
/** What one collector pass found and did. */
export interface ResultCacheGcReport {
    dir: string;
    scanned: number;
    roots: number;
    totalBytes: number;
    pending: number;
    reclaimable: number;
    reclaimableBytes: number;
    planned: number;
    /** True when an explicitly configured aggregate budget is exceeded; data roots are reported, never removed. */
    overBudget: boolean;
    applied: boolean;
    removed: number;
    removedBytes: number;
    retained: number;
    durationMs: number;
    /** How many scanned roots are in each state; unknown and live roots are not counted as roots. */
    states: Record<ResultCacheRootState, number>;
    errors: string[];
    details: ResultCacheRootReport[];
}
/** Collector inputs; production supplies the validated budget. */
export interface ResultCacheGcOptions {
    budget: ResultCacheBudget;
    /** Directory that holds `dsh-ops-results-*` roots; defaults to the canonical temp directory. */
    dir?: string;
    /** false plans without deleting; true performs the planned removals. */
    apply?: boolean;
    /** `all` scans every root; `owned` considers only roots this process created. */
    scope?: 'all' | 'owned';
    now?: number;
    /** Bound on removed roots in one pass. */
    maxRootsPerTick?: number;
    /** Bound on the wall-clock time spent removing in one pass. */
    maxDurationMs?: number;
}
/**
 * Install the validated budget the result lifecycle should sweep with. An undefined budget
 * disables sweeping, which is what a row without the section, or a test, wants.
 * Reconfiguring clears any pending start-up timer; the old callback can never run against
 * the replaced (or disabled) budget.
 * @param budget - the validated retention budget.
 * @param options - startup delay override, used by tests.
 */
export declare function configureResultCacheGc(budget: ResultCacheBudget | undefined, options?: {
    startupDelayMs?: number;
    dir?: string;
}): void;
/** Whether a sweep is configured for this process. */
export declare function resultCacheGcConfigured(): boolean;
/**
 * Schedule the start-up sweep. It is deferred and unref'd so plugin start is never delayed by
 * scanning the temp directory, and one schedule per process is enough.
 * @param delayMs - override the configured delay.
 * @returns nothing; failures are the collector's own report, never a startup error.
 */
export declare function scheduleStartupResultCacheGc(delayMs?: number): void;
/** Run the configured sweep now; undefined when no budget is configured. */
export declare function runConfiguredResultCacheGc(scope: 'all' | 'owned'): ResultCacheGcReport | undefined;
/**
 * Scan, plan and (optionally) apply one bounded collection pass.
 * @param options - budget, scope and bounds.
 * @returns the bounded report; never throws for a root it cannot inspect.
 */
export declare function runResultCacheGc(options: ResultCacheGcOptions): ResultCacheGcReport;
