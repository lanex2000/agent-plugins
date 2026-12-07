/** Why one entry was not counted. */
export type MeasureSkipReason = 'symlink' | 'unreadable' | 'entry-budget' | 'depth-budget' | 'out-of-root';
/** One entry this measurement deliberately did not count. */
export interface MeasureSkip {
    path: string;
    reason: MeasureSkipReason;
    code: string | null;
}
/** Size and age of one measured target or bucket. */
export interface Measure {
    bytes: number;
    files: number;
    count: number;
    ageMs: number | null;
    samples: string[];
    skipped: MeasureSkip[];
    skippedCount: number;
    truncated: boolean;
    buckets: Record<string, Measure>;
}
/** Limits and injected clock for one measurement. */
export interface MeasureOptions {
    now?: () => number;
    maxEntries?: number;
    maxDepth?: number;
    sampleLimit?: number;
    skipLimit?: number;
    buckets?: Readonly<Record<string, RegExp>>;
    boundary?: string;
}
/** What a resource's resolver hands to the measurement. */
export interface MeasureTarget {
    path: string;
    match?: RegExp;
    buckets?: Readonly<Record<string, RegExp>>;
    boundary: string;
}
/** Whether child is root itself or lies below it, on resolved paths only. */
export declare function insideRoot(child: string, root: string): boolean;
/**
 * Measure one tree without following links. The root itself is checked first, so
 * a symlinked or out-of-bound root yields a skip instead of a traversal.
 * @param root - absolute path to measure.
 * @param options - limits and clock.
 * @returns the measurement.
 */
export declare function measureTree(root: string, options?: MeasureOptions): Measure;
/**
 * Measure the matching direct children of one directory as separate units.
 * Used for the per-call temp families (`dsh-ops-niu-exec-*`, result roots, …).
 * @param parent - absolute directory holding the family.
 * @param match - child-name pattern; a non-match is not an error and is not counted.
 * @param options - limits, clock and optional buckets.
 * @returns the aggregate measurement, plus one bucket per requested pattern.
 */
export declare function measureFamily(parent: string, match: RegExp, options?: MeasureOptions): Measure;
/**
 * Merge several measurements of one resource into one report row.
 * @param parts - the measurements to merge.
 * @returns the merged measurement.
 */
export declare function combineMeasures(parts: readonly Measure[]): Measure;
