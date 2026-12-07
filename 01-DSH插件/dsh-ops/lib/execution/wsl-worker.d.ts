import type { SubprocessRuntime } from '../adapter/dsh/types.js';
import type { WorkerInvokeConfig } from './boundary.js';
import type { RuntimeOptions } from './runtime.js';
import { workerEnvelope } from './protocol.js';
type Envelope = ReturnType<typeof workerEnvelope>;
type Attempt = {
    handled: true;
    value: Record<string, unknown>;
} | {
    handled: false;
    remainingMs: number;
};
export declare function tryWslRead(subprocess: SubprocessRuntime, file: string, envelope: Envelope, cwd: string, signal: AbortSignal, sameAuthority: () => boolean, config?: WorkerInvokeConfig, options?: RuntimeOptions): Promise<Attempt>;
export {};
