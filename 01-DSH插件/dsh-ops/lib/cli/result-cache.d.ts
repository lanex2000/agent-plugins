/**
 * `dsh-ops result-cache`: report and reclaim result-cache roots under the temp directory.
 *
 * The collector is the same bounded sweep the plugin runs at start-up and shutdown, so the
 * command cannot disagree with the product about what is reclaimable. `status` never removes
 * anything; `reclaim` is a dry run until `--apply` is passed, mirroring `bash-runtime clean-cache`.
 *
 * @module dsh-ops/cli/result-cache
 */
import { DEFAULT_RESULT_CACHE } from '../config.js';
/** Options accepted by the result-cache command. */
export interface ResultCacheCommandOptions {
    /** Perform the planned removals; without it `reclaim` is a dry run. */
    apply?: boolean;
    /** Print the machine-readable report instead of the human summary. */
    json?: boolean;
    /** A JSON file holding the `dsh-ops` row config, as `dsh-ops ladder --config` accepts one. */
    configFile?: string;
}
/**
 * Run one result-cache command.
 * @param action - `status` or `reclaim`.
 * @param options - apply/json/config-file inputs.
 * @returns the process exit code.
 */
export declare function commandResultCache(action?: string, options?: ResultCacheCommandOptions): number;
export { DEFAULT_RESULT_CACHE };
