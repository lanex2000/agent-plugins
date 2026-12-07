/**
 * `dsh-ops/download-guard` row: refuse a shell download that writes to disk and
 * name the operator's faster downloader instead.
 *
 * WHY THIS IS A ROW AND NOT PART OF A MODE
 *
 * It changes what the model is allowed to do, so it must be switchable on its
 * own. Mounting it as a row means disabling it in the profile tears its
 * listener down through the normal fiber lifecycle, with no extra flag to keep
 * in sync.
 *
 * WHY THE LISTENER ALLOWS BY DEFAULT
 *
 * With no `downloadGuard.template` configured this row registers nothing at
 * all. That is deliberate: the plugin ships to installs that never asked for a
 * download policy, and silently refusing their `curl -o` would be a regression
 * they did not choose. The whole decision lives in `./policy.ts`, which returns
 * `allow` until the operator names a downloader.
 *
 * @module dsh-ops/components/download-guard
 */
import type { Context } from '../../adapter/dsh/types.js';
export declare const name = "dsh-ops-download-guard";
/**
 * Mount the row.
 *
 * @param ctx - the row's cordis context.
 * @param rawConfig - the row's config, validated by `resolveConfig`.
 */
export declare function apply(ctx: Context, rawConfig?: unknown): void;
