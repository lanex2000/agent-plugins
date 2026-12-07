/** Legacy Loader entry; the generic controller is kept separate from preset policy. */
import type { Context } from '../adapter/dsh/types.js';
export type { DiscoveryGate } from './controller.js';
export { mountDiscovery } from './controller.js';
export declare const name = "dsh-ops-discovery";
export declare function apply(root: Context, raw: unknown, gate?: import('./controller.js').DiscoveryGate): void;
