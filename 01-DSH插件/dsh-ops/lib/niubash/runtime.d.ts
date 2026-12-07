export interface NativeShellRuntime {
    file: string;
    env: NodeJS.ProcessEnv;
}
export declare function isNiubashExecutable(file: string): boolean;
export declare function niubashPreparedRoot(env?: NodeJS.ProcessEnv): string;
/** Mount-time selection: synchronous, read-only and content-free, so every mode may ask. */
export declare function selectNiubash(file: string): string;
/** Windows scanners can briefly hold a new executable without delete sharing. Only this
 * publication rename backs off (10 s at most); preparation and commands are never retried.
 * False means a racing preparer published the target first.
 */
export declare function publishNiubashVersion(from: string, to: string, { platform, rename, now, wait, }?: {
    platform?: NodeJS.Platform;
    rename?: (from: string, to: string) => Promise<void>;
    now?: () => number;
    wait?: (ms: number) => Promise<unknown>;
}): Promise<boolean>;
/** Reuse or build one version outside the package and workspace, sharing no inode with the source.
 * A damaged version is moved aside and rebuilt once. Independent processes publish by directory
 * rename; the loser uses the winner's tree.
 */
export declare function prepareNiubashVersion(source: string, target: string, { retireOthers }?: {
    retireOthers?: boolean;
}): Promise<string>;
/** Command-time runtime for a selected payload. Host workspace labeling must never reach an
 * executable through the workspace or a junction into it, so the prepared root is checked first.
 */
export declare function prepareNiubash(selected: string, inheritedPath: string | undefined, signal: AbortSignal, { workspaceRoot, env }?: {
    workspaceRoot?: string;
    env?: NodeJS.ProcessEnv;
}): Promise<NativeShellRuntime>;
export declare function niubashCandidates(bundleRoot: string, env: NodeJS.ProcessEnv): {
    file: string;
    source: string;
}[];
