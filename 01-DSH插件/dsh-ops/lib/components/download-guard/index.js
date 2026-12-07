import { resolveConfig } from '../../config.js';
import { inspectCommand } from '../../download-guard/detect.js';
import { decideDownload } from '../../download-guard/policy.js';
import { BASH_TOOL } from '../../policy.js';
export const name = 'dsh-ops-download-guard';
/** Shell tools whose `command` argument is worth inspecting. */
const SHELL_TOOLS = new Set([BASH_TOOL, 'bash', 'pwsh', 'pwsh_persistent', 'shell']);
/**
 * Mount the row.
 *
 * @param ctx - the row's cordis context.
 * @param rawConfig - the row's config, validated by `resolveConfig`.
 */
export function apply(ctx, rawConfig) {
    const config = resolveConfig(rawConfig);
    const guard = config.downloadGuard;
    // Nothing configured: register nothing at all, so an install that never opted
    // in pays no listener and no per-call work.
    if (guard.template.trim() === '')
        return;
    ctx.on('tools/pre-execute', async (exec, next) => {
        const toolName = typeof exec?.name === 'string' ? exec.name : '';
        if (!SHELL_TOOLS.has(toolName))
            return next();
        const args = exec?.arguments;
        if (args === null || typeof args !== 'object')
            return next();
        // File contents are not present in this call; do not read or guess them.
        if (typeof args.script_path === 'string' && args.script_path !== '')
            return next();
        let decision;
        try {
            const command = args.command;
            const hit = inspectCommand(command);
            decision = decideDownload(hit, guard, typeof command === 'string' ? command : '');
        }
        catch {
            // A detector bug must never block an unrelated command.
            return next();
        }
        if (decision.kind === 'allow')
            return next();
        return { kind: 'deny', reason: decision.reason, info: decision.info };
    });
}
