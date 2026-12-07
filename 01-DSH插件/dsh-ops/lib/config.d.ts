/**
 * Plugin configuration: one plain object read from the `dsh-ops` row in
 * `cordis.yml`, validated here.
 *
 * Validation uses plain data and Standard Schema without host value imports. This host half must
 * resolve with no `@deepseek-ai/*` value import of its own (the profile loader
 * supplies those names, and every extra one is another way for the plugin to
 * fail to load). Validation is therefore explicit and fails loud, naming the
 * offending key, which is what the loader's own schema would have done.
 *
 * @module dsh-ops/config
 */
/**
 * Keys only the removed FastCtx surface read. Existing rows still carry them
 * (the bundle patch wrote `enableShellTools` and `toolCallTimeoutMs` into every
 * file row), so they stay accepted and type-checked, are never returned, and
 * config update 2 removes them from saved rows (`lib/config-updates.js`).
 */
export declare const LEGACY_FASTCTX_KEYS: readonly string[];
export declare const CORE_CONFIG_KEYS: readonly string[];
/** How the plugin treats the host's own shell tools. */
export declare const SHELL_POLICIES: string[];
/** Host tool names the `deny-host-shell` policy refuses by default. */
export declare const DEFAULT_DENIED_HOST_TOOLS: string[];
import type { DiskConfig } from './disk/ownership.js';
export { ConfigError } from './config-error.js';
/**
 * Retention policy for the result-cache roots under the system temp directory.
 *
 * The native quota (100 MiB per cache root) is a per-nonce limit and never a global budget, so
 * the aggregate limits below are the only thing that surfaces a machine accumulating one root per
 * session. They are reporting thresholds: the sweep never deletes a root that still holds snapshot
 * data, so both limits default to 0 and merely mark over-budget roots as blocked.
 */
export interface ResultCacheConfig {
    /** Aggregate root count; exceeding it marks roots over budget, it never deletes data. */
    maxRoots: number;
    /** Aggregate byte count; exceeding it marks roots over budget, it never deletes data. */
    maxTotalBytes: number;
    /** Minimum idle time before a root is touched; 0 disables the grace period. */
    maxAgeMs: number;
    /** Whether the start-up/shutdown sweep may remove anything at all. */
    sweepEnabled: boolean;
}
/** Shipped retention defaults; `cordis.patch.yml` repeats them and must stay equal. */
export declare const DEFAULT_RESULT_CACHE: ResultCacheConfig;
/** The resolved configuration, with every default applied. */
export interface ResolvedConfig {
    configUpdateVersion: number;
    binaryPath: string | undefined;
    required: boolean;
    denyCredentialReads: boolean;
    /** Whether the host may prepare the optional index cache directory. */
    indexCache: boolean;
    shellPolicy: 'advise' | 'deny-host-shell';
    deniedHostTools: string[];
    promptPolicy: boolean;
    extraGuidance: string;
    bashPath: string | undefined;
    publishBashTool: boolean;
    allowSystemShellFallback: boolean;
    downloadGuard: DownloadGuardConfig;
    /** Spill files older than this many days are evicted; 0 reports only. */
    spillRetentionDays: number;
    /** Total retained spill bytes allowed, in MiB; 0 means no budget. */
    spillTotalBudgetMiB: number;
    /** Whether an active component runs automatic bounded spill passes. */
    spillSweepEnabled: boolean;
    resultCache: ResultCacheConfig;
    disk: DiskConfig;
}
/**
 * Operator configuration for the download guard.
 *
 * Empty by default: an unconfigured install must behave exactly as it did
 * before this feature existed. The guard only refuses a call once the operator
 * has named a downloader that is strictly better than the one the model picked.
 */
export interface DownloadGuardConfig {
    /** Command template with `{url}` (required to act) and optional `{file}`. */
    template: string;
    shell?: 'bash' | 'pwsh';
}
/**
 * Validate one plugin row's config.
 * @param {unknown} rawConfig - the `config` value from the loader row.
 * @returns {ResolvedConfig} the resolved configuration.
 */
export declare function resolveConfig(rawConfig?: unknown): ResolvedConfig;
/**
 * Validate the `resultCache` block.
 *
 * Absent is the normal state and resolves to the shipped defaults. A malformed block fails loud
 * and names the offending key, matching the rest of this file, because a budget typo that silently
 * became "unlimited" is the failure mode this feature exists to remove.
 * @param rawConfig - the raw `resultCache` value, or undefined.
 * @returns the resolved retention policy.
 */
export declare function resolveResultCacheConfig(rawConfig: unknown): ResultCacheConfig;
export { resolveHidingConfig } from './official-tool-config.js';
/** Independent PTC row configuration uses the same central validation entry point. */
export { parsePtcConfig as resolvePtcConfig } from './ptc/config.js';
export { resolveDiscoveryConfig } from './discovery/config.js';
