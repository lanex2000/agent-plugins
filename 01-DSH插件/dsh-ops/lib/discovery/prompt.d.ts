import type { NativeCatalogEntry } from './catalog.js';
/** Native only: callers must verify the actual loader is visible in this assembly. */
export declare function renderNativeDirectory(catalog: readonly NativeCatalogEntry[]): string;
