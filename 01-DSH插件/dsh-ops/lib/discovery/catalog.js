/** Read-only view of the existing Native discovery pool, never a second registry. */
import { capability } from '../capabilities/registry.js';
import { DISCOVERY_TERMS } from '../capabilities/discovery.js';
import { publicToolName } from '../policy.js';
/** Inputs must already be filtered by scope, configuration, readiness and visibility. */
export function nativeCatalog(builtins, providers, callable = new Set()) {
    const state = (name) => callable.has(name) ? 'callable' : 'discoverable';
    return [
        ...builtins.flatMap(builtin => {
            const metadata = capability(builtin);
            if (!metadata || !metadata.presentations.some(mode => mode === 'native'))
                return [];
            const description = 'nativeProjection' in metadata && metadata.nativeProjection
                ? metadata.nativeProjection.description : 'description' in metadata ? metadata.description : '';
            const name = publicToolName(builtin);
            return [{ name, task: description, search: DISCOVERY_TERMS[builtin], state: state(name), builtin }];
        }),
        ...providers.map(provider => {
            const { definition, search } = provider.capability;
            return { name: definition.name, task: definition.description, search, state: state(definition.name), provider };
        }),
    ];
}
