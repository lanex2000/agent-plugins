import type { MeasureTarget } from './measure.js';
/** What the resource is, in the retention vocabulary of issue #723. */
export type DiskCategory = 'renewable' | 'diagnostic' | 'user-artifact' | 'host-owned';
/** The default action for the resource; `disk status` performs none of them. */
export type DiskAction = 'report-only' | 'explicit-command' | 'never-touch';
/** Who owns the resource, so a reader never mistakes a shared tree for OPS state. */
export type DiskOwner = 'dsh-ops' | 'session' | 'workspace' | 'host-subprocess-local' | 'repository-tooling';
/** A reason a renewable resource cannot be reclaimed yet. */
export interface ReclaimBlocked {
    reason: string;
    evidence: string;
}
/** The reclaim judgement for one resource. */
export interface ReclaimEvidence {
    reclaimableBytes: number;
    blocked: ReclaimBlocked | null;
}
/** The environment one report resolves its paths in. Injected for tests. */
export interface DiskContext {
    home: string;
    tempRoot: string;
    workspace: string;
    platform: NodeJS.Platform;
    config: DiskConfig;
    bashFile?: string;
}
/** Read-only status limits. */
export interface DiskStatusConfig {
    includeRepository: boolean;
    maxEntries: number;
}
/** Reserved retention contract; this release only validates and reports it. */
export interface DiskRetentionConfig {
    enabled: boolean;
    maxAgeDays: number;
    maxBytes: number;
}
/** The `disk` row section. */
export interface DiskConfig {
    status: DiskStatusConfig;
    retention: DiskRetentionConfig;
}
/** Shipped defaults; keep `cordis.patch.yml` equal to these values. */
export declare const DEFAULT_DISK_CONFIG: DiskConfig;
/**
 * Validate the `disk` section, applying every default.
 * @param raw - the raw `disk` value, or undefined for the defaults.
 * @returns the resolved disk configuration.
 * @throws {ConfigError} naming the offending key.
 */
export declare function resolveDiskConfig(raw?: unknown): DiskConfig;
/** One resource family in the registry. */
export interface ResourceSpec {
    id: string;
    name: string;
    category: DiskCategory;
    owner: DiskOwner;
    action: DiskAction;
    cleanupEntry: string | null;
    description: string;
    nested?: {
        parent: string;
        bucket: string;
    };
    resolve(ctx: DiskContext): MeasureTarget[];
    blocked?: ReclaimBlocked;
}
/**
 * Every resource family the plugin writes. Order is report order; nested rows
 * follow their parent. R13 is included only when `disk.status.includeRepository`
 * is on, because repository gate scratch is not part of a user install.
 */
export declare const RESOURCES: readonly ResourceSpec[];
