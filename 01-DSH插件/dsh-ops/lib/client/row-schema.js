/** The row id the single bundle row declares. */
export const ROW_ID = 'dsh-ops';
const at = (section, key) => [section, key];
const field = (path, label, hint, gatedBy) => ({ path, label, hint, ...(gatedBy === undefined ? {} : { gatedBy }) });
/** The bundle switches: the four gates; the default preset has its own action. */
export const GLOBAL = Object.freeze([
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
export const GROUPS = Object.freeze([
    { id: 'global', label: 'groupGlobal', hint: 'groupGlobalHint', toggle: false, fields: GLOBAL },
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
export const flatKey = (path) => path.join('.');
/**
 * Read the page values out of the raw saved config.
 * @param raw - the host-provided saved values.
 * @param options - detection inputs the saved values do not carry.
 * @returns one value per switch.
 */
export function groupsFor(raw) {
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
    return [...GROUPS.slice(0, -1), ...custom, GROUPS[GROUPS.length - 1]];
}
export function readRowValues(raw, options = {}) {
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
            draft[flatKey(path)] = read(path);
        }
        for (const spec of group.fields)
            draft[flatKey(spec.path)] = read(spec.path);
    }
    return draft;
}
/**
 * The bundle switches as the draft holds them.
 * @param draft - the current page values.
 * @returns the gate each preset's gated switches are checked against.
 */
export function bundleGates(draft) {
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
export function changedFields(draft, raw, options = {}) {
    const baseline = readRowValues(raw, options);
    const operations = [];
    for (const group of groupsFor(raw)) {
        const paths = group.toggle
            ? [group.togglePath ?? at(group.id, 'enabled'), ...group.fields.map(spec => spec.path)]
            : group.fields.map(spec => spec.path);
        for (const path of paths) {
            const flat = flatKey(path);
            if (path[0] === 'presets' && path.at(-1) === 'hidePwsh' && draft[flatKey(['presets', path[1], 'shell'])] === false)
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
export const EXECUTOR_SECTIONS = Object.freeze(['minimal', 'standard', 'ptc', 'ops-ptc', 'cordis']);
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
    for (const section of EXECUTOR_SECTIONS) {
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
export function readExecutor(raw) {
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
export function executorDiffers(choice, raw) {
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
export function executorOps(raw, selection) {
    const saved = savedBashPaths(raw);
    if (selection.clear)
        return saved.map(entry => ({ op: 'unset', path: [...entry.path] }));
    if (selection.file === undefined)
        return [];
    const file = selection.file;
    const operations = [];
    for (const section of EXECUTOR_SECTIONS) {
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
