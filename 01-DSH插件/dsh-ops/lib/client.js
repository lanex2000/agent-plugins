window.__ModuleLoader__.load({id:"dsh-ops",factory:(require)=>{
const modules={"settings/runtime-contract.js":{imports:{},run(module,exports,require){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.RUNTIME_REMOTE = exports.RUNTIME_DESCRIPTORS = exports.parseSource = exports.parseAction = exports.BASH_SOURCES = exports.RUNTIME_ACTIONS = void 0;
exports.parseSelection = parseSelection;
exports.RUNTIME_ACTIONS = ['install-bash', 'remove-bash', 'upgrade-pwsh'];
/** The executors an operator may choose: the packaged Niubash rung, or a Git Bash/MSYS executable. */
exports.BASH_SOURCES = ['niubash', 'git'];
const codec = (name, parse) => ({
    mode: 'strict', typeSymbol: `dsh-ops#${name}`, create: () => ({ parse }),
});
function enumValue(value, choices) {
    if (typeof value !== 'string' || !choices.includes(value))
        throw new Error(`Expected one of: ${choices.join(', ')}`);
    return value;
}
const parseAction = (value) => enumValue(value, exports.RUNTIME_ACTIONS);
exports.parseAction = parseAction;
const parseSource = (value) => enumValue(value, exports.BASH_SOURCES);
exports.parseSource = parseSource;
/**
 * Validate one selection request. `path` is only meaningful for `git`, so a
 * request that carries it beside `niubash` is refused instead of ignored.
 * @param value - the wire value.
 * @returns the parsed request.
 */
function parseSelection(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('Expected a selection object');
    const record = value;
    for (const key of Object.keys(record)) {
        if (key !== 'source' && key !== 'path')
            throw new Error(`unexpected selection key ${JSON.stringify(key)}`);
    }
    const source = (0, exports.parseSource)(record.source);
    if (record.path === undefined)
        return { source };
    if (typeof record.path !== 'string')
        throw new Error('path must be a string');
    if (source !== 'git')
        throw new Error('path applies only to the git source');
    return { source, path: record.path };
}
function planId(value) {
    if (typeof value !== 'string' || !/^[a-f0-9-]{36}$/.test(value))
        throw new Error('Expected a current runtime plan identifier');
    return value;
}
const jsonResult = codec('RuntimeResult', value => value);
function method(name, parameter, cancellable = false) {
    return { id: `dsh-ops#opsSettings/${name}`, service: 'opsSettings', namespace: 'opsSettings', method: name,
        invocation: { kind: 'direct' }, result: jsonResult,
        parameters: parameter ? [{ name: parameter.wire, wire: parameter.wire, source: 'json', codec: parameter.codec }] : [],
        ...(cancellable ? { cancellation: { parameter: 'signal' } } : {}),
    };
}
exports.RUNTIME_DESCRIPTORS = Object.freeze([
    method('snapshot'), method('plan', { wire: 'action', codec: codec('RuntimeAction', exports.parseAction) }),
    method('select', { wire: 'selection', codec: codec('BashSelection', parseSelection) }),
    method('execute', { wire: 'id', codec: codec('RuntimePlanId', planId) }, true),
    method('applyDefaultPreset'),
]);
exports.RUNTIME_REMOTE = Object.freeze({ package: 'dsh-ops', descriptors: exports.RUNTIME_DESCRIPTORS });

}},
"client/locales.js":{imports:{},run(module,exports,require){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.PLAN_KEYS = exports.zh = exports.en = void 0;
exports.en = {
    ptcFilesRequired: 'Typed PTC requires file capabilities; use resident tools to control startup APIs.',
    shellOffClears: 'Turning Bash off preserves its executor settings and suspends host-shell hiding until re-enabled.',
    customPreset: 'Custom preset', swFiles: 'Enable built-in file capabilities', swPromptPolicy: 'Publish routing guidance',
    rowSummary: 'Configure resident tools, dynamic loading and shells per preset; Minimal has no resident-tool option.',
    groupGlobal: 'Bundle switches',
    groupGlobalHint: 'The four gates apply the same-named switch in every preset below; the default agent preset has its own action on the status card.',
    globalBashHint: 'Master switch: with this off no preset publishes ops_bash.',
    globalHidePwshHint: 'Master switch: with this off no preset hides the host pwsh.',
    hideOfficialTools: 'Hide the official tools',
    hideOfficialToolsHint: 'When off, no preset hides the official file tools; OPS tools coexist with them.',
    swResidentTools: 'Enable resident OPS tools',
    swResidentToolsHint: 'Keep this preset’s baseline OPS tools loaded. Independent of dynamic tool loading; Bash has its own switch.',
    dynamicTools: 'Enable dynamic OPS tool loading',
    dynamicToolsHint: 'When off, no preset offers the discovery entry.',
    featureEnabled: 'Enabled',
    expandGroup: 'Expand', collapseGroup: 'Collapse',
    featureMinimal: 'Optimize the built-in Minimal preset',
    featureMinimalHint: 'Start dynamic tool loading while keeping the Minimal preset’s terse prompt style (the dynamic tool loading option must be on as well). Publishes Bash independently; Windows hides PowerShell by default only while Bash is available and pwsh7 linkage is off.',
    featureStandard: 'Optimize the built-in Standard preset',
    featureStandardHint: 'Add useful OPS tools to the built-in Standard preset and replace some built-in tools. Publishes Bash independently; Windows hides PowerShell by default only while Bash is available and pwsh7 linkage is off.',
    featurePtc: 'Optimize the built-in PTC preset',
    featurePtcHint: 'Add useful OPS tools to the built-in PTC preset and replace some built-in tools. Publishes Bash independently; Windows hides PowerShell by default only while Bash is available and pwsh7 linkage is off.',
    featureOpsPtc: 'Optimize the OPS PTC preset',
    featureOpsPtcHint: 'Inherits the PTC tool surface and enables batching-call context guidance. Publishes Bash independently; Windows hides PowerShell by default only while Bash is available and pwsh7 linkage is off.',
    featureCordis: 'Optimize the built-in Cordis preset',
    featureCordisHint: 'Add useful OPS tools to the built-in Cordis preset and replace some built-in tools. Publishes Bash independently; Windows hides PowerShell by default only while Bash is available and pwsh7 linkage is off.',
    featurePanel: 'Activity capture',
    featurePanelHint: 'Records OPS logs and reports for developer diagnosis; leaving it off does not affect normal use.',
    featureTui: 'TUI-OPS link',
    featurePwsh7Link: 'dsh-win-pwsh7 link',
    pwsh7ExplicitOffHint: 'Manually turned off: even with dsh-win-pwsh7 detected, the link will not switch itself back on.',
    featurePwsh7LinkHint: 'Keeps the host pwsh tool visible so dsh-win-pwsh7 can point it at pwsh 7; while on, every “Hide the host PowerShell” switch locks to off.',
    featureTuiHint: 'Plugin link: with both dsh-tui and dsh-ops installed, dsh-tui can show the OPS sidebar.',
    groupOther: 'Other', groupOtherHint: 'Activity capture and the TUI link.',
    swBash: 'Enable the Bash tool', swBashHint: 'Publishes ops_bash for this preset’s sessions.',
    swHidePwsh: 'Hide the host PowerShell', swHidePwshHint: 'Off keeps the host pwsh visible; with dsh-win-pwsh7 installed the pwsh tool points at pwsh7.',
    swHideOfficialToolsHint: 'Hides the official file tools this preset replaces. Applies only while the bundle switch is on.',
    swDynamicToolsHint: 'Offers the discovery entry to this preset. Applies only while the bundle switch is on.',
    unavailable: 'Enable this row with the built-in switch to edit its settings. A writable host profile is required.', loading: 'Loading host settings…',
    executorTitle: 'Bash executor',
    executorHint: 'One choice for every mode below: the Niubash payload that ships with the package, or a Git Bash/MSYS executable you name. Saving writes bashPath on the rows that publish Bash.',
    executorNiubash: 'Niubash (packaged default)',
    executorNiubashHint: 'Runs the payload shipped inside the package, or the copy provisioned under DSH_HOME. Saves no bashPath.',
    executorGit: 'Git Bash (explicit path)',
    executorGitHint: 'Saves bashPath with one exact executable. A path outside the scan is allowed as long as it is absolute and exists.',
    executorPath: 'Bash executable',
    executorPathPlaceholder: 'D:\\Program Files\\Git\\bin\\bash.exe',
    executorCandidates: 'Detected installations',
    executorNoCandidates: 'No Git Bash installation was detected. Enter an absolute path, or scan again after installing one.',
    executorScan: 'Scan again', executorCheck: 'Check this path',
    executorMixed: 'The saved mode rows disagree about the executor. Choosing one below unifies them on save.',
    executorAppliesOnSave: 'The choice applies when you save; the host validates the executable first.',
    engineNiubash: 'Niubash', engineMsys: 'Git Bash (MSYS)',
    sourceBundled: 'packaged payload', sourceProvisioned: 'provisioned copy', sourceConfig: 'explicit path',
    sourcePath: 'found on PATH', sourceWellKnown: 'well-known install',
    save: 'Save', reset: 'Reset', saved: 'Saved. The host reloaded this row.', rejected: 'The host refused this save. Reset to the latest saved values and review your changes.', saving: 'Saving…',
    runtime: 'Runtime', planInstallBash: 'Install the Niubash payload: the host downloads the pinned archive, verifies it, and keeps a managed copy under DSH_HOME.', planRemoveBash: 'Remove the Bash ops installed; other installations stay untouched.', planUpgradePwsh: 'Install or upgrade PowerShell 7 through winget.', planDownload: 'Download {url}',
    planVersion: 'Version: {version}; bytes: {bytes}; SHA-256: {sha}',
    planInstallInto: 'Install into {directory}',
    planStopJobs: 'Stop running Bash jobs before removal. Only the receipt-owned directories are listed below and will be deleted.',
    planVerified: 'The pinned archive and executable are verified. No profile setting is changed. Choose Niubash on the row page afterwards.',
    busySeconds: 'Working… {seconds}s elapsed; the host runs the phases.', resultApplied: 'The host applied the change.', resultFailed: 'The action did not complete: ',
    pwsh7PlanSource: 'Install dsh-win-pwsh7 from the npm registry into this profile.',
    pwsh7PlanVersion: 'Install dsh-win-pwsh7@{version} from the npm registry into this profile.',
    pwsh7PlanUnknown: 'The registry did not answer, so the version is unknown; the install can still be attempted.', pwsh7PlanRestart: 'Restart DSH afterwards; the pwsh tool switches to PowerShell 7 then.', installAction: 'Install', removeAction: 'Remove', runtimeTitle: 'Runtime status',
    summaryNiubashBundled: 'ops_bash runs on the Niubash payload shipped inside the package; nothing needs to be installed.',
    summaryNiubashProvisioned: 'ops_bash runs on the Niubash copy provisioned under DSH_HOME.',
    summaryNiubashConfigured: 'ops_bash runs on an explicitly configured Niubash payload.',
    summaryGitConfigured: 'ops_bash runs on the Git Bash named by bashPath.',
    summaryGitSystem: 'ops_bash runs on a Git Bash found by PATH or a well-known install location.',
    summaryMixed: 'The mode rows resolve different executors; each one is listed below.',
    summaryMissing: 'No usable Bash was resolved. Install the packaged payload below, or choose a Git Bash path on the row page.',
    summaryNoShell: 'No enabled mode publishes ops_bash; turn Bash on for the preset you use.',
    summaryNone: 'Waiting for the host runtime report.', pwsh7Plugin: 'dsh-win-pwsh7', pwsh7Present: 'Available', pwsh7Absent: 'Not installed', installPwsh7: 'Install dsh-win-pwsh7', pwsh7Installing: 'Installing… {seconds}s elapsed; the host runs the phases.',
    pwsh7Installed: 'Installed. Restart DSH and check again; reopening the configuration page turns the link on by detection.', pwsh7Failed: 'The installation did not complete:',
    pwsh7Hint: 'PowerShell 7 was not detected. dsh-win-pwsh7 is a separate plugin that points the pwsh tool at PowerShell 7; install it from the plugin market first.',
    runtimeHelp: 'The packaged payload needs no installation. Choosing an executor happens on the row page; a managed copy under DSH_HOME is optional, and removing one requires stopping Bash jobs first.',
    preview: 'Review this action', execute: 'Run this action', cancel: 'Cancel running action', dismiss: 'Close preview', busy: 'Working…',
    unknownEffect: 'Changes may have occurred. Inspect the installation before trying again.', noRuntime: 'Runtime controls require the host runtime services.',
    exitCode: 'Exit code',
    statusPlatform: 'Platform', statusExecutor: 'Executor', statusBashPath: 'Bash path', statusManaged: 'Managed copy', statusGit: 'Git Bash candidates', statusPwsh: 'PowerShell 7', statusPwshReady: 'Available', statusNone: 'None detected',
    refreshedAt: 'Refreshed at', redetect: 'Check again', redetecting: 'Checking…',
    defaultPresetTitle: 'Default agent preset',
    defaultPresetHint: 'Makes OPS (PTC) the preset new sessions start in. Nothing does this automatically: a restart, a remount and an unload all leave your own default alone, and this button is the only write.',
    defaultPresetAction: 'Make OPS (PTC) the default',
    defaultPresetBusy: 'Applying…',
    defaultPresetApplied: 'Done. New sessions now start in OPS (PTC).',
    defaultPresetNoUpdate: 'Nothing to do: new sessions already start in OPS (PTC).',
    defaultPresetUnavailable: 'The OPS (PTC) preset is not registered right now, so the default preset was not changed.',
    defaultPresetFailed: 'The default preset was not changed:',
};
exports.zh = {
    ptcFilesRequired: '类型化 PTC 必须启用文件能力；用常驻开关控制启动 API。',
    shellOffClears: '关闭 Bash 保留执行器设置，并暂停宿主 Shell 隐藏；重新启用后恢复。',
    customPreset: '自定义预设', swFiles: '启用内置文件能力', swPromptPolicy: '注入工具路由指导',
    rowSummary: '按预设独立配置常驻工具、动态加载与 Shell；极简模式不提供常驻工具选项。',
    groupGlobal: '总开关',
    groupGlobalHint: '前四个开关控制下方每个预设里的同名选项是否生效；默认 Agent 预设由状态卡上的按钮单独设置。',
    globalBashHint: '总开关：关闭后所有预设都不再发布 ops_bash。',
    globalHidePwshHint: '总开关：关闭后所有预设都不再隐藏宿主 pwsh。',
    hideOfficialTools: '隐藏原版工具',
    hideOfficialToolsHint: '关闭后没有任何预设会隐藏原版文件工具，OPS 工具与原版并存。',
    swResidentTools: '启用 OPS 常驻工具',
    swResidentToolsHint: '常驻加载该预设的基础 OPS 工具；与动态工具加载独立，Bash 由单独开关控制。',
    dynamicTools: '启用 OPS 动态工具加载',
    dynamicToolsHint: '关闭后没有任何预设提供发现入口。',
    featureEnabled: '启用',
    expandGroup: '展开', collapseGroup: '收起',
    featureMinimal: '优化原版极简模式',
    featureMinimalHint: '在保留极简模式极简提示词的风格下启动动态工具加载（需要启用动态工具加载选项同时开启）。独立发布 Bash；Windows 默认仅在 Bash 可用且未开启 pwsh7 联动时隐藏 PowerShell。',
    featureStandard: '优化原版标准模式',
    featureStandardHint: '为原版标准模式增加一些好用的 OPS 工具并替换部分原版工具。独立发布 Bash；Windows 默认仅在 Bash 可用且未开启 pwsh7 联动时隐藏 PowerShell。',
    featurePtc: '优化原版 PTC 模式',
    featurePtcHint: '为原版 PTC 模式增加一些好用的 OPS 工具并替换部分原版工具。独立发布 Bash；Windows 默认仅在 Bash 可用且未开启 pwsh7 联动时隐藏 PowerShell。',
    featureOpsPtc: '优化 OPS PTC 预设',
    featureOpsPtcHint: '继承 PTC 工具面，并启用批量调用上下文提示。独立发布 Bash；Windows 默认仅在 Bash 可用且未开启 pwsh7 联动时隐藏 PowerShell。',
    featureCordis: '优化原版创造模式',
    featureCordisHint: '为原版创造模式增加一些好用的 OPS 工具并替换部分原版工具。独立发布 Bash；Windows 默认仅在 Bash 可用且未开启 pwsh7 联动时隐藏 PowerShell。',
    featurePanel: '数据采集',
    featurePanelHint: '记录 OPS 的日志和报告以供开发者诊断。是否开启不影响日常使用。',
    featureTui: 'TUI-OPS 联动',
    featurePwsh7Link: 'dsh-win-pwsh7 联动',
    pwsh7ExplicitOffHint: '已手动关闭：即使检测到 dsh-win-pwsh7，联动也不会自动开启。',
    featurePwsh7LinkHint: '保持宿主 pwsh 工具可见，供 dsh-win-pwsh7 指向 pwsh 7；开启后所有「隐藏宿主 PowerShell」都锁死为关闭。',
    featureTuiHint: '插件联动项。同时安装 dsh-tui 与 dsh-ops 时，可以在 dsh-tui 显示 ops 侧栏。',
    groupOther: '其他', groupOtherHint: '数据采集与 TUI 联动。',
    swBash: '开启 Bash 工具', swBashHint: '为该预设的会话发布 ops_bash。',
    swHidePwsh: '隐藏宿主 PowerShell', swHidePwshHint: '关闭则保留宿主 pwsh 可见；已安装 dsh-win-pwsh7 时会把 pwsh 工具指向为 pwsh7。',
    swHideOfficialToolsHint: '隐藏该预设替换掉的原版文件工具。仅在总开关开启时生效。',
    swDynamicToolsHint: '为该预设提供发现入口。仅在总开关开启时生效。',
    unavailable: '请先用内置开关启用此行。编辑设置需要可写的宿主配置。', loading: '正在加载宿主设置…',
    executorTitle: 'Bash 执行器',
    executorHint: '所有模式统一选择：使用随包的 Niubash，或指定一个 Git Bash / MSYS 可执行文件。保存时写入发布 Bash 的模式行的 bashPath。',
    executorNiubash: 'Niubash（随包默认）',
    executorNiubashHint: '运行包内随附的载荷，或已安装到 DSH_HOME 的副本；不保存 bashPath。',
    executorGit: 'Git Bash（指定路径）',
    executorGitHint: '把 bashPath 保存为唯一指定路径。扫描之外的路径也可用，但必须是绝对路径且文件存在。',
    executorPath: 'Bash 可执行文件',
    executorPathPlaceholder: 'D:\\Program Files\\Git\\bin\\bash.exe',
    executorCandidates: '扫描到的安装',
    executorNoCandidates: '未扫描到 Git Bash 安装。可直接输入绝对路径，或安装后重新扫描。',
    executorScan: '重新扫描', executorCheck: '检查此路径',
    executorMixed: '已保存的模式行执行器不一致。在下面选定一个，保存后会统一。',
    executorAppliesOnSave: '保存后生效；宿主会先校验该可执行文件。',
    engineNiubash: 'Niubash', engineMsys: 'Git Bash（MSYS）',
    sourceBundled: '随包载荷', sourceProvisioned: '已安装副本', sourceConfig: '显式路径',
    sourcePath: 'PATH 中找到', sourceWellKnown: '标准安装位置',
    save: '保存', reset: '重置', saved: '已保存，宿主已重新加载此行。', rejected: '宿主拒绝了此次保存。请恢复最新已保存值后重新检查更改。', saving: '正在保存…',
    runtime: '运行时', planInstallBash: '将安装 Niubash 载荷：宿主下载固定发布包、校验后，在 DSH_HOME 保存一份托管副本。', planRemoveBash: '将删除 ops 自己安装的 Bash，其它安装不受影响。', planUpgradePwsh: '将通过 winget 安装或升级 PowerShell 7。', planDownload: '下载 {url}',
    planVersion: '版本：{version}；大小：{bytes} 字节；SHA-256：{sha}',
    planInstallInto: '安装到 {directory}',
    planVerified: '固定发布包与可执行文件会先校验；不会改动任何 profile 设置。之后请在配置页选择 Niubash。',
    planStopJobs: '删除前请先停止正在运行的 Bash 作业；只会删除下面列出、且由安装回执登记的目录。',
    busySeconds: '正在处理…已等待 {seconds} 秒；具体阶段由宿主执行。', resultApplied: '宿主已应用变更。', resultFailed: '操作未完成：',
    pwsh7PlanSource: '从 npm 官方源把 dsh-win-pwsh7 安装到当前 profile。',
    pwsh7PlanVersion: '将从 npm 官方源安装 dsh-win-pwsh7@{version} 到当前 profile。',
    pwsh7PlanUnknown: '仓库没有应答，版本未知；仍可尝试安装。', pwsh7PlanRestart: '安装完成后需要重启 DSH，pwsh 工具才会切换到 PowerShell 7。', installAction: '安装', removeAction: '删除', runtimeTitle: '运行时状态',
    summaryNiubashBundled: 'ops_bash 由随包携带的 Niubash 载荷提供执行，无需额外安装。',
    summaryNiubashProvisioned: 'ops_bash 由已安装到 DSH_HOME 的 Niubash 副本提供执行。',
    summaryNiubashConfigured: 'ops_bash 由显式指定的 Niubash 载荷提供执行。',
    summaryGitConfigured: 'ops_bash 由 bashPath 指定的 Git Bash 提供执行。',
    summaryGitSystem: 'ops_bash 由 PATH 或标准安装位置找到的 Git Bash 提供执行。',
    summaryMixed: '各模式行解析出的执行器不同，下面会逐个列出。',
    summaryMissing: '没有解析到可用的 Bash。可在下方安装随包载荷，或在配置页选择 Git Bash 路径。',
    summaryNoShell: '没有任何启用的模式发布 ops_bash；请在使用的预设里开启 Bash。',
    summaryNone: '正在等待宿主运行时报告。', pwsh7Plugin: 'dsh-win-pwsh7', pwsh7Present: '可用', pwsh7Absent: '未安装', installPwsh7: '安装 dsh-win-pwsh7', pwsh7Installing: '正在安装…已等待 {seconds} 秒；具体阶段由宿主执行。',
    pwsh7Installed: '已安装。重启 DSH 后重新检测；重新打开配置页后联动会按检测自动开启。', pwsh7Failed: '安装未完成：',
    pwsh7Hint: '未检测到 PowerShell 7。dsh-win-pwsh7 是一个独立插件，安装后会把 pwsh 工具指向 PowerShell 7，需要先在插件市场安装它。',
    runtimeHelp: '随包载荷无需安装。执行器在配置页选择；DSH_HOME 下的托管副本是可选项，删除前请先停止 Bash 作业。',
    preview: '检查本次操作', execute: '执行此操作', cancel: '取消正在执行的操作', dismiss: '关闭预览', busy: '正在处理…',
    unknownEffect: '可能已经发生更改。再次尝试前，请检查安装状态。', noRuntime: '运行时控制需要宿主运行时服务。',
    exitCode: '退出码',
    statusPlatform: '平台', statusExecutor: '执行器', statusBashPath: 'Bash 路径', statusManaged: '托管副本', statusGit: 'Git Bash 候选', statusPwsh: 'PowerShell 7', statusPwshReady: '可用', statusNone: '未检测到',
    refreshedAt: '刷新于', redetect: '重新检测', redetecting: '正在检测…',
    defaultPresetTitle: '默认 Agent 预设',
    defaultPresetHint: '把 OPS (PTC) 设为新会话的默认预设。插件不会自动做这件事：重启、重挂载与卸载都不会改你选的默认，只有这个按钮会写一次。',
    defaultPresetAction: '设为 OPS (PTC) 默认',
    defaultPresetBusy: '正在应用…',
    defaultPresetApplied: '已完成，新会话现在默认使用 OPS (PTC)。',
    defaultPresetNoUpdate: '无需更改：新会话本来就默认使用 OPS (PTC)。',
    defaultPresetUnavailable: 'OPS (PTC) 预设当前未注册，默认预设没有改动。',
    defaultPresetFailed: '默认预设没有改动：',
};
/** Every runtime action's headline, as a dictionary key rather than inline copy. */
exports.PLAN_KEYS = Object.freeze({
    'install-bash': 'planInstallBash',
    'remove-bash': 'planRemoveBash',
    'upgrade-pwsh': 'planUpgradePwsh',
});

}},
"adapter/dsh/browser.js":{imports:{},run(module,exports,require){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.Switch = void 0;
/**
 * The adapter's browser facet: the only place the client half names a DSH module
 * that resolves to a value.
 *
 * `types.ts` stays type-only so importing the adapter never evaluates a DSH
 * package; the browser half needs the Host's native controls as values, so that
 * one seam lives here and nowhere else. `test/adapter-boundary.test.mjs` fails if
 * another source file imports `@deepseek-ai/*` directly, and checks that this
 * module exports nothing but the primitives module.
 */
var dsh_client_ui_primitives_1 = require("@deepseek-ai/dsh-client-ui-primitives");
Object.defineProperty(exports, "Switch", { enumerable: true, get: function () { return dsh_client_ui_primitives_1.Switch; } });

}},
"client/forms.js":{imports:{},run(module,exports,require){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.errorText = void 0;
exports.useEditor = useEditor;
exports.Unavailable = Unavailable;
exports.FormActions = FormActions;
const jsx_runtime_1 = require("react/jsx-runtime");
const react_1 = require("react");
const errorText = (value) => value instanceof Error ? value.message : String(value);
exports.errorText = errorText;
/**
 * A whole-page editor over one row's saved values.
 *
 * `baseline` is the value the draft was read from, not the latest Host value: a
 * Host reload while the page is dirty (another surface saved, the row was
 * re-applied) must not turn an untouched field into a write. Without it, saving
 * one changed switch would also clear a field somebody else had just set.
 */
function useEditor(form, read, t) {
    const [draft, setDraft] = (0, react_1.useState)(() => read(form?.state.value ?? {}));
    const [baseline, setBaseline] = (0, react_1.useState)(() => form?.state.value ?? {});
    const [revision, setRevision] = (0, react_1.useState)(form?.state.revision);
    const [dirty, setDirty] = (0, react_1.useState)(false), [busy, setBusy] = (0, react_1.useState)(false), [message, setMessage] = (0, react_1.useState)('');
    // A ready Host document that accepts writes is editable. The Host used to
    // distinguish its own page from another editor's with a `mode` field; that
    // field is gone, so writability is the only gate left.
    const ready = form?.state.status === 'ready' && form.state.writable !== false;
    (0, react_1.useEffect)(() => {
        if (!dirty) {
            setDraft(read(form?.state.value ?? {}));
            setBaseline(form?.state.value ?? {});
            setRevision(form?.state.revision);
        }
    }, [form?.state.revision, form?.state.status, read, dirty]);
    const edit = (value) => { setDraft(value); setDirty(true); setMessage(''); };
    const reset = () => {
        setDraft(read(form?.state.value ?? {}));
        setBaseline(form?.state.value ?? {});
        setRevision(form?.state.revision);
        setDirty(false);
        setMessage('');
    };
    const save = async (operations) => {
        if (!form || !ready || busy || revision === undefined)
            return;
        setBusy(true);
        setMessage('');
        try {
            const accepted = await form.mutate(operations, revision);
            setMessage(t(accepted ? 'saved' : 'rejected'));
            if (accepted)
                setDirty(false);
        }
        catch (error) {
            setMessage((0, exports.errorText)(error));
        }
        finally {
            setBusy(false);
        }
    };
    return { draft, baseline, edit, dirty, busy, ready, message, reset, save };
}
function Unavailable({ form, t }) {
    return (0, jsx_runtime_1.jsx)("p", { role: "status", children: t(form?.state.status === 'loading' ? 'loading' : 'unavailable') });
}
function FormActions({ busy, dirty, valid = true, reset, message, t }) {
    return (0, jsx_runtime_1.jsxs)(jsx_runtime_1.Fragment, { children: [(0, jsx_runtime_1.jsxs)("div", { className: "ops-settings-actions", children: [(0, jsx_runtime_1.jsx)("button", { type: "submit", className: "ops-settings-primary", disabled: busy || !dirty || !valid, children: t(busy ? 'saving' : 'save') }), (0, jsx_runtime_1.jsx)("button", { type: "button", className: "ops-reset", onClick: reset, disabled: busy, children: t('reset') })] }), message && (0, jsx_runtime_1.jsx)("p", { role: "status", className: "ops-note", children: message })] });
}

}},
"client/runtime.js":{imports:{"./forms.js":"client/forms.js"},run(module,exports,require){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.useRuntime = useRuntime;
/**
 * The Host runtime seam shared by a row's configuration page and the detail section.
 *
 * One hook owns the snapshot, the write actions and their honest result states, so
 * the status card and the configuration page cannot disagree about what the Host
 * reported. Every refresh carries the epoch it started in: a slow old response can
 * never overwrite a newer one.
 */
const react_1 = require("react");
const forms_js_1 = require("./forms.js");
/**
 * Mount the runtime remote for one page.
 * @param api - the typed remote the browser half mounted at apply time.
 * @returns the snapshot, the pending plan and the actions that operate on them.
 */
function useRuntime(api) {
    const [snapshot, setSnapshot] = (0, react_1.useState)(), [at, setAt] = (0, react_1.useState)();
    const [plan, setPlan] = (0, react_1.useState)(), [result, setResult] = (0, react_1.useState)();
    const [message, setMessage] = (0, react_1.useState)(''), [busy, setBusy] = (0, react_1.useState)(false);
    const cancellation = (0, react_1.useRef)(), mounted = (0, react_1.useRef)(true), epoch = (0, react_1.useRef)(0);
    (0, react_1.useEffect)(() => {
        mounted.current = true;
        void refresh();
        return () => { mounted.current = false; cancellation.current?.abort(); };
        // The remote identity is the mount boundary: a replaced service restarts the read.
    }, [api]);
    async function refresh(clearMessage = true) {
        const current = ++epoch.current;
        try {
            const response = await api.snapshot();
            if (!mounted.current || current !== epoch.current)
                return;
            if (response.ok) {
                setSnapshot(response.value);
                setAt(new Date().toLocaleTimeString());
                if (clearMessage)
                    setMessage('');
            }
            else {
                setSnapshot(undefined);
                setMessage(response.error.message);
            }
        }
        catch (error) {
            if (mounted.current && current === epoch.current)
                setMessage((0, forms_js_1.errorText)(error));
        }
    }
    async function preview(action) {
        setBusy(true);
        setMessage('');
        setResult(undefined);
        setPlan(undefined);
        try {
            const response = await api.plan(action);
            if (!mounted.current)
                return;
            if (response.ok)
                setPlan(response.value);
            else
                setMessage(response.error.message);
        }
        catch (error) {
            if (mounted.current)
                setMessage((0, forms_js_1.errorText)(error));
        }
        finally {
            if (mounted.current)
                setBusy(false);
        }
    }
    async function execute() {
        if (plan?.available !== true || busy)
            return;
        const controller = new AbortController();
        cancellation.current = controller;
        setBusy(true);
        setMessage('');
        try {
            const response = await api.execute(plan.id, controller.signal);
            if (!mounted.current)
                return;
            setResult(response.ok ? response.value : { status: controller.signal.aborted ? 'cancelled' : 'failed', effectState: 'unknown', message: response.error.message });
            setPlan(undefined);
            await refresh(false);
        }
        catch (error) {
            if (mounted.current)
                setResult({ status: controller.signal.aborted ? 'cancelled' : 'failed', effectState: 'unknown', message: (0, forms_js_1.errorText)(error) });
        }
        finally {
            cancellation.current = undefined;
            if (mounted.current) {
                setPlan(undefined);
                setBusy(false);
            }
        }
    }
    return {
        snapshot, at, busy, message, plan, result,
        refresh: () => refresh(), preview, execute,
        cancel: () => cancellation.current?.abort(),
        dismiss: () => setPlan(undefined),
    };
}

}},
"client/row-schema.js":{imports:{},run(module,exports,require){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.EXECUTOR_SECTIONS = exports.flatKey = exports.GROUPS = exports.GLOBAL = exports.ROW_ID = void 0;
exports.groupsFor = groupsFor;
exports.readRowValues = readRowValues;
exports.bundleGates = bundleGates;
exports.changedFields = changedFields;
exports.readExecutor = readExecutor;
exports.executorDiffers = executorDiffers;
exports.executorOps = executorOps;
/** The row id the single bundle row declares. */
exports.ROW_ID = 'dsh-ops';
const at = (section, key) => [section, key];
const field = (path, label, hint, gatedBy) => ({ path, label, hint, ...(gatedBy === undefined ? {} : { gatedBy }) });
/** The bundle switches: the four gates; the default preset has its own action. */
exports.GLOBAL = Object.freeze([
    field(at('global', 'bash'), 'swBash', 'globalBashHint'),
    field(at('global', 'hidePwsh'), 'swHidePwsh', 'globalHidePwshHint'),
    field(at('global', 'hideOfficialTools'), 'hideOfficialTools', 'hideOfficialToolsHint'),
    field(at('global', 'dynamicTools'), 'dynamicTools', 'dynamicToolsHint'),
]);
/** The five preset switches, identical in every mode. */
const MODE_FIELDS = (section, resident) => Object.freeze([
    field(at(section, 'bash'), 'swBash', 'swBashHint', 'bash'),
    field(at(section, 'hidePwsh'), 'swHidePwsh', 'swHidePwshHint', 'hidePwsh'),
    field(at(section, 'hideOfficialTools'), 'hideOfficialTools', 'swHideOfficialToolsHint', 'hideOfficialTools'),
    ...(resident ? [field(at(section, 'residentTools'), 'swResidentTools', 'swResidentToolsHint')] : []),
    field(at(section, 'dynamicTools'), 'dynamicTools', 'swDynamicToolsHint', 'dynamicTools'),
]);
const modeGroup = (id, label, hint, resident) => ({ id, label, hint, toggle: true, fields: MODE_FIELDS(id, resident) });
/** Every group, in page order. */
exports.GROUPS = Object.freeze([
    { id: 'global', label: 'groupGlobal', hint: 'groupGlobalHint', toggle: false, fields: exports.GLOBAL },
    modeGroup('minimal', 'featureMinimal', 'featureMinimalHint', false),
    modeGroup('standard', 'featureStandard', 'featureStandardHint', true),
    modeGroup('ptc', 'featurePtc', 'featurePtcHint', true),
    modeGroup('ops-ptc', 'featureOpsPtc', 'featureOpsPtcHint', true),
    modeGroup('cordis', 'featureCordis', 'featureCordisHint', true),
    // The three opt-in features share one card: separate cards for one switch each
    // read as three empty shells next to the presets.
    { id: 'other', label: 'groupOther', hint: 'groupOtherHint', toggle: false, fields: Object.freeze([
            field(at('panel', 'enabled'), 'featurePanel', 'featurePanelHint'),
            field(at('tui', 'enabled'), 'featureTui', 'featureTuiHint'),
            field(at('other', 'pwsh7Link'), 'featurePwsh7Link', 'featurePwsh7LinkHint'),
        ]) },
]);
/** What a switch runs with when it is absent. */
const DEFAULTS = Object.freeze({
    'global.bash': true, 'global.hidePwsh': true, 'global.hideOfficialTools': true, 'global.dynamicTools': true,
    'minimal.enabled': true, 'minimal.bash': true, 'minimal.hidePwsh': true, 'minimal.hideOfficialTools': true, 'minimal.dynamicTools': true,
    'standard.enabled': true, 'standard.residentTools': true, 'standard.bash': true, 'standard.hidePwsh': true, 'standard.hideOfficialTools': true, 'standard.dynamicTools': true,
    'ptc.enabled': true, 'ptc.residentTools': true, 'ptc.bash': true, 'ptc.hidePwsh': true, 'ptc.hideOfficialTools': true, 'ptc.dynamicTools': true,
    'ops-ptc.enabled': true, 'ops-ptc.residentTools': true, 'ops-ptc.bash': true, 'ops-ptc.hidePwsh': true, 'ops-ptc.hideOfficialTools': true, 'ops-ptc.dynamicTools': true,
    'cordis.enabled': true, 'cordis.residentTools': true, 'cordis.bash': true, 'cordis.hidePwsh': true, 'cordis.hideOfficialTools': true, 'cordis.dynamicTools': true,
    'panel.enabled': false, 'tui.enabled': false, 'other.pwsh7Link': false,
});
/** The draft key of one switch. */
const flatKey = (path) => path.join('.');
exports.flatKey = flatKey;
/**
 * Read the page values out of the raw saved config.
 * @param raw - the host-provided saved values.
 * @param options - detection inputs the saved values do not carry.
 * @returns one value per switch.
 */
function groupsFor(raw) {
    const presets = raw.presets && typeof raw.presets === 'object' && !Array.isArray(raw.presets) ? raw.presets : {};
    const custom = Object.keys(presets).map(id => {
        const options = presets[id];
        const ptc = (options.presentation ?? (options.profile === 'ptc' ? 'ptc' : 'native')) === 'ptc';
        const spec = (key, label, gatedBy, disabled = false, hint) => ({ path: ['presets', id, key], label, gatedBy, disabled, hint });
        return { id: `presets.${id}`, label: 'customPreset', labelText: id, toggle: true, togglePath: ['presets', id, 'enabled'], fields: [
                spec('files', 'swFiles', undefined, ptc, ptc ? 'ptcFilesRequired' : undefined), spec('residentTools', 'swResidentTools'), spec('shell', 'swBash', 'bash', false, 'shellOffClears'),
                spec('hidePwsh', 'swHidePwsh', 'hidePwsh'), spec('replaceOfficial', 'hideOfficialTools', 'hideOfficialTools'),
                spec('discovery', 'dynamicTools', 'dynamicTools'), spec('promptPolicy', 'swPromptPolicy'),
            ] };
    });
    return [...exports.GROUPS.slice(0, -1), ...custom, exports.GROUPS[exports.GROUPS.length - 1]];
}
function readRowValues(raw, options = {}) {
    const draft = {};
    const section = (id) => {
        const value = raw[id];
        return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
    };
    const read = (path) => {
        let node = raw;
        for (const key of path)
            node = node && typeof node === 'object' ? Reflect.get(node, key) : undefined;
        const value = node;
        if (typeof value === 'boolean')
            return value;
        if (path[0] === 'presets') {
            const preset = section('presets')[path[1]];
            const profile = preset.profile ?? 'native', key = path[2];
            if (key === 'files')
                return profile === 'native' || profile === 'ptc';
            if (key === 'shell')
                return profile === 'shell';
            if (key === 'hidePwsh')
                return false;
            if (key === 'replaceOfficial')
                return false;
            if (key === 'discovery')
                return profile !== 'shell';
            return true;
        }
        // The link follows detection until the operator sets it explicitly.
        if (path[0] === 'other' && path[1] === 'pwsh7Link' && options.pwsh7Installed === true)
            return true;
        return DEFAULTS[`${path[0]}.${path[1]}`] ?? true;
    };
    for (const group of groupsFor(raw)) {
        if (group.toggle) {
            const path = group.togglePath ?? [group.id, 'enabled'];
            draft[(0, exports.flatKey)(path)] = read(path);
        }
        for (const spec of group.fields)
            draft[(0, exports.flatKey)(spec.path)] = read(spec.path);
    }
    return draft;
}
/**
 * The bundle switches as the draft holds them.
 * @param draft - the current page values.
 * @returns the gate each preset's gated switches are checked against.
 */
function bundleGates(draft) {
    return {
        bash: draft['global.bash'] !== false,
        hidePwsh: draft['global.hidePwsh'] !== false,
        hideOfficialTools: draft['global.hideOfficialTools'] !== false,
        dynamicTools: draft['global.dynamicTools'] !== false,
    };
}
/**
 * The nested write operations that turn the saved values into the draft.
 *
 * The baseline is read with the same detection the draft used. Without that, an
 * unsaved link on an installed companion reads as `false` in the baseline and any
 * save — even of an unrelated switch — writes it as an explicit `true`, freezing
 * a value the operator never touched. With it, an untouched link produces no
 * operation and keeps following detection, while a switch the operator flipped
 * differs from the same baseline and is always written.
 *
 * @param draft - the current page values.
 * @param raw - the saved values the draft was read from.
 * @param options - detection inputs used to read `raw`, as the draft was.
 * @returns path operations for `form.mutate`.
 */
function changedFields(draft, raw, options = {}) {
    const baseline = readRowValues(raw, options);
    const operations = [];
    for (const group of groupsFor(raw)) {
        const paths = group.toggle
            ? [group.togglePath ?? at(group.id, 'enabled'), ...group.fields.map(spec => spec.path)]
            : group.fields.map(spec => spec.path);
        for (const path of paths) {
            const flat = (0, exports.flatKey)(path);
            if (path[0] === 'presets' && path.at(-1) === 'hidePwsh' && draft[(0, exports.flatKey)(['presets', path[1], 'shell'])] === false)
                continue;
            if (draft[flat] === baseline[flat])
                continue;
            const spec = group.fields.find(field => field.path === path);
            if (path[0] === 'presets' && path.at(-1) === 'files' && spec?.disabled)
                continue;
            operations.push({ op: 'set', path: [...path], value: draft[flat] });
        }
    }
    return operations;
}
/** The mode sections that publish ops_bash and therefore own `bashPath`. */
exports.EXECUTOR_SECTIONS = Object.freeze(['minimal', 'standard', 'ptc', 'ops-ptc', 'cordis']);
function objectAt(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
/**
 * Every saved `bashPath` the row owns. Custom presets count only when they
 * already carry one: their options are theirs, so a new choice is never
 * smuggled into a preset the operator has not configured.
 * @param raw - the saved row config.
 * @returns the saved paths, mode sections first.
 */
function savedBashPaths(raw) {
    const list = [];
    for (const section of exports.EXECUTOR_SECTIONS) {
        const value = objectAt(raw[section]).bashPath;
        if (typeof value === 'string' && value.trim() !== '')
            list.push({ path: [section, 'bashPath'], value: value.trim() });
    }
    for (const [id, options] of Object.entries(objectAt(raw.presets))) {
        const value = objectAt(options).bashPath;
        if (typeof value === 'string' && value.trim() !== '')
            list.push({ path: ['presets', id, 'bashPath'], value: value.trim() });
    }
    return list;
}
/** Whether a path names the Niubash executable rather than an MSYS bash. */
const niubashPath = (value) => /(^|[\/])niu\.exe$/i.test(value);
/**
 * Read the executor the saved row stands for.
 * @param raw - the saved row config.
 * @returns the packaged default, one explicit path, or `mixed` when the modes disagree.
 */
function readExecutor(raw) {
    const saved = savedBashPaths(raw);
    if (saved.length === 0)
        return { engine: 'niubash', path: '' };
    const values = new Set(saved.map(entry => entry.value));
    if (values.size > 1)
        return { engine: 'mixed', path: '' };
    const value = saved[0].value;
    // An explicit Niubash tree is still the default rung: choosing it again clears
    // the key instead of pinning one provisioned copy.
    return niubashPath(value) ? { engine: 'niubash', path: '' } : { engine: 'git', path: value };
}
/**
 * Whether the page's choice still differs from what is saved.
 * @param choice - the operator's current choice.
 * @param raw - the saved row config.
 * @returns true when saving must write something.
 */
function executorDiffers(choice, raw) {
    const baseline = readExecutor(raw);
    if (choice.engine !== baseline.engine)
        return true;
    return choice.engine === 'git' && choice.path.trim() !== baseline.path;
}
/**
 * The write operations that turn the saved row into the reviewed selection.
 * @param raw - the saved row config.
 * @param selection - the host's verified answer for the choice.
 * @returns `unset` for the default rung, `set` for an explicit executable.
 */
function executorOps(raw, selection) {
    const saved = savedBashPaths(raw);
    if (selection.clear)
        return saved.map(entry => ({ op: 'unset', path: [...entry.path] }));
    if (selection.file === undefined)
        return [];
    const file = selection.file;
    const operations = [];
    for (const section of exports.EXECUTOR_SECTIONS) {
        const savedValue = objectAt(raw[section]).bashPath;
        if (savedValue === file)
            continue;
        operations.push({ op: 'set', path: [section, 'bashPath'], value: file });
    }
    // A custom preset is normalised only when it already opted into an explicit path.
    for (const entry of saved) {
        if (entry.path[0] !== 'presets' || entry.value === file)
            continue;
        operations.push({ op: 'set', path: [...entry.path], value: file });
    }
    return operations;
}

}},
"client/row-form.js":{imports:{"./forms.js":"client/forms.js","./row-schema.js":"client/row-schema.js"},run(module,exports,require){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.RowForm = RowForm;
const jsx_runtime_1 = require("react/jsx-runtime");
/**
 * The configuration page of the single `dsh-ops` row.
 *
 * Two bundle switches, four per preset, and one card for the opt-in features.
 * Presets start on, so they also start collapsed: a card is one line until the
 * operator opens it, and the enable switch stays outside the disclosure so a click
 * never changes both at once.
 */
const react_1 = require("react");
const forms_js_1 = require("./forms.js");
const row_schema_js_1 = require("./row-schema.js");
/** Configuration page of the row; `row-settings.tsx` binds the native Switch. */
function RowForm(props) {
    const { form, t, Switch, pwsh7Installed, executor } = props;
    // A stable reader: a fresh closure would re-run the editor's effect every render.
    const read = (0, react_1.useMemo)(() => (value) => (0, row_schema_js_1.readRowValues)(value, { pwsh7Installed }), [pwsh7Installed]);
    const editor = (0, forms_js_1.useEditor)(form, read, t);
    const [opened, setOpened] = (0, react_1.useState)({});
    const [choice, setChoice] = (0, react_1.useState)(() => (0, row_schema_js_1.readExecutor)(form?.state.value ?? {}));
    const [check, setCheck] = (0, react_1.useState)();
    const [saving, setSaving] = (0, react_1.useState)(false);
    // The saved row is the baseline: a Host reload while the page is dirty must not
    // silently adopt somebody else's executor.
    (0, react_1.useEffect)(() => {
        if (editor.dirty)
            return;
        setChoice((0, row_schema_js_1.readExecutor)(editor.baseline));
        setCheck(undefined);
    }, [editor.baseline, editor.dirty]);
    if (!editor.ready)
        return (0, jsx_runtime_1.jsx)(forms_js_1.Unavailable, { ...props });
    const draft = editor.draft, gates = (0, row_schema_js_1.bundleGates)(draft);
    const savedChoice = (0, row_schema_js_1.readExecutor)(editor.baseline);
    const executorDirty = (0, row_schema_js_1.executorDiffers)(choice, editor.baseline);
    const candidates = executor.snapshot?.git ?? [];
    /** Ask the Host what a path resolves to; nothing is written by this call. */
    async function inspectPath(value) {
        const candidate = value.trim();
        if (candidate === '') {
            setCheck(undefined);
            return;
        }
        try {
            const answer = await executor.api.select({ source: 'git', path: candidate });
            setCheck(answer.ok
                ? { ok: true, text: answer.value.restriction === '' ? answer.value.detail : answer.value.restriction }
                : { ok: false, text: answer.error.message });
        }
        catch (error) {
            setCheck({ ok: false, text: (0, forms_js_1.errorText)(error) });
        }
    }
    /** Save switches and the executor in one revision-checked write. */
    async function submit(event) {
        event.preventDefault();
        if (editor.busy || saving)
            return;
        const operations = (0, row_schema_js_1.changedFields)(draft, editor.baseline, { pwsh7Installed });
        if (executorDirty) {
            setSaving(true);
            try {
                const answer = choice.engine === 'niubash'
                    ? await executor.api.select({ source: 'niubash' })
                    : await executor.api.select({ source: 'git', path: choice.path.trim() });
                if (!answer.ok) {
                    setCheck({ ok: false, text: answer.error.message });
                    return;
                }
                setCheck({ ok: true, text: answer.value.restriction === '' ? answer.value.detail : answer.value.restriction });
                // The Host's answer is authoritative: it decides whether the choice clears
                // bashPath or pins the exact executable it verified.
                operations.push(...(0, row_schema_js_1.executorOps)(editor.baseline, { clear: answer.value.clear,
                    ...(answer.value.file === undefined ? {} : { file: answer.value.file }) }));
            }
            catch (error) {
                setCheck({ ok: false, text: (0, forms_js_1.errorText)(error) });
                return;
            }
            finally {
                setSaving(false);
            }
        }
        await editor.save(operations);
    }
    // The companion linkage locks every host-PowerShell hide switch to off.
    const pwsh7Link = draft['other.pwsh7Link'] === true;
    // Detection would turn this on; an explicit off is worth naming so it is not read as a bug.
    const explicitOff = pwsh7Installed === true && draft['other.pwsh7Link'] === false;
    const set = (flat, value) => editor.edit({ ...draft, [flat]: value });
    return (0, jsx_runtime_1.jsxs)("form", { className: "ops-settings", onSubmit: event => { void submit(event); }, children: [(0, row_schema_js_1.groupsFor)(editor.baseline).map(group => {
                const enabled = group.toggle ? draft[`${group.id}.enabled`] !== false : true;
                // Disabling a preset greys its switches; it does not close the card.
                const expanded = opened[group.id] ?? !group.toggle;
                const showBody = group.fields.length > 0 && expanded;
                const head = (0, jsx_runtime_1.jsxs)(jsx_runtime_1.Fragment, { children: [(0, jsx_runtime_1.jsx)("h4", { className: "ops-group-title", children: group.labelText ?? t(group.label) }), group.hint !== undefined && (0, jsx_runtime_1.jsx)("p", { className: "ops-field-hint", children: t(group.hint) })] });
                return (0, jsx_runtime_1.jsxs)("section", { className: "ops-group ops-card", children: [(0, jsx_runtime_1.jsxs)("div", { className: "ops-group-head", children: [group.toggle ? (0, jsx_runtime_1.jsxs)("button", { type: "button", className: "ops-disclosure", "aria-expanded": expanded, "aria-label": `${t(expanded ? 'collapseGroup' : 'expandGroup')} ${group.labelText ?? t(group.label)}`, onClick: () => setOpened({ ...opened, [group.id]: !expanded }), children: [(0, jsx_runtime_1.jsx)(Chevron, { open: expanded }), (0, jsx_runtime_1.jsx)("span", { className: "ops-field-text", children: head })] }) : (0, jsx_runtime_1.jsx)("div", { className: "ops-field-text", children: head }), group.toggle && (0, jsx_runtime_1.jsx)(Switch, { checked: enabled, label: group.labelText ?? t(group.label), disabled: editor.busy, onChange: (checked) => set((0, row_schema_js_1.flatKey)(group.togglePath ?? [group.id, 'enabled']), checked) })] }), group.id === 'other' && explicitOff && (0, jsx_runtime_1.jsx)("p", { className: "ops-field-hint", children: t('pwsh7ExplicitOffHint') }), showBody && (0, jsx_runtime_1.jsx)("div", { className: "ops-card-body", children: group.fields.map(spec => {
                                const shellOff = spec.path[0] === 'presets' && spec.path.at(-1) === 'hidePwsh' && draft[(0, row_schema_js_1.flatKey)(['presets', spec.path[1], 'shell'])] === false;
                                const locked = shellOff || pwsh7Link && spec.path.at(-1) === 'hidePwsh';
                                return (0, jsx_runtime_1.jsx)(SwitchRow, { spec: spec, checked: locked ? false : draft[(0, row_schema_js_1.flatKey)(spec.path)] !== false, gate: !spec.disabled && !locked && (spec.gatedBy === undefined || gates[spec.gatedBy]) && enabled, busy: editor.busy, t: t, Switch: Switch, onChange: checked => set((0, row_schema_js_1.flatKey)(spec.path), checked) }, (0, row_schema_js_1.flatKey)(spec.path));
                            }) })] }, group.id);
            }), (0, jsx_runtime_1.jsxs)("section", { className: "ops-group ops-card", children: [(0, jsx_runtime_1.jsx)("div", { className: "ops-group-head", children: (0, jsx_runtime_1.jsxs)("div", { className: "ops-field-text", children: [(0, jsx_runtime_1.jsx)("h4", { className: "ops-group-title", children: t('executorTitle') }), (0, jsx_runtime_1.jsx)("p", { className: "ops-field-hint", children: t('executorHint') })] }) }), (0, jsx_runtime_1.jsxs)("div", { className: "ops-card-body", children: [savedChoice.engine === 'mixed' && (0, jsx_runtime_1.jsx)("p", { className: "ops-field-hint", children: t('executorMixed') }), (0, jsx_runtime_1.jsxs)("label", { className: "ops-choice", children: [(0, jsx_runtime_1.jsx)("input", { type: "radio", name: "ops-executor", checked: choice.engine === 'niubash', disabled: editor.busy || saving, onChange: () => { setChoice({ engine: 'niubash', path: '' }); setCheck(undefined); } }), (0, jsx_runtime_1.jsxs)("span", { className: "ops-field-text", children: [(0, jsx_runtime_1.jsx)("span", { className: "ops-field-label", children: t('executorNiubash') }), (0, jsx_runtime_1.jsx)("span", { className: "ops-field-hint", children: t('executorNiubashHint') })] })] }), (0, jsx_runtime_1.jsxs)("label", { className: "ops-choice", children: [(0, jsx_runtime_1.jsx)("input", { type: "radio", name: "ops-executor", checked: choice.engine === 'git', disabled: editor.busy || saving, onChange: () => setChoice({ engine: 'git', path: savedChoice.engine === 'git' ? savedChoice.path : '' }) }), (0, jsx_runtime_1.jsxs)("span", { className: "ops-field-text", children: [(0, jsx_runtime_1.jsx)("span", { className: "ops-field-label", children: t('executorGit') }), (0, jsx_runtime_1.jsx)("span", { className: "ops-field-hint", children: t('executorGitHint') })] })] }), choice.engine === 'git' && (0, jsx_runtime_1.jsxs)(jsx_runtime_1.Fragment, { children: [(0, jsx_runtime_1.jsxs)("div", { className: "ops-field", children: [(0, jsx_runtime_1.jsx)("span", { className: "ops-field-label", children: t('executorCandidates') }), candidates.length === 0
                                                ? (0, jsx_runtime_1.jsx)("p", { className: "ops-field-hint", children: t('executorNoCandidates') })
                                                : (0, jsx_runtime_1.jsx)("div", { className: "ops-actions", children: candidates.map(file => (0, jsx_runtime_1.jsx)("button", { type: "button", className: "ops-text-button ops-candidate", title: file, disabled: editor.busy || saving, onClick: () => { setChoice({ engine: 'git', path: file }); void inspectPath(file); }, children: file }, file)) }), (0, jsx_runtime_1.jsx)("div", { className: "ops-actions", children: (0, jsx_runtime_1.jsx)("button", { type: "button", className: "ops-text-button", disabled: editor.busy || saving || executor.busy, onClick: () => executor.refresh(), children: t('executorScan') }) })] }), (0, jsx_runtime_1.jsxs)("label", { className: "ops-field", children: [(0, jsx_runtime_1.jsx)("span", { className: "ops-field-label", children: t('executorPath') }), (0, jsx_runtime_1.jsx)("input", { className: "ops-input", type: "text", value: choice.path, placeholder: t('executorPathPlaceholder'), disabled: editor.busy || saving, "aria-invalid": check?.ok === false, onChange: event => setChoice({ engine: 'git', path: event.target.value }), onBlur: () => void inspectPath(choice.path) }), (0, jsx_runtime_1.jsx)("div", { className: "ops-actions", children: (0, jsx_runtime_1.jsx)("button", { type: "button", className: "ops-text-button", disabled: editor.busy || saving || choice.path.trim() === '', onClick: () => void inspectPath(choice.path), children: t('executorCheck') }) }), check !== undefined && (0, jsx_runtime_1.jsx)("p", { className: check.ok ? 'ops-field-hint' : 'ops-field-error', role: "status", children: check.text })] })] }), (0, jsx_runtime_1.jsx)("p", { className: "ops-field-hint", children: t('executorAppliesOnSave') })] })] }, "bash-executor"), (0, jsx_runtime_1.jsx)(forms_js_1.FormActions, { busy: editor.busy || saving, dirty: editor.dirty || executorDirty, valid: true, reset: () => { editor.reset(); setChoice(savedChoice); setCheck(undefined); }, message: editor.message, t: t })] });
}
function SwitchRow(props) {
    const { spec, checked, gate, busy, t, Switch, onChange } = props;
    return (0, jsx_runtime_1.jsx)("div", { className: "ops-field", children: (0, jsx_runtime_1.jsxs)("div", { className: "ops-switch-row", children: [(0, jsx_runtime_1.jsxs)("div", { className: "ops-field-text", children: [(0, jsx_runtime_1.jsx)("span", { className: "ops-field-label", children: t(spec.label) }), spec.hint !== undefined && (0, jsx_runtime_1.jsx)("p", { className: "ops-field-hint", children: t(spec.hint) })] }), (0, jsx_runtime_1.jsx)(Switch, { checked: checked, label: t(spec.label), disabled: busy || !gate, onChange: onChange })] }) });
}
/** The host's disclosure chevron, copied from the native group toggle (12px, 1px stroke). */
function Chevron({ open }) {
    return (0, jsx_runtime_1.jsx)("svg", { className: "ops-chevron", width: "12", height: "12", viewBox: "0 0 16 16", fill: "none", strokeWidth: "1", "aria-hidden": "true", style: { transform: open ? 'none' : 'rotate(-90deg)' }, children: (0, jsx_runtime_1.jsx)("path", { d: "M4 6L7.29289 9.29289C7.68342 9.68342 8.31658 9.68342 8.70711 9.29289L12 6", stroke: "currentColor" }) });
}

}},
"client/row-settings.js":{imports:{"../adapter/dsh/browser.js":"adapter/dsh/browser.js","./runtime.js":"client/runtime.js","./row-form.js":"client/row-form.js"},run(module,exports,require){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.RowSettings = RowSettings;
const jsx_runtime_1 = require("react/jsx-runtime");
/**
 * Binds the Host's native Switch to the row form.
 *
 * This is the only module in the bundle that names the primitives client module,
 * so the form logic stays importable (and drivable) without the Host's module
 * loader — see `row-form.tsx`.
 */
const react_1 = require("react");
const browser_js_1 = require("../adapter/dsh/browser.js");
const runtime_js_1 = require("./runtime.js");
const row_form_js_1 = require("./row-form.js");
function RowSettings(props) {
    const { plugins, pwsh7Installed, api, ...rest } = props;
    // The executor card offers the Host's detected installations, so this page reads
    // the same snapshot the status card does instead of guessing from the config.
    const runtime = (0, runtime_js_1.useRuntime)(api);
    // Installed state changes while the host runs (the status card can install it), so the
    // page resolves it on open instead of trusting the value captured at boot.
    const [installed, setInstalled] = (0, react_1.useState)(pwsh7Installed);
    const [checked, setChecked] = (0, react_1.useState)(plugins === undefined);
    (0, react_1.useEffect)(() => {
        if (plugins === undefined)
            return;
        let current = true;
        void plugins.listPlugins().then(list => {
            if (!current)
                return;
            const rows = Array.isArray(list) ? list : list?.value;
            if (Array.isArray(rows))
                setInstalled(rows.some(row => typeof row === 'object' && row !== null
                    && ['entryId', 'moduleName', 'patchId'].some(key => typeof row[key] === 'string'
                        && (row[key]).includes('dsh-win-pwsh7'))));
            setChecked(true);
        }).catch(() => {
            if (current)
                setChecked(true);
        });
        return () => { current = false; };
    }, [plugins]);
    // The draft is read once when the form mounts; wait for the real answer so the
    // detection-driven default is not baked in as "absent".
    // A visible, honest state instead of an empty slot while the host answers.
    if (!checked)
        return (0, jsx_runtime_1.jsx)("p", { className: "ops-note", role: "status", children: rest.t('loading') });
    return (0, jsx_runtime_1.jsx)(row_form_js_1.RowForm, { ...rest, pwsh7Installed: installed, Switch: browser_js_1.Switch, executor: { api, snapshot: runtime.snapshot, busy: runtime.busy, refresh: () => void runtime.refresh() } });
}

}},
"client/detail.js":{imports:{"./runtime.js":"client/runtime.js","./locales.js":"client/locales.js","./row-schema.js":"client/row-schema.js"},run(module,exports,require){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.statusView = statusView;
exports.planLine = planLine;
exports.hasStatus = hasStatus;
exports.DiagnosticsSection = DiagnosticsSection;
const jsx_runtime_1 = require("react/jsx-runtime");
const react_1 = require("react");
const runtime_js_1 = require("./runtime.js");
const locales_js_1 = require("./locales.js");
/** This plugin's package name; the detail slot is mounted for every plugin. */
const PACKAGE = 'dsh-ops';
/** The companion plugin this page can install; the only spec it is allowed to pass. */
const PWSH7 = 'dsh-win-pwsh7';
const row_schema_js_1 = require("./row-schema.js");
const none = (t) => t('statusNone');
/** One label for the shell implementation behind a resolved path. */
function engineLabel(engine, t) {
    if (engine === 'niubash')
        return t('engineNiubash');
    if (engine === 'msys')
        return t('engineMsys');
    return none(t);
}
/** One label for where the resolved Bash came from. */
function sourceLabel(source, t) {
    switch (source) {
        case 'config': return t('sourceConfig');
        case 'provisioned': return t('sourceProvisioned');
        case 'bundled': return t('sourceBundled');
        case 'path': return t('sourcePath');
        case 'well-known': return t('sourceWellKnown');
        default: return none(t);
    }
}
/** The one sentence that states where the running executor came from. */
function summaryFor(engine, source, t) {
    if (engine === 'niubash') {
        if (source === 'bundled')
            return t('summaryNiubashBundled');
        if (source === 'provisioned')
            return t('summaryNiubashProvisioned');
        return t('summaryNiubashConfigured');
    }
    if (engine === 'msys')
        return source === 'config' ? t('summaryGitConfigured') : t('summaryGitSystem');
    return t('summaryMissing');
}
/**
 * Map a runtime snapshot onto the facts an operator can verify.
 *
 * The summary is derived from what the Host actually resolves per mode, never from
 * an inventory list: a payload shipped inside the package is a working executor
 * even though nothing was installed into `<DSH_HOME>`.
 * @param snapshot - the Host answer, or undefined before the first one.
 * @param t - the row's locale.
 * @returns the fact list and the footnote.
 */
function statusView(snapshot, t) {
    const note = t('runtimeHelp');
    if (snapshot === undefined)
        return { summary: t('summaryNone'), facts: [], note };
    const running = snapshot.modes.filter(mode => mode.enabled && mode.publishesBash);
    const uniform = snapshot.bash;
    const summary = snapshot.modes.length > 0 && running.length === 0 ? t('summaryNoShell')
        : running.length === 0 ? t('summaryMissing')
            : uniform === undefined ? t('summaryMixed')
                : !uniform.available ? t('summaryMissing')
                    : summaryFor(uniform.engine, uniform.source, t);
    const executor = uniform !== undefined
        ? `${engineLabel(uniform.engine, t)}（${sourceLabel(uniform.source, t)}）`
        : running.length === 0 ? none(t) : running.map(mode => `${mode.id}=${engineLabel(mode.engine, t)}`).join(', ');
    const facts = [
        { label: t('statusPlatform'), value: snapshot.platform },
        { label: t('statusExecutor'), value: executor },
        { label: t('statusBashPath'), value: uniform?.file ?? none(t) },
        { label: t('statusGit'), value: snapshot.git.length === 0 ? none(t) : snapshot.git.join(', ') },
        { label: t('statusPwsh'), value: snapshot.powerShell.supported
                ? `${t('statusPwshReady')}${snapshot.powerShell.version === undefined ? '' : `（${snapshot.powerShell.version}）`}`
                : (snapshot.powerShell.unavailable ?? none(t)) },
    ];
    return { summary, facts, note };
}
/** Translate the host's invariant plan lines, keeping any line this page cannot parse. */
function planLine(line, t) {
    const download = /^Download (\S+)$/.exec(line);
    if (download !== null)
        return t('planDownload', { url: download[1] });
    const version = /^Version: ([\w.]+); bytes: (\d+); SHA-256: ([0-9a-f]+)$/i.exec(line);
    if (version !== null)
        return t('planVersion', { version: version[1], bytes: version[2], sha: version[3] });
    const directory = /^Install into (.+)$/.exec(line);
    if (directory !== null)
        return t('planInstallInto', { directory: directory[1] });
    if (line.startsWith('The pinned archive and executable are verified'))
        return t('planVerified');
    if (line.startsWith('Stop running Bash jobs before removal'))
        return t('planStopJobs');
    return line;
}
/** Whether this subject has a status section at all. */
function hasStatus(subject) {
    if (subject.kind === 'item')
        return false;
    // The section belongs to this plugin only: the slot is mounted for every detail
    // page, so matching on the subject kind alone painted the card on other plugins.
    if (subject.pkg.name !== PACKAGE)
        return false;
    if (subject.kind === 'bundle')
        return true;
    return subject.row.rowId === row_schema_js_1.ROW_ID;
}
/**
 * The `plugins.detail.section` contribution.
 * @param props - the page subject, its translator and the runtime remote.
 * @returns the section, or null on a page it has nothing for.
 */
function DiagnosticsSection(props) {
    const { subject, t, api, plugins } = props;
    if (!hasStatus(subject))
        return null;
    const enabled = subject.kind === 'bundle' ? subject.pkg.enabled : subject.kind === 'row' ? subject.row.enabled : false;
    if (!enabled)
        return null;
    return (0, jsx_runtime_1.jsxs)(jsx_runtime_1.Fragment, { children: [(0, jsx_runtime_1.jsx)(RuntimeStatus, { api: api, t: t, plugins: plugins }), (0, jsx_runtime_1.jsx)(DefaultPresetCard, { api: api, t: t })] });
}
/** One stable sentence per action status; a failure keeps the host's own words. */
function defaultPresetText(value, t) {
    if (value.status === 'applied')
        return t('defaultPresetApplied');
    if (value.status === 'no-update')
        return t('defaultPresetNoUpdate');
    if (value.status === 'unavailable')
        return t('defaultPresetUnavailable');
    return `${t('defaultPresetFailed')} ${value.message}`;
}
/**
 * The default preset is one explicit action, not a switch.
 *
 * An automatic force could not be told apart from the operator's own choice: it
 * reappeared after every restart and undid a switch made on the settings page. A
 * button writes once and reports, so nothing happens while nobody presses it.
 */
function DefaultPresetCard({ api, t }) {
    const [busy, setBusy] = (0, react_1.useState)(false);
    const [note, setNote] = (0, react_1.useState)();
    const run = async () => {
        setBusy(true);
        setNote(undefined);
        try {
            const answer = await api.applyDefaultPreset();
            if (!answer.ok) {
                setNote({ ok: false, text: answer.error.message });
                return;
            }
            const value = answer.value;
            setNote({ ok: value.status === 'applied' || value.status === 'no-update', text: defaultPresetText(value, t) });
        }
        catch (error) {
            setNote({ ok: false, text: error instanceof Error ? error.message : String(error) });
        }
        finally {
            setBusy(false);
        }
    };
    return (0, jsx_runtime_1.jsx)("section", { className: "ops-detail", "aria-label": t('defaultPresetTitle'), children: (0, jsx_runtime_1.jsxs)("div", { className: "ops-status-card", children: [(0, jsx_runtime_1.jsx)("div", { className: "ops-detail-head", children: (0, jsx_runtime_1.jsx)("h3", { className: "ops-detail-title", children: t('defaultPresetTitle') }) }), (0, jsx_runtime_1.jsx)("p", { className: "ops-field-hint", children: t('defaultPresetHint') }), (0, jsx_runtime_1.jsx)("div", { className: "ops-actions", children: (0, jsx_runtime_1.jsx)("button", { type: "button", className: "ops-small", disabled: busy, onClick: () => { void run(); }, children: busy ? t('defaultPresetBusy') : t('defaultPresetAction') }) }), note !== undefined && (0, jsx_runtime_1.jsx)("p", { className: note.ok ? 'ops-note' : 'ops-field-error', role: "status", children: note.text })] }) });
}
function RuntimeStatus({ api, t, plugins }) {
    const runtime = (0, runtime_js_1.useRuntime)(api);
    const view = statusView(runtime.snapshot, t);
    const [install, setInstall] = (0, react_1.useState)('idle');
    const [pwshPlan, setPwshPlan] = (0, react_1.useState)({});
    const [elapsed, setElapsed] = (0, react_1.useState)(0);
    const [installError, setInstallError] = (0, react_1.useState)('');
    // installBundle blocks until the host applies it; a ticking line is the only honest
    // progress signal a page has, and it proves the action is not frozen.
    (0, react_1.useEffect)(() => {
        if (install !== 'running')
            return;
        setElapsed(0);
        const timer = setInterval(() => setElapsed(seconds => seconds + 1), 1000);
        return () => clearInterval(timer);
    }, [install]);
    const [workElapsed, setWorkElapsed] = (0, react_1.useState)(0);
    (0, react_1.useEffect)(() => {
        if (!runtime.busy)
            return;
        setWorkElapsed(0);
        const timer = setInterval(() => setWorkElapsed(seconds => seconds + 1), 1000);
        return () => clearInterval(timer);
    }, [runtime.busy]);
    const openPwshPlan = async () => {
        setInstall('planned');
        setPwshPlan({});
        if (plugins?.inspect === undefined)
            return;
        try {
            const answer = await plugins.inspect(PWSH7);
            setPwshPlan({ ...(typeof answer?.version === 'string' ? { version: answer.version } : {}),
                ...(answer?.status === 'accepted' || answer?.status === undefined ? {} : { reason: answer.reason ?? answer.status }) });
        }
        catch {
            setPwshPlan({ reason: t('pwsh7PlanUnknown') });
        }
    };
    // The companion plugin's own state: the host's plugin list is the only source.
    const [companion, setCompanion] = (0, react_1.useState)({ state: 'unknown' });
    (0, react_1.useEffect)(() => {
        if (plugins === undefined)
            return;
        let current = true;
        void plugins.listPlugins().then(result => {
            if (!current)
                return;
            const list = Array.isArray(result) ? result
                : Array.isArray(result?.value) ? result.value : undefined;
            // A plugin row carries entryId/moduleName/patchId, not a package `name`.
            const entry = list?.find(row => typeof row === 'object' && row !== null
                && ['entryId', 'moduleName', 'patchId'].some(key => typeof row[key] === 'string'
                    && (row[key]).includes(PWSH7)));
            setCompanion(list === undefined ? { state: 'unknown' } : entry === undefined ? { state: 'absent' } : { state: 'present', version: entry.version });
        }).catch(() => {
            if (current)
                setCompanion({ state: 'unknown' });
        });
        return () => { current = false; };
    }, [plugins]);
    const installPwsh7 = async () => {
        if (plugins === undefined)
            return;
        setInstall('running');
        try {
            const result = await plugins.installBundle(PWSH7, {});
            if (result?.application === 'failed' || result?.application === 'cancelled') {
                // Keep the host's own words: a generic refusal hides the only actionable detail.
                setInstallError(result.reason ?? result.error?.message ?? result.message ?? '');
                setInstall('failed');
                return;
            }
            setCompanion({ state: 'present' });
            setInstall('done');
        }
        catch (error) {
            setInstallError(error instanceof Error ? error.message : String(error));
            setInstall('failed');
        }
    };
    const owned = runtime.snapshot?.managed.some(entry => entry.owned) === true;
    const win32 = runtime.snapshot?.platform === 'win32';
    // The packaged payload is the executor; a `<DSH_HOME>` copy is an optional extra
    // and only deserves a row when one exists, or when installing is the recovery.
    const managed = runtime.snapshot?.managed ?? [];
    const managedRow = managed.length > 0 || runtime.snapshot?.bash?.available !== true;
    return (0, jsx_runtime_1.jsx)("section", { className: "ops-detail", "aria-label": t('runtime'), children: (0, jsx_runtime_1.jsxs)("div", { className: "ops-status-card", children: [(0, jsx_runtime_1.jsxs)("div", { className: "ops-detail-head", children: [(0, jsx_runtime_1.jsx)("h3", { className: "ops-detail-title", children: t('runtimeTitle') }), runtime.at !== undefined && (0, jsx_runtime_1.jsxs)("span", { className: "ops-detail-metric", children: [t('refreshedAt'), " ", runtime.at] }), (0, jsx_runtime_1.jsx)("button", { type: "button", className: "ops-small ops-detail-action", disabled: runtime.busy, onClick: () => void runtime.refresh(), children: runtime.busy ? t('redetecting') : t('redetect') })] }), runtime.snapshot === undefined
                    ? (0, jsx_runtime_1.jsx)("p", { className: "ops-note", role: "status", children: runtime.message === '' ? t('noRuntime') : runtime.message })
                    : (0, jsx_runtime_1.jsx)(jsx_runtime_1.Fragment, { children: (0, jsx_runtime_1.jsxs)("div", { className: "ops-status-body", children: [(0, jsx_runtime_1.jsx)("p", { className: "ops-status-lead", children: view.summary }), (0, jsx_runtime_1.jsxs)("dl", { className: "ops-facts", children: [view.facts.map(fact => (0, jsx_runtime_1.jsxs)("div", { children: [(0, jsx_runtime_1.jsx)("dt", { children: fact.label }), (0, jsx_runtime_1.jsx)("dd", { children: fact.value })] }, fact.label)), managedRow && (0, jsx_runtime_1.jsxs)("div", { children: [(0, jsx_runtime_1.jsx)("dt", { children: t('statusManaged') }), (0, jsx_runtime_1.jsx)("dd", { children: managed.length === 0
                                                        ? (0, jsx_runtime_1.jsxs)(jsx_runtime_1.Fragment, { children: [t('statusNone'), win32 && (0, jsx_runtime_1.jsx)("button", { type: "button", className: "ops-link ops-row-action", disabled: runtime.busy, onClick: () => void runtime.preview('install-bash'), children: t('installAction') })] })
                                                        : (0, jsx_runtime_1.jsxs)(jsx_runtime_1.Fragment, { children: [managed.map(entry => entry.version).join(', '), owned && (0, jsx_runtime_1.jsx)("button", { type: "button", className: "ops-link ops-row-action", disabled: runtime.busy, onClick: () => void runtime.preview('remove-bash'), children: t('removeAction') })] }) })] }), (0, jsx_runtime_1.jsxs)("div", { children: [(0, jsx_runtime_1.jsx)("dt", { children: t('pwsh7Plugin') }), (0, jsx_runtime_1.jsx)("dd", { children: companion.state === 'present'
                                                        ? `${t('pwsh7Present')}${(companion.version ?? runtime.snapshot?.companion) === undefined ? '' : `（${companion.version ?? runtime.snapshot?.companion}）`}`
                                                        : (0, jsx_runtime_1.jsxs)(jsx_runtime_1.Fragment, { children: [t('statusNone'), plugins !== undefined && (0, jsx_runtime_1.jsx)("button", { type: "button", className: "ops-link ops-row-action", "aria-label": t('installPwsh7'), onClick: () => void openPwshPlan(), children: t('installAction') })] }) })] })] }), (0, jsx_runtime_1.jsx)("p", { className: "ops-status-note", children: view.note })] }) }), install === 'planned' && (0, jsx_runtime_1.jsxs)("div", { className: "ops-preview", role: "region", "aria-label": t('preview'), children: [(0, jsx_runtime_1.jsxs)("ul", { children: [(0, jsx_runtime_1.jsx)("li", { children: pwshPlan.version === undefined ? t('pwsh7PlanSource') : t('pwsh7PlanVersion', { version: pwshPlan.version }) }), (0, jsx_runtime_1.jsx)("li", { children: t('pwsh7PlanRestart') })] }), pwshPlan.reason !== undefined && (0, jsx_runtime_1.jsx)("p", { className: "ops-note", role: "status", children: pwshPlan.reason }), (0, jsx_runtime_1.jsxs)("div", { className: "ops-actions", children: [(0, jsx_runtime_1.jsx)("button", { type: "button", className: "ops-primary", disabled: runtime.busy, onClick: () => void installPwsh7(), children: t('execute') }), (0, jsx_runtime_1.jsx)("button", { type: "button", className: "ops-text-button", onClick: () => setInstall('idle'), children: t('dismiss') })] })] }), install !== 'idle' && install !== 'planned' && (0, jsx_runtime_1.jsx)("p", { className: "ops-note", role: "status", children: install === 'running' ? t('pwsh7Installing', { seconds: elapsed }) : install === 'done' ? t('pwsh7Installed') : `${t('pwsh7Failed')}${installError === '' ? '' : ` ${installError}`}` }), runtime.plan !== undefined && (0, jsx_runtime_1.jsxs)("div", { className: "ops-preview", role: "region", "aria-label": t('preview'), children: [(0, jsx_runtime_1.jsx)("p", { className: "ops-status-lead", children: t(locales_js_1.PLAN_KEYS[runtime.plan.action] ?? locales_js_1.PLAN_KEYS['install-bash']) }), (0, jsx_runtime_1.jsx)("ul", { children: runtime.plan.details.map((line, index) => (0, jsx_runtime_1.jsx)("li", { children: planLine(line, t) }, index)) }), runtime.plan.reason !== undefined && (0, jsx_runtime_1.jsx)("p", { className: "ops-note", role: "status", children: runtime.plan.reason }), (0, jsx_runtime_1.jsxs)("div", { className: "ops-actions", children: [(0, jsx_runtime_1.jsx)("button", { type: "button", className: "ops-primary", disabled: !runtime.plan.available || runtime.busy, onClick: () => void runtime.execute(), children: t('execute') }), (0, jsx_runtime_1.jsx)("button", { type: "button", className: "ops-text-button", disabled: runtime.busy, onClick: () => runtime.dismiss(), children: t('dismiss') })] })] }), runtime.busy && (0, jsx_runtime_1.jsx)("p", { className: "ops-note", role: "status", children: t('busySeconds', { seconds: workElapsed }) }), runtime.busy && (0, jsx_runtime_1.jsx)("button", { type: "button", className: "ops-text-button", onClick: () => runtime.cancel(), children: t('cancel') }), runtime.result !== undefined && (0, jsx_runtime_1.jsxs)("div", { className: "ops-result", role: "status", children: [(0, jsx_runtime_1.jsx)("p", { children: runtime.result.status === 'completed' ? t('resultApplied') : `${t('resultFailed')}${runtime.result.message}` }), runtime.result.exitCode !== undefined && (0, jsx_runtime_1.jsxs)("p", { children: [t('exitCode'), ": ", runtime.result.exitCode ?? '—'] }), runtime.result.effectState === 'unknown' && (0, jsx_runtime_1.jsx)("p", { children: t('unknownEffect') })] }), runtime.message !== '' && runtime.snapshot !== undefined && (0, jsx_runtime_1.jsx)("p", { className: "ops-field-error", role: "status", children: runtime.message })] }) });
}

}},
"client/styles.js":{imports:{},run(module,exports,require){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SETTINGS_CSS = void 0;
/**
 * The plugin pages' own chrome, drawn only with host theme tokens.
 *
 * No hex fallbacks on purpose: a token that disappears must fail loudly in review
 * instead of silently painting a colour that belongs to no theme. The page around
 * these elements is the Host's, so the 32px rhythm between detail sections and the
 * section title metrics come from it, not from here.
 */
exports.SETTINGS_CSS = `
.ops-settings { display:flex; flex-direction:column; gap:12px; min-width:0; color:var(--dsw-alias-label-primary); font:inherit; }
.ops-settings p { margin:0; line-height:1.55; overflow-wrap:anywhere; }
.ops-group { display:flex; flex-direction:column; min-width:0; }
/* One bordered card per group, the same chrome the PowerShell status card uses. */
/* The outline borrows the sunken block's colour, so a card reads as one surface
   rather than a box drawn on top of the page. */
/* Matches the settings cards in the native account page: a visible hairline. */
.ops-card { border:.5px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-lg); padding:14px; gap:10px; }
.ops-card .ops-group-head { align-items:flex-start; }
.ops-group-head > button[role=switch] { flex:none; margin-top:1px; }
/* The card head is a disclosure: title + description on the left, enable switch on
   the right; only the text side toggles the body, so the switch stays a switch. */
.ops-disclosure { flex:1 1 auto; min-width:0; display:flex; align-items:flex-start; gap:8px; margin:0; padding:0; border:0; background:none; color:inherit; font:inherit; text-align:left; cursor:pointer; }
.ops-disclosure:hover .ops-group-title { color:var(--dsw-alias-label-primary); }
.ops-chevron { flex:none; width:12px; height:12px; margin-top:4px; color:var(--dsw-alias-label-tertiary); transition:transform .12s ease; }
.ops-disclosure:focus-visible { outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary)); outline-offset:2px; border-radius:var(--dsw-radius-sm); }
.ops-card .ops-group-title { margin:0; }
/* The sub-switches sit on their own surface, like the status card's fact block:
   the card is the object, the body is what you can change inside it. */
.ops-card-body { display:flex; flex-direction:column; min-width:0; padding:12px; border-radius:var(--dsw-radius-md); background:var(--dsw-alias-interactive-bg-hover); }
.ops-card-body > .ops-field { padding:10px 0; }
.ops-card-body > .ops-field:first-child { padding-top:0; }
.ops-card-body > .ops-field:last-child { padding-bottom:0; }
.ops-card-body .ops-field + .ops-field { border-top:.5px solid var(--dsw-alias-border-l2); }
.ops-group-head { display:flex; align-items:flex-start; gap:16px; min-width:0; }
.ops-group-head .ops-field-text { flex:1 1 auto; min-width:0; display:flex; flex-direction:column; gap:2px; }

.ops-group-head > button:not(.ops-disclosure) { flex:none; }
.ops-group-title { margin:0 0 4px; font-size:13px; font-weight:600; line-height:20px; color:var(--dsw-alias-label-secondary); }
.ops-field { display:flex; flex-direction:column; gap:6px; padding:12px 0; min-width:0; }
.ops-field + .ops-field { border-top:.5px solid var(--dsw-alias-border-l2); }
.ops-field-label { font-size:13px; font-weight:500; line-height:1.5; color:var(--dsw-alias-label-primary); }
.ops-field-hint { margin:0; font-size:12px; line-height:1.5; color:var(--dsw-alias-label-tertiary); }
.ops-field-error { margin:0; font-size:12px; line-height:18px; color:var(--dsw-alias-state-error-primary); }
.ops-field-text { flex:1 1 auto; min-width:0; display:flex; flex-direction:column; gap:4px; }
.ops-switch-row { display:flex; align-items:flex-start; gap:16px; min-width:0; }
.ops-input { box-sizing:border-box; width:100%; height:34px; padding:0 12px; border:.5px solid var(--dsw-alias-border-l4); border-radius:var(--dsw-radius-md); background:var(--dsw-alias-bg-layer-3); color:var(--dsw-alias-label-primary); font:inherit; font-size:13px; line-height:1.5; }
.ops-input:focus-visible { outline:none; border-color:var(--dsw-alias-state-business-primary); }
.ops-input:disabled { color:var(--dsw-alias-label-tertiary); cursor:default; }
.ops-input[aria-invalid=true] { border-color:var(--dsw-alias-state-error-primary); }
.ops-list { border:0; margin:0; padding:12px 0; display:flex; flex-direction:column; gap:6px; min-width:0; }
.ops-choice { display:flex; align-items:flex-start; gap:10px; min-height:28px; padding:6px 0; cursor:pointer; font-size:13px; }
.ops-choice input { width:16px; height:16px; margin-top:2px; flex:none; accent-color:var(--dsw-alias-button-primary-fill); }
.ops-choice code { overflow-wrap:anywhere; font-size:12px; color:var(--dsw-alias-label-secondary); }
.ops-candidate { overflow-wrap:anywhere; max-width:100%; text-align:left; }
.ops-inline { display:flex; flex-wrap:wrap; align-items:center; gap:10px; }
.ops-text-button { appearance:none; border:0; background:none; padding:0; font:inherit; font-size:12px; line-height:1.5; color:var(--dsw-alias-label-secondary); cursor:pointer; text-align:left; }
.ops-text-button:hover:not(:disabled) { color:var(--dsw-alias-label-primary); }
.ops-text-button:disabled { color:var(--dsw-alias-label-tertiary); cursor:default; }
.ops-actions { display:flex; align-items:center; gap:8px; flex-wrap:wrap; padding-top:4px; }
.ops-primary, .ops-settings-primary { appearance:none; border:1px solid transparent; border-radius:var(--dsw-radius-md); padding:5px 14px; font:inherit; font-size:13px; line-height:1.5; cursor:pointer; background:var(--dsw-alias-label-primary); color:var(--dsw-alias-bg-layer-3); }
.ops-primary:disabled, .ops-settings-primary:disabled { opacity:.4; cursor:default; }
.ops-settings-actions { display:flex; align-items:center; gap:8px; flex-wrap:wrap; padding-top:4px; }
/* The reset is a text action, like the PowerShell plugin's: secondary colour, no chrome. */
.ops-small { box-sizing:border-box; height:28px; padding:0 10px; border:.5px solid var(--dsw-alias-border-l3); border-radius:var(--dsw-radius-sm); background:transparent; font:inherit; font-size:12px; line-height:18px; color:var(--dsw-alias-label-primary); cursor:pointer; }
.ops-small:disabled { opacity:.4; cursor:not-allowed; }
.ops-reset { border:none; background:none; padding:0; font:inherit; font-size:12px; line-height:1.5; color:var(--dsw-alias-label-secondary); cursor:pointer; }
.ops-reset:disabled { opacity:.4; cursor:default; }
.ops-status-lead { margin:0 0 12px; color:var(--dsw-alias-label-secondary); font-size:13px; line-height:1.6; }
.ops-status-note { margin:12px 0 0; color:var(--dsw-alias-label-tertiary); font-size:12px; line-height:1.6; }
.ops-row-action { margin-left:10px; }
.ops-link { border:none; background:none; padding:0; font:inherit; color:var(--dsw-alias-label-secondary); text-decoration:underline; text-underline-offset:2px; cursor:pointer; }
.ops-link:hover { color:var(--dsw-alias-label-primary); }
.ops-note { color:var(--dsw-alias-label-tertiary); font-size:12px; line-height:1.6; }
.ops-text-button:focus-visible, .ops-primary:focus-visible, .ops-settings-primary:focus-visible, .ops-small:focus-visible, .ops-reset:focus-visible, .ops-input:focus-visible, .ops-choice input:focus-visible { outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary)); outline-offset:1px; }
.ops-detail { display:flex; flex-direction:column; gap:12px; min-width:0; }
.ops-detail-head { display:flex; align-items:center; gap:10px; flex-wrap:wrap; min-width:0; }
.ops-detail-title { margin:0; flex:none; font-size:13px; font-weight:600; line-height:20px; color:var(--dsw-alias-label-primary); }
.ops-detail-metric { font-size:12px; line-height:18px; color:var(--dsw-alias-label-tertiary); }
.ops-detail-action { margin-left:auto; flex:none; }
.ops-status-card { display:flex; flex-direction:column; gap:10px; padding:14px; border:.5px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-lg); min-width:0; }
/* The facts sit on their own surface, the way the PowerShell plugin's card nests its
   estimate block: the card is the object, the shaded body is what it reports. */
.ops-status-body { padding:12px; border-radius:var(--dsw-radius-md); background:var(--dsw-alias-interactive-bg-hover); min-width:0; }
.ops-facts { display:grid; gap:6px; margin:0; }
/* Native description list: max-content label column, baseline alignment, 14px gap. */
.ops-facts > div { display:grid; grid-template-columns:max-content minmax(0,1fr); align-items:baseline; column-gap:14px; }
.ops-facts dt { color:var(--dsw-alias-label-tertiary); font-size:13px; }
.ops-facts dd { margin:0; overflow-wrap:anywhere; font-size:13px; }
.ops-note { margin:0; font-size:12px; line-height:1.6; color:var(--dsw-alias-label-tertiary); }
.ops-preview { display:flex; flex-direction:column; gap:10px; padding:12px; border-radius:var(--dsw-radius-md); background:var(--dsw-alias-interactive-bg-hover); font-size:13px; }
.ops-preview ul { margin:0; padding-left:20px; line-height:1.55; overflow-wrap:anywhere; }
.ops-result { display:flex; flex-direction:column; gap:4px; font-size:12px; line-height:1.5; color:var(--dsw-alias-label-secondary); }
.ops-result p { margin:0; }
@media(max-width:440px) { .ops-facts > div { grid-template-columns:1fr; gap:2px; } }
`;

}},
"client/index.js":{imports:{"../settings/runtime-contract.js":"settings/runtime-contract.js","./locales.js":"client/locales.js","./row-settings.js":"client/row-settings.js","./detail.js":"client/detail.js","./row-schema.js":"client/row-schema.js","./styles.js":"client/styles.js"},run(module,exports,require){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.inject = exports.name = void 0;
exports.apply = apply;
const jsx_runtime_1 = require("react/jsx-runtime");
const runtime_contract_js_1 = require("../settings/runtime-contract.js");
const locales_js_1 = require("./locales.js");
const row_settings_js_1 = require("./row-settings.js");
const detail_js_1 = require("./detail.js");
const row_schema_js_1 = require("./row-schema.js");
const styles_js_1 = require("./styles.js");
exports.name = 'dsh-ops-settings';
exports.inject = ['slots', 'locale', 'remote'];
async function apply(ctx) {
    ctx.effect(() => ctx.locale.register('dshOps', { en: locales_js_1.en, zh: locales_js_1.zh }), 'dsh-ops: settings dictionaries');
    // Reach the remote through the service object, not through `ctx.remote.*`: the
    // dotted property is traced and only readable from a context that injects that
    // service, which a render callback is not.
    const remote = ctx.get('remote');
    // A missing remote must not blank the page: configuration still works, and the
    // status card reports the failure instead of pretending the runtime is fine.
    let mountError;
    try {
        await remote.$mount(runtime_contract_js_1.RUNTIME_REMOTE);
    }
    catch (error) {
        mountError = error instanceof Error ? error.message : String(error);
    }
    // Resolve the namespace once, here: `remote.opsSettings` is traced, so it may
    // only be read from this context. A render callback is not this context, and a
    // lazy read there is exactly what used to crash the status card.
    // The client-side service key is `remote.<namespace>`; read it through the
    // registry (`ctx.get`) because the dotted *property* is traced and throws
    // outside this context. Package name is the documented alias.
    const lookup = () => ctx.get('remote.opsSettings')
        ?? ctx.get('remote.dsh-ops');
    let mounted;
    try {
        mounted = lookup();
    }
    catch {
        mounted = undefined;
    }
    // The components already treat a thrown call as a reported failure, so the
    // fallback throws rather than inventing a remote error envelope.
    const reason = mounted === undefined
        ? `dsh-ops: the opsSettings remote is unavailable${mountError === undefined ? '' : `: ${mountError}`}`
        : '';
    const miss = async () => { throw new Error(reason); };
    const api = mounted ?? { snapshot: miss, plan: miss, select: miss, execute: miss, applyDefaultPreset: miss };
    // The host's own installer; a slot render may not read it, so resolve it here.
    const plugins = (ctx.get('remote.pluginManager') ?? undefined);
    let pwsh7Installed;
    try {
        const list = await plugins?.listPlugins();
        const rows = Array.isArray(list) ? list : list?.value;
        if (Array.isArray(rows))
            pwsh7Installed = rows.some(row => typeof row === 'object' && row !== null
                && ['entryId', 'moduleName', 'patchId'].some(key => typeof row[key] === 'string'
                    && (row[key]).includes('dsh-win-pwsh7')));
    }
    catch {
        pwsh7Installed = undefined;
    }
    ctx.effect(() => {
        const style = document.createElement('style');
        style.dataset.dshOpsSettings = 'true';
        style.textContent = styles_js_1.SETTINGS_CSS;
        document.head.append(style);
        return () => style.remove();
    }, 'dsh-ops: settings styles');
    // One page for the one row the bundle inserts. The row carries the whole
    // configuration, so a saved row override still opens this page.
    ctx.slots.inject('plugins.row.config', function* () {
        yield ctx.slots.register({ name: 'plugins.row.config', key: `${row_schema_js_1.ROW_ID}#${row_schema_js_1.ROW_ID}`, locale: 'dshOps' }, (props) => props.view === 'summary'
            ? (0, jsx_runtime_1.jsx)(jsx_runtime_1.Fragment, { children: props.t('rowSummary') })
            : (0, jsx_runtime_1.jsx)(row_settings_js_1.RowSettings, { ...props, pwsh7Installed: pwsh7Installed, plugins: plugins, api: api }));
    });
    // The status card reports the Host runtime; a row without runtime facts renders
    // nothing, and a disabled bundle or row renders nothing either. Configuration
    // stays on the row's own page, which is the one native slot that hands a page a
    // writable form for this row; the bundle page only carries this card.
    ctx.slots.inject('plugins.detail.section', function* () {
        yield ctx.slots.register({ name: 'plugins.detail.section', id: 'dsh-ops.diagnostics', order: 50, locale: 'dshOps' }, (props) => (0, jsx_runtime_1.jsx)(detail_js_1.DiagnosticsSection, { ...props, api: api, plugins: plugins }));
    });
}

}}};
const cache=Object.create(null);
function load(id){if(cache[id])return cache[id].exports;const entry=modules[id];if(!entry)throw new Error("Unknown OPS browser module: "+id);const module={exports:{}};cache[id]=module;entry.run(module,module.exports,request=>Object.hasOwn(entry.imports,request)?load(entry.imports[request]):require(request));return module.exports;}
return load("client/index.js");
}});
