import { applyMode } from '../../presets/builtin.js';
import { modeConfigForm } from '../../presets/config.js';
import { retired as retiredLegacyRow } from '../../settings/legacy.js';
export const name = 'dsh-ops-mode-cordis';
export const Config = modeConfigForm('cordis');
export function apply(ctx, config) {
    if (retiredLegacyRow(ctx, 'cordis'))
        return;
    applyMode(ctx, config, 'cordis');
}
