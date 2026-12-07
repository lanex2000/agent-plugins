/** Only our exact version namespace and real directories are cleanup candidates. */
export declare function preparedNiubashEntries(current: string): string[];
/** Rename a live name once before deletion: a Windows image/sharing lock refuses it and leaves the
 * sibling for the next host start. A `.retired-` name is already out of use and is removed in place:
 * renaming it again while another process deletes it splits one tree across two names, and
 * `rmSync` with `force` reports success for the half it no longer finds.
 */
export declare function retirePreparedNiubash(directory: string): boolean;
/** The first successful preparation in a process keeps only its current version; busy siblings never fail it. */
export declare function reclaimPreparedNiubash(current: string): void;
