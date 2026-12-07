import type { DiskConfig, ReclaimBlocked } from './ownership.js';
import type { MeasureSkip } from './measure.js';
/** Stable schema tag; a reader must reject a tag it does not know. */
export declare const DISK_STATUS_SCHEMA = "dsh-ops/disk-status@1";
/** Inputs of one report; every path is injectable so a fixture can be measured. */
export interface DiskStatusOptions {
    home?: string;
    tempRoot?: string;
    workspace?: string;
    platform?: NodeJS.Platform;
    config?: DiskConfig;
    now?: () => number;
    bashFile?: string;
}
/** One resource row of the report. */
export interface DiskResourceReport {
    id: string;
    name: string;
    category: string;
    owner: string;
    action: string;
    cleanupEntry: string | null;
    description: string;
    paths: string[];
    samples: string[];
    bytes: number;
    files: number;
    count: number;
    ageMs: number | null;
    reclaimableBytes: number;
    reclaimBlocked: ReclaimBlocked | null;
    truncated: boolean;
    skippedCount: number;
    skipped: MeasureSkip[];
}
/** Report totals over top-level resources only (nested rows are excluded). */
export interface DiskTotals {
    resources: number;
    bytes: number;
    files: number;
    count: number;
    reclaimableBytes: number;
    byCategory: Record<string, number>;
}
/** The whole report, stable under `--json`. */
export interface DiskStatusReport {
    schema: string;
    generatedAt: string;
    platform: string;
    home: string;
    tempRoot: string;
    workspace: string;
    config: DiskConfig;
    resources: DiskResourceReport[];
    totals: DiskTotals;
    notes: string[];
}
/**
 * Build the read-only report.
 * @param options - resolved paths and configuration (injectable for tests).
 * @returns the report value.
 */
export declare function diskStatus(options?: DiskStatusOptions): DiskStatusReport;
/**
 * Render one report for a human operator.
 * @param report - the report value.
 * @returns the text to print.
 */
export declare function renderDiskStatus(report: DiskStatusReport): string;
