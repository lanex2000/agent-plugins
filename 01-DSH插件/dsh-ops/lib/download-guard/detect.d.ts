/**
 * Detect a shell call that writes downloaded bytes to a local file.
 *
 * WHY THIS IS DETECTION ONLY
 *
 * Deciding what to DO about such a call is a policy question and lives in
 * `./policy.ts`; this module answers one narrow, testable question: given a
 * command string, does it look like a download that lands on disk?
 *
 * FALSE NEGATIVES ARE CHEAPER THAN FALSE POSITIVES
 *
 * Missing a download leaves the status quo: the command runs as it always did.
 * Refusing an ordinary command breaks a working session and is visible to the
 * user. Every rule below therefore requires a WRITE signal — a flag that names
 * an output file — and never fires merely because the text mentions a
 * downloader. That distinction is not theoretical: a rule matching the bare
 * word `download` refused a legitimate `node download.cjs --help`, because in a
 * shell `node download.cjs` and `aria2-dl.js something` are indistinguishable
 * strings.
 *
 * @module dsh-ops/download-guard/detect
 */
/** What matched, and where the bytes appear to be going. */
export interface DownloadHit {
    /** Short machine name of the matched rule, for tests and refusal text. */
    rule: string;
    /** The URL the command appears to fetch, when one is visible in the text. */
    url?: string;
    /** The local file the command appears to write, when one is visible. */
    target?: string;
}
/**
 * Split a command line into sub-commands on unquoted `;`, `&&`, `||`, `|` and
 * newlines, so a download buried after an unrelated `cd` is still examined on
 * its own.
 *
 * Quotes are tracked so a separator inside them does not split: `echo "a;b"`
 * is one sub-command. This is not a full shell parser and does not try to be —
 * it only has to be conservative in the direction that avoids false positives.
 *
 * @param command - the raw command string.
 * @returns one trimmed string per sub-command, separators removed.
 */
export declare function splitSubcommands(command: string): string[];
/**
 * Inspect one sub-command.
 *
 * @param segment - one sub-command from {@link splitSubcommands}.
 * @returns the hit, or undefined when the command does not write a download.
 */
export declare function inspectSegment(segment: string): DownloadHit | undefined;
/**
 * Inspect a whole command line, sub-command by sub-command.
 *
 * @param command - the raw `command` argument of a shell tool call.
 * @returns the first download hit, or undefined.
 */
export declare function inspectCommand(command: unknown): DownloadHit | undefined;
