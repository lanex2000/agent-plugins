export declare const WORKER_TIMEOUT_MS = 30000;
export declare const WORKER_OUTPUT_BYTES: number;
export declare const INDEX_CACHE_MODE = 448;
/** The file-system calls index-cache preparation needs; injectable for tests. */
export interface IndexCacheFs {
    mkdir(path: string, options: {
        recursive: true;
        mode: number;
    }): void;
    chmod(path: string, mode: number): void;
    lstat(path: string): {
        isDirectory(): boolean;
        isSymbolicLink(): boolean;
    };
    realpath(path: string): string;
}
/**
 * Resolves and prepares the optional index cache directory.
 *
 * Disabled unless the operator turned `indexCache` on. The path is inspected
 * before anything is created or chmod'ed: an existing symlinked `dsh-ops` or
 * `index-cache` (or a path that resolves outside the home) is refused without
 * touching its target, because `chmod` follows a symlink. Every failure (no
 * home, EACCES, ENOSPC, a path that is not a directory) returns `null`: indexing
 * is an optimisation, never a reason for a search to fail, and the worker keeps
 * walking whenever the field is absent. On POSIX the mode is forced after
 * `mkdir` so an existing directory with a wider mode is narrowed, not trusted;
 * on Windows Node cannot set an ACL, so the directory inherits the
 * `%USERPROFILE%` ACL and only the read-only attribute is controlled. A
 * same-user swap of the path between the inspection and the chmod is outside
 * this best-effort check; the final `realpath` assertion still rejects a cache
 * that does not resolve to the home.
 * @param {object} [options] - enable switch, home override and test fs.
 * @returns {string | null} the cache directory, or `null` to omit the field.
 */
export declare function indexCacheDir(options?: {
    enabled: boolean;
    home?: string;
    fs?: IndexCacheFs;
}): string | null;
export declare function indexCacheRequest(options?: {
    enabled: boolean;
    home?: string;
    fs?: IndexCacheFs;
}): {
    cache_dir?: string;
};
export interface WorkerStorage {
    root: string;
    authorityId: string;
    allowedTools: string[];
    windowsWriteSid?: string;
}
export declare function workerEnvelope(component: 'file' | 'ptc', request: Record<string, unknown>, timeoutMs?: number | null, storage?: WorkerStorage): {
    storage?: WorkerStorage | undefined;
    version: number;
    requestId: `${string}-${string}-${string}-${string}-${string}`;
    component: "file" | "ptc";
    budget: {
        timeoutMs: number;
        maxBytes: number;
    };
    request: Record<string, unknown>;
};
