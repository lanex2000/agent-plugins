/** Retained pre-single-row component behavior; never part of the current composition root. */
import type { Context } from '../adapter/dsh/types.js';
type Component = 'shell' | 'file';
export declare function applyComponent(root: Context, rawConfig: unknown, component: Component): void;
export {};
