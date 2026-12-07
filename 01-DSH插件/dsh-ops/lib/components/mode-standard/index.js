import { applyMode } from '../../presets/builtin.js';
import { modeConfigForm } from '../../presets/config.js';
import { retired as retiredLegacyRow } from '../../settings/legacy.js';
export const name = 'dsh-ops-mode-standard';
export const Config = modeConfigForm('standard');
export function apply(ctx, config) {
    if (retiredLegacyRow(ctx, 'standard'))
        return;
    applyMode(ctx, config, 'standard');
}
