export function gateConsumer(config, switches, pwsh7Link) {
    return { ...config,
        shell: config.shell && switches.bash,
        hidePwsh: config.hidePwsh && config.shell && switches.bash && switches.hidePwsh && !pwsh7Link,
        replaceOfficial: config.replaceOfficial && switches.hideOfficialTools,
        discovery: config.discovery && switches.dynamicTools,
        native: { ...config.native, enabled: config.native.enabled && switches.dynamicTools },
    };
}
