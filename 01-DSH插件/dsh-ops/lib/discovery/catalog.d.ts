import type { DiscoverableName } from './config.js';
import type { Provider } from './providers.js';
export interface NativeCatalogEntry {
    readonly name: string;
    readonly task: string;
    readonly search: string;
    readonly state: 'callable' | 'discoverable';
    readonly builtin?: DiscoverableName;
    readonly provider?: Provider;
}
/** Inputs must already be filtered by scope, configuration, readiness and visibility. */
export declare function nativeCatalog(builtins: readonly DiscoverableName[], providers: readonly Provider[], callable?: ReadonlySet<string>): NativeCatalogEntry[];
