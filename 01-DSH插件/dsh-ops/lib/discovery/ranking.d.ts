/** Shared metadata scoring: all providers compete in one pool before applying the result limit. */
export declare function ranked<T>(query: string, pool: readonly T[], name: (item: T) => string, text: (item: T) => string, maximum: number): T[];
