/** Bounded worker transport shared by fixed-file and confined execution policies. */
import type { SubprocessRuntime } from '../adapter/dsh/types.js';
export interface WorkerExchange {
    exitCode: number | null;
    interrupted: boolean;
    readers: boolean;
    lossy: boolean;
    stderr: string;
    value?: Record<string, unknown>;
    invalid?: 'json' | 'shape';
}
export declare function exchange(subprocess: SubprocessRuntime, spec: Parameters<SubprocessRuntime['spawn']>[0], started?: () => void): Promise<WorkerExchange>;
