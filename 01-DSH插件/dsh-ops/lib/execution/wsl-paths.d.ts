export declare function wslPath(value: string): {
    distro: string;
    root: string;
    file: string;
} | undefined;
export declare function windowsDrive(value: string): string | undefined;
export declare function linuxPath(value: string, distro: string, drives: ReadonlyMap<string, string>): string | undefined;
export declare function cursorIdentity(distro: string, digest: string): string;
export declare function unwrapCursor(value: unknown, identity: string): string | undefined;
export declare function wrapCursor(value: string, identity: string): string;
/** Only documented path slots are converted; grep text can contain arbitrary POSIX paths. */
export declare function windowsResult(value: Record<string, unknown>, uncRoot: string, tool: string): Record<string, unknown>;
/** Inline range/page coverage may be partial; byte-clipped capture must stay on Windows storage. */
export declare function inlineWslResult(value: Record<string, unknown>, tool: string, maxBytes: number): boolean;
