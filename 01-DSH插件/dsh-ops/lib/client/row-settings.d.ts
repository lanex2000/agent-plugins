import type { SettingsProps } from './forms.js';
import type { PluginInstaller } from './detail.js';
import type { RuntimeRemote } from '../settings/runtime-contract.js';
export declare function RowSettings(props: SettingsProps & {
    pwsh7Installed?: boolean;
    plugins?: PluginInstaller;
    api: RuntimeRemote;
}): import("react/jsx-runtime").JSX.Element;
