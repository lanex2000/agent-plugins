/** Single-row composition root. All presets consume the same assembly pipeline. */
import type { Context } from './adapter/dsh/types.js';
export { Config } from './settings/merged.js';
export { applyComponent } from './legacy/host.js';
export declare const name = "dsh-ops";
/**
 * Package-root entry: the single row the bundle inserts.
 *
 * Every feature the row enables is mounted from this one fiber with its own
 * validated slice. Disabling a feature and saving the row remounts the fiber, so
 * its effects are torn down exactly like the old per-row switches did. The TUI
 * link keeps its optional host service: an absent `tuiPanels` leaves that
 * desktop feature pending instead of blocking the tools.
 */
export declare function apply(root: Context, rawConfig: unknown): Promise<void>;
