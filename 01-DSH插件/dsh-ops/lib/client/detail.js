import { jsx as _jsx, Fragment as _Fragment, jsxs as _jsxs } from "react/jsx-runtime";
import { useEffect, useState } from 'react';
import { useRuntime } from './runtime.js';
import { PLAN_KEYS } from './locales.js';
/** This plugin's package name; the detail slot is mounted for every plugin. */
const PACKAGE = 'dsh-ops';
/** The companion plugin this page can install; the only spec it is allowed to pass. */
const PWSH7 = 'dsh-win-pwsh7';
import { ROW_ID } from './row-schema.js';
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
export function statusView(snapshot, t) {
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
export function planLine(line, t) {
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
export function hasStatus(subject) {
    if (subject.kind === 'item')
        return false;
    // The section belongs to this plugin only: the slot is mounted for every detail
    // page, so matching on the subject kind alone painted the card on other plugins.
    if (subject.pkg.name !== PACKAGE)
        return false;
    if (subject.kind === 'bundle')
        return true;
    return subject.row.rowId === ROW_ID;
}
/**
 * The `plugins.detail.section` contribution.
 * @param props - the page subject, its translator and the runtime remote.
 * @returns the section, or null on a page it has nothing for.
 */
export function DiagnosticsSection(props) {
    const { subject, t, api, plugins } = props;
    if (!hasStatus(subject))
        return null;
    const enabled = subject.kind === 'bundle' ? subject.pkg.enabled : subject.kind === 'row' ? subject.row.enabled : false;
    if (!enabled)
        return null;
    return _jsxs(_Fragment, { children: [_jsx(RuntimeStatus, { api: api, t: t, plugins: plugins }), _jsx(DefaultPresetCard, { api: api, t: t })] });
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
    const [busy, setBusy] = useState(false);
    const [note, setNote] = useState();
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
    return _jsx("section", { className: "ops-detail", "aria-label": t('defaultPresetTitle'), children: _jsxs("div", { className: "ops-status-card", children: [_jsx("div", { className: "ops-detail-head", children: _jsx("h3", { className: "ops-detail-title", children: t('defaultPresetTitle') }) }), _jsx("p", { className: "ops-field-hint", children: t('defaultPresetHint') }), _jsx("div", { className: "ops-actions", children: _jsx("button", { type: "button", className: "ops-small", disabled: busy, onClick: () => { void run(); }, children: busy ? t('defaultPresetBusy') : t('defaultPresetAction') }) }), note !== undefined && _jsx("p", { className: note.ok ? 'ops-note' : 'ops-field-error', role: "status", children: note.text })] }) });
}
function RuntimeStatus({ api, t, plugins }) {
    const runtime = useRuntime(api);
    const view = statusView(runtime.snapshot, t);
    const [install, setInstall] = useState('idle');
    const [pwshPlan, setPwshPlan] = useState({});
    const [elapsed, setElapsed] = useState(0);
    const [installError, setInstallError] = useState('');
    // installBundle blocks until the host applies it; a ticking line is the only honest
    // progress signal a page has, and it proves the action is not frozen.
    useEffect(() => {
        if (install !== 'running')
            return;
        setElapsed(0);
        const timer = setInterval(() => setElapsed(seconds => seconds + 1), 1000);
        return () => clearInterval(timer);
    }, [install]);
    const [workElapsed, setWorkElapsed] = useState(0);
    useEffect(() => {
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
    const [companion, setCompanion] = useState({ state: 'unknown' });
    useEffect(() => {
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
        }).catch(() => { if (current)
            setCompanion({ state: 'unknown' }); });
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
    return _jsx("section", { className: "ops-detail", "aria-label": t('runtime'), children: _jsxs("div", { className: "ops-status-card", children: [_jsxs("div", { className: "ops-detail-head", children: [_jsx("h3", { className: "ops-detail-title", children: t('runtimeTitle') }), runtime.at !== undefined && _jsxs("span", { className: "ops-detail-metric", children: [t('refreshedAt'), " ", runtime.at] }), _jsx("button", { type: "button", className: "ops-small ops-detail-action", disabled: runtime.busy, onClick: () => void runtime.refresh(), children: runtime.busy ? t('redetecting') : t('redetect') })] }), runtime.snapshot === undefined
                    ? _jsx("p", { className: "ops-note", role: "status", children: runtime.message === '' ? t('noRuntime') : runtime.message })
                    : _jsx(_Fragment, { children: _jsxs("div", { className: "ops-status-body", children: [_jsx("p", { className: "ops-status-lead", children: view.summary }), _jsxs("dl", { className: "ops-facts", children: [view.facts.map(fact => _jsxs("div", { children: [_jsx("dt", { children: fact.label }), _jsx("dd", { children: fact.value })] }, fact.label)), managedRow && _jsxs("div", { children: [_jsx("dt", { children: t('statusManaged') }), _jsx("dd", { children: managed.length === 0
                                                        ? _jsxs(_Fragment, { children: [t('statusNone'), win32 && _jsx("button", { type: "button", className: "ops-link ops-row-action", disabled: runtime.busy, onClick: () => void runtime.preview('install-bash'), children: t('installAction') })] })
                                                        : _jsxs(_Fragment, { children: [managed.map(entry => entry.version).join(', '), owned && _jsx("button", { type: "button", className: "ops-link ops-row-action", disabled: runtime.busy, onClick: () => void runtime.preview('remove-bash'), children: t('removeAction') })] }) })] }), _jsxs("div", { children: [_jsx("dt", { children: t('pwsh7Plugin') }), _jsx("dd", { children: companion.state === 'present'
                                                        ? `${t('pwsh7Present')}${(companion.version ?? runtime.snapshot?.companion) === undefined ? '' : `（${companion.version ?? runtime.snapshot?.companion}）`}`
                                                        : _jsxs(_Fragment, { children: [t('statusNone'), plugins !== undefined && _jsx("button", { type: "button", className: "ops-link ops-row-action", "aria-label": t('installPwsh7'), onClick: () => void openPwshPlan(), children: t('installAction') })] }) })] })] }), _jsx("p", { className: "ops-status-note", children: view.note })] }) }), install === 'planned' && _jsxs("div", { className: "ops-preview", role: "region", "aria-label": t('preview'), children: [_jsxs("ul", { children: [_jsx("li", { children: pwshPlan.version === undefined ? t('pwsh7PlanSource') : t('pwsh7PlanVersion', { version: pwshPlan.version }) }), _jsx("li", { children: t('pwsh7PlanRestart') })] }), pwshPlan.reason !== undefined && _jsx("p", { className: "ops-note", role: "status", children: pwshPlan.reason }), _jsxs("div", { className: "ops-actions", children: [_jsx("button", { type: "button", className: "ops-primary", disabled: runtime.busy, onClick: () => void installPwsh7(), children: t('execute') }), _jsx("button", { type: "button", className: "ops-text-button", onClick: () => setInstall('idle'), children: t('dismiss') })] })] }), install !== 'idle' && install !== 'planned' && _jsx("p", { className: "ops-note", role: "status", children: install === 'running' ? t('pwsh7Installing', { seconds: elapsed }) : install === 'done' ? t('pwsh7Installed') : `${t('pwsh7Failed')}${installError === '' ? '' : ` ${installError}`}` }), runtime.plan !== undefined && _jsxs("div", { className: "ops-preview", role: "region", "aria-label": t('preview'), children: [_jsx("p", { className: "ops-status-lead", children: t(PLAN_KEYS[runtime.plan.action] ?? PLAN_KEYS['install-bash']) }), _jsx("ul", { children: runtime.plan.details.map((line, index) => _jsx("li", { children: planLine(line, t) }, index)) }), runtime.plan.reason !== undefined && _jsx("p", { className: "ops-note", role: "status", children: runtime.plan.reason }), _jsxs("div", { className: "ops-actions", children: [_jsx("button", { type: "button", className: "ops-primary", disabled: !runtime.plan.available || runtime.busy, onClick: () => void runtime.execute(), children: t('execute') }), _jsx("button", { type: "button", className: "ops-text-button", disabled: runtime.busy, onClick: () => runtime.dismiss(), children: t('dismiss') })] })] }), runtime.busy && _jsx("p", { className: "ops-note", role: "status", children: t('busySeconds', { seconds: workElapsed }) }), runtime.busy && _jsx("button", { type: "button", className: "ops-text-button", onClick: () => runtime.cancel(), children: t('cancel') }), runtime.result !== undefined && _jsxs("div", { className: "ops-result", role: "status", children: [_jsx("p", { children: runtime.result.status === 'completed' ? t('resultApplied') : `${t('resultFailed')}${runtime.result.message}` }), runtime.result.exitCode !== undefined && _jsxs("p", { children: [t('exitCode'), ": ", runtime.result.exitCode ?? '—'] }), runtime.result.effectState === 'unknown' && _jsx("p", { children: t('unknownEffect') })] }), runtime.message !== '' && runtime.snapshot !== undefined && _jsx("p", { className: "ops-field-error", role: "status", children: runtime.message })] }) });
}
