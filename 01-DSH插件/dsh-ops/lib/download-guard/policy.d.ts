/**
 * Turn a detection result into a decision, using operator configuration.
 *
 * WHY THE FORWARDER IS CONFIGURATION, NOT CODE
 *
 * A guard that hardcodes one downloader is only useful on the machine it was
 * written for. The plugin therefore never names a downloader: the operator
 * supplies a command template, and every part of the refusal text is derived
 * from it. With no template configured the guard stays out of the way
 * entirely — a default that refuses work the operator never asked to change
 * would be worse than the slow download it prevents.
 *
 * @module dsh-ops/download-guard/policy
 */
import type { DownloadHit } from './detect.js';
/**
 * One configured forwarder.
 *
 * `template` is the whole command, with `{url}` and `{file}` replaced by the
 * detected values. A template is used verbatim otherwise, so it can carry any
 * flags the operator's downloader needs.
 */
export interface ForwarderConfig {
    /** The command to suggest, containing `{url}` and optionally `{file}`. */
    template: string;
    /** Syntax of the configured alternative, independent of the original tool. */
    shell?: 'bash' | 'pwsh';
}
/** What the guard decided for one call. */
export type DownloadDecision = {
    kind: 'allow';
} | {
    kind: 'deny';
    reason: string;
    info: {
        name: string;
        code: string;
    };
};
/**
 * Render the forwarder command for one hit.
 *
 * `{url}` is required because a template without it cannot identify what to
 * download. `{file}` is optional: a downloader that derives the name from the
 * URL does not need it. When the hit has no visible target but the template
 * asks for one, the placeholder is left intact rather than replaced with a
 * guess, so the operator can see why it was not filled.
 *
 * @param template - the configured command template.
 * @param hit - the detection result.
 * @returns the command to show the model.
 */
export declare function renderForwarder(template: string, hit: DownloadHit, shell?: 'bash' | 'pwsh'): string;
/**
 * Build the refusal text.
 *
 * The shape follows the host's own refusals: what was refused, why it matters,
 * and the exact command that does it better. A refusal that does not name a
 * working alternative just moves the problem to the model.
 *
 * @param hit - the detection result.
 * @param template - the configured forwarder template.
 * @param command - the original command, for context.
 * @returns the refusal reason.
 */
export declare function refusalReason(hit: DownloadHit, template: string, command: string, shell?: 'bash' | 'pwsh'): string;
/**
 * Decide what to do with one inspected call.
 *
 * @param hit - the detection result, when the command looks like a download.
 * @param config - the operator's forwarder configuration, when configured.
 * @param command - the original command text.
 * @returns the decision.
 */
export declare function decideDownload(hit: DownloadHit | undefined, config: ForwarderConfig | undefined, command: string): DownloadDecision;
