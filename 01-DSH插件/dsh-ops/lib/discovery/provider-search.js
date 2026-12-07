import { ranked } from './ranking.js';
export function searchProviders(query, pool, maximum) {
    return ranked(query, pool, row => row.capability.definition.name, row => `${row.capability.definition.description} ${row.capability.search}`, maximum);
}
