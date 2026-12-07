/** Inputs of one `disk status` invocation. */
export interface DiskCommandOptions {
    action?: string;
    json?: boolean;
    configFile?: string;
    workspace?: string;
}
/**
 * Run `disk status`.
 * @param options - argv values.
 * @returns the exit code: 0 with a report, 2 for an unknown subcommand, 1 when the config or report failed.
 */
export declare function commandDisk(options?: DiskCommandOptions): number;
