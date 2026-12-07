/** Remove the legacy Everyone deny ACE and READONLY attributes before replacement/deletion.
 * Failures surface through the subsequent filesystem operation.
 */
export declare function unsealDirectorySync(directory: string, options?: {
    platform?: NodeJS.Platform;
}): void;
