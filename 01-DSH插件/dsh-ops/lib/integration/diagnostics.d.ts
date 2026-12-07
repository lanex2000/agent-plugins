/** Read-only operator diagnostics for the current scope; no execution or selection side effects. */
import type { Context, Agent } from '../adapter/dsh/types.js';
import type { PublicationGate } from '../publication/types.js';
import { type RuntimeVersion } from '../adapter/dsh/runtime-version.js';
export interface Diagnostic extends RuntimeVersion {
    preset?: string;
    state: 'not-selected' | 'disabled' | 'ready' | 'degraded';
    tools: string[];
    issues: {
        code: string;
        message: string;
    }[];
    external: {
        name: string;
        state: 'disabled' | 'unavailable' | 'active' | 'pending' | 'available';
    }[];
}
export { observeSelection } from '../discovery/observations.js';
export declare function diagnose(ctx: Context, agent: Agent): Promise<Diagnostic>;
/** A real Desktop-accessible tool, not an offline binary-presence probe. */
export declare function mountDiagnostics(root: Context, gate: PublicationGate): void;
