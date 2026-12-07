interface BashRuntimeCommandOptions {
    force?: boolean;
    dryRun?: boolean;
    yes?: boolean;
    json?: boolean;
    sweep?: boolean;
    configFile?: string;
    allHostsStopped?: boolean;
    /** Explicit Git Bash/MSYS executable for `git`; scanning is used when omitted. */
    path?: string;
}
export declare function commandBashRuntime(action?: string, options?: BashRuntimeCommandOptions): number;
export {};
