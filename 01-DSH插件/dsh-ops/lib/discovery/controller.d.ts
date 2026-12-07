/** Stable Native discovery definitions with next-step conditional admission. */
import type { Agent, Context } from '../adapter/dsh/types.js';
export interface DiscoveryGate {
    allows(agent: Agent): boolean;
    watch?(notify: () => void): () => void;
    guidance?: boolean;
    extraGuidance?: string;
    extraGuidanceOwner?(agent: Agent): boolean;
    residentTools?(agent: Agent): ReadonlySet<string> | readonly string[];
    external?: {
        allowed: readonly string[];
        alwaysLoaded: readonly string[];
        disabled: readonly string[];
    };
}
/** Mount the selected consumer's complete pool once; selection never changes registration identity. */
export declare function mountDiscovery(root: Context, raw: unknown, gate: DiscoveryGate): void;
