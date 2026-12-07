/** Resolve only host-owned anchors; caller-selected descendants retain native no-follow checks. */
import type { SandboxExecutionPolicy } from './adapter/dsh/types.js';
export declare function inside(root: string, target: string): boolean;
export declare function canonicalAnchor(root: string): string;
/** Never realpath a model-selected parent or leaf, even if it already exists. */
export declare function anchoredPath(target: string, anchors: readonly string[]): string;
/** Explicit grants must name existing physical directories, matching DSH 0.2.2. */
export declare function additionalWriteRoots(policy: Pick<SandboxExecutionPolicy, 'additionalWritableRoots'>): string[];
export declare function sessionAnchors(policy: Pick<SandboxExecutionPolicy, 'workspaceRoot' | 'additionalWritableRoots'>, cwd?: string): string[];
/** Compare every host-owned authority field before admitting a prepared action. */
export declare function sameAuthority(left: SandboxExecutionPolicy, right: SandboxExecutionPolicy): boolean;
/** Trusted fixed file operations accept the workspace, explicit grants and private session temp. */
export declare function fileWriteRoots(policy: SandboxExecutionPolicy, privateTemp: string, cwd?: string): string[];
