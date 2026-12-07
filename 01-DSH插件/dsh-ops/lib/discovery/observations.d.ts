/** Read-only discovery observations; diagnostics consume this state, never own its lifecycle. */
import type { Context, Agent } from '../adapter/dsh/types.js';
export declare function observeSelection(ctx: Context, agent: Agent, pending: ReadonlySet<string>): () => void;
export declare function pendingSelection(ctx: Context, agent: Agent): ReadonlySet<string> | undefined;
