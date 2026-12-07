import type { Agent } from './types.js';
type Host = {
    get(name: never): unknown;
};
export interface DirectoryBasis {
    cwd: string;
    source: 'workingDirectory';
}
/** Snapshot once per call. An installed but failing service never falls back to stale state. */
export declare function resolveSessionDirectory(ctx: Host, agent: Agent | undefined, signal?: AbortSignal): Promise<DirectoryBasis>;
/** Discovery cache identity is synchronous; execution still validates with ensure(). */
export declare function currentSessionDirectory(ctx: Host, agent: Agent): string;
export {};
