/** Global gates operate on validated consumer plans; saved intent never becomes invalid. */
import type { IntegrationConfig } from './options.js';
export interface ConsumerSwitches {
    bash: boolean;
    hidePwsh: boolean;
    hideOfficialTools: boolean;
    dynamicTools: boolean;
}
export declare function gateConsumer(config: IntegrationConfig, switches: ConsumerSwitches, pwsh7Link: boolean): IntegrationConfig;
