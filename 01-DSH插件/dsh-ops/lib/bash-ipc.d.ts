export { recoverBashLifecycleLock } from './bash-ipc-lifecycle.js';
interface Runtime {
    file: string;
    env?: NodeJS.ProcessEnv;
    runtime?: string;
}
/** The directory confined Windows Bash generations live in. */
export declare const bashIpcRoot: (home: string) => string;
/** How long an interrupted `stage-*` tree is left alone before a sweep may remove it.
 *  A cooperating staging process holds the lifecycle lock, so nothing can be staging while a sweep
 *  runs; the age bound keeps even a crashed sibling's tree untouched for a while (#512). */
export declare const STAGING_TTL_MS: number;
/** How many quarantined copies offline cleanup keeps beside the current generation. */
export declare const QUARANTINE_RETAIN = 2;
/** The one actionable explanation for a bash that restricted modes cannot run (#42). */
export declare function restrictedRemedy(file: string, source: string | undefined, why: string): string;
/** Whether restricted modes can run this bash, without copying or building anything. */
export declare function restrictedCompatibility(file: string, { platform }?: {
    platform?: NodeJS.Platform;
}): {
    compatible: boolean;
    reason: string;
    msysSha256?: undefined;
    expectedSha256?: undefined;
} | {
    compatible: boolean;
    msysSha256: string;
    expectedSha256: unknown;
    reason: string;
};
/** Per-call PATH for the verified private MSYS tree. */
export declare function privateRuntimePath(target: string, inheritedPath?: string): string;
/** How long a directory rename keeps being retried, and how long to wait between attempts.
 *  Cumulative budget is 2.5 s, deliberately above the window measured in #352: on Windows 11 26100
 *  the same rename that raises `EPERM` at +2 ms was observed to succeed only at +1639 ms,
 *  including from another process, with real-time antivirus off. A first 1.5 s budget covered the
 *  typical ~1.5 s recovery but sat just below that worst sample; the extra 1 s step covers it
 *  without waiting forever. Only sharing/ownership errors are retried — a permission that will
 *  never change still surfaces after the last delay. */
export declare const RENAME_RETRY_DELAYS_MS: readonly number[];
/** Rename a directory, tolerating the brief window in which Windows still holds the freshly written
 *  tree. Without this, a recovering cache fails on the first `EPERM` and reports "could not be
 *  quarantined" for a condition that is gone a moment later (#352).
 *
 *  `rename` and `wait` are injectable so a test can make the failure deterministic and assert the
 *  bound instead of sleeping on a real 2.5 s window. */
export declare function renameWithRetry(from: string, to: string, { rename, delays, wait, }?: {
    rename?: (from: string, to: string) => void;
    delays?: readonly number[];
    wait?: (ms: number) => void;
}): void;
/** Move one unverifiable generation aside, keeping the two most recent quarantines.
 *
 *  Renaming keeps a generation that may still belong to a running process intact, and gives the next
 *  attempt somewhere to stage into. The rename is retried by {@link renameWithRetry}; `rename` is
 *  injectable so the retry can be asserted with a deterministic transient failure rather than by
 *  waiting on a real Windows sharing window (#352). */
export declare function quarantineGeneration(target: string, { rename }?: {
    rename?: (from: string, to: string) => void;
}): string;
/** A directory under `<DSH_HOME>/dsh-ops/bash-ipc` and what it costs on disk. */
export interface BashIpcEntry {
    name: string;
    kind: 'generation' | 'quarantine' | 'staging' | 'retired' | 'other';
    bytes: number;
    files: number;
    mtimeMs: number;
    current: boolean;
}
/** The cache as an operator report: every entry, the verified bytes, and what the next sweep may drop. */
export interface BashIpcInventory {
    root: string;
    current: string | null;
    generations: number;
    entries: BashIpcEntry[];
    totalBytes: number;
    reclaimableBytes: number;
}
/**
 * Read the Bash IPC cache without changing it. This is the discoverability the issue came from:
 * an upgrade used to grow the directory silently and neither `bash-runtime status` nor
 * `ladder` mentioned it.
 *
 * `current` is the identity this deployment would use, when it can be computed; all generations
 * except the one retained for the previous deployment are reclaimable.
 */
export declare function bashIpcInventory({ home, current, stagingTtlMs, confirmedStopped, retainQuarantine, now }?: {
    home?: string;
    current?: string | null;
    stagingTtlMs?: number;
    confirmedStopped?: boolean;
    retainQuarantine?: number;
    now?: () => number;
}): BashIpcInventory;
/** What a sweep removes: generation names (not paths), kept names, and the bytes freed. */
export interface BashIpcReclaimResult {
    removed: string[];
    kept: string[];
    bytes: number;
}
/**
 * Retire every generation beyond the current one and one retained predecessor.
 *
 * Only managed, never-leased trees are automatically eligible. Leased/legacy trees are retained:
 * neither a successful rename nor host PID exit proves a shell descendant has finished.
 * Offline confirmedStopped cleanup is an explicit operator assertion covering ALL hosts and shells.
 * Even then, unmarked/linked trees are not removed. Rename failures always preserve the source.
 *
 * `retain` and the filesystem calls are injectable so the bound can be asserted without a real
 * 412 MB payload, and without waiting for Windows to release a directory.
 */
export declare function reclaimBashGenerations(root: string, current: string, { retain, confirmedStopped, dryRun, stagingTtlMs, retainQuarantine, rename, remove, now, log, }?: {
    retain?: number;
    confirmedStopped?: boolean;
    dryRun?: boolean;
    stagingTtlMs?: number;
    retainQuarantine?: number;
    rename?: (from: string, to: string) => void;
    remove?: (target: string) => void;
    now?: () => number;
    log?: (message: string) => void;
}): BashIpcReclaimResult;
/**
 * The identity this deployment would stage, without staging it. Reading and patching the pinned
 * payload is safe and writes nothing; any failure means "unknown", never a cache creation.
 */
export declare function currentBashIpcIdentity(file: string | undefined, { platform }?: {
    platform?: NodeJS.Platform;
}): string | null;
/** The inventory plus the identity of the resolved bash, for the CLI reports. */
export declare function bashIpcReport(file: string | undefined, { home, platform, stagingTtlMs, confirmedStopped, now }?: {
    home?: string;
    platform?: NodeJS.Platform;
    stagingTtlMs?: number;
    confirmedStopped?: boolean;
    now?: () => number;
}): BashIpcInventory;
/** @param {string} file
 * @param {{home?: string, platform?: NodeJS.Platform, source?: string}} options */
export declare function confinedBash(file: string, { home, platform, source }?: {
    home?: string;
    platform?: NodeJS.Platform;
    source?: string;
}): Runtime;
