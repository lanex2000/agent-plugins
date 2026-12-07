import { jsx as _jsx, Fragment as _Fragment, jsxs as _jsxs } from "react/jsx-runtime";
/**
 * The configuration page of the single `dsh-ops` row.
 *
 * Two bundle switches, four per preset, and one card for the opt-in features.
 * Presets start on, so they also start collapsed: a card is one line until the
 * operator opens it, and the enable switch stays outside the disclosure so a click
 * never changes both at once.
 */
import { useEffect, useMemo, useState } from 'react';
import { FormActions, Unavailable, errorText, useEditor } from './forms.js';
import { groupsFor, bundleGates, changedFields, executorDiffers, executorOps, flatKey, readExecutor, readRowValues } from './row-schema.js';
/** Configuration page of the row; `row-settings.tsx` binds the native Switch. */
export function RowForm(props) {
    const { form, t, Switch, pwsh7Installed, executor } = props;
    // A stable reader: a fresh closure would re-run the editor's effect every render.
    const read = useMemo(() => (value) => readRowValues(value, { pwsh7Installed }), [pwsh7Installed]);
    const editor = useEditor(form, read, t);
    const [opened, setOpened] = useState({});
    const [choice, setChoice] = useState(() => readExecutor(form?.state.value ?? {}));
    const [check, setCheck] = useState();
    const [saving, setSaving] = useState(false);
    // The saved row is the baseline: a Host reload while the page is dirty must not
    // silently adopt somebody else's executor.
    useEffect(() => {
        if (editor.dirty)
            return;
        setChoice(readExecutor(editor.baseline));
        setCheck(undefined);
    }, [editor.baseline, editor.dirty]);
    if (!editor.ready)
        return _jsx(Unavailable, { ...props });
    const draft = editor.draft, gates = bundleGates(draft);
    const savedChoice = readExecutor(editor.baseline);
    const executorDirty = executorDiffers(choice, editor.baseline);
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
            setCheck({ ok: false, text: errorText(error) });
        }
    }
    /** Save switches and the executor in one revision-checked write. */
    async function submit(event) {
        event.preventDefault();
        if (editor.busy || saving)
            return;
        const operations = changedFields(draft, editor.baseline, { pwsh7Installed });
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
                operations.push(...executorOps(editor.baseline, { clear: answer.value.clear,
                    ...(answer.value.file === undefined ? {} : { file: answer.value.file }) }));
            }
            catch (error) {
                setCheck({ ok: false, text: errorText(error) });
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
    return _jsxs("form", { className: "ops-settings", onSubmit: event => { void submit(event); }, children: [groupsFor(editor.baseline).map(group => {
                const enabled = group.toggle ? draft[`${group.id}.enabled`] !== false : true;
                // Disabling a preset greys its switches; it does not close the card.
                const expanded = opened[group.id] ?? !group.toggle;
                const showBody = group.fields.length > 0 && expanded;
                const head = _jsxs(_Fragment, { children: [_jsx("h4", { className: "ops-group-title", children: group.labelText ?? t(group.label) }), group.hint !== undefined && _jsx("p", { className: "ops-field-hint", children: t(group.hint) })] });
                return _jsxs("section", { className: "ops-group ops-card", children: [_jsxs("div", { className: "ops-group-head", children: [group.toggle ? _jsxs("button", { type: "button", className: "ops-disclosure", "aria-expanded": expanded, "aria-label": `${t(expanded ? 'collapseGroup' : 'expandGroup')} ${group.labelText ?? t(group.label)}`, onClick: () => setOpened({ ...opened, [group.id]: !expanded }), children: [_jsx(Chevron, { open: expanded }), _jsx("span", { className: "ops-field-text", children: head })] }) : _jsx("div", { className: "ops-field-text", children: head }), group.toggle && _jsx(Switch, { checked: enabled, label: group.labelText ?? t(group.label), disabled: editor.busy, onChange: (checked) => set(flatKey(group.togglePath ?? [group.id, 'enabled']), checked) })] }), group.id === 'other' && explicitOff && _jsx("p", { className: "ops-field-hint", children: t('pwsh7ExplicitOffHint') }), showBody && _jsx("div", { className: "ops-card-body", children: group.fields.map(spec => {
                                const shellOff = spec.path[0] === 'presets' && spec.path.at(-1) === 'hidePwsh' && draft[flatKey(['presets', spec.path[1], 'shell'])] === false;
                                const locked = shellOff || pwsh7Link && spec.path.at(-1) === 'hidePwsh';
                                return _jsx(SwitchRow, { spec: spec, checked: locked ? false : draft[flatKey(spec.path)] !== false, gate: !spec.disabled && !locked && (spec.gatedBy === undefined || gates[spec.gatedBy]) && enabled, busy: editor.busy, t: t, Switch: Switch, onChange: checked => set(flatKey(spec.path), checked) }, flatKey(spec.path));
                            }) })] }, group.id);
            }), _jsxs("section", { className: "ops-group ops-card", children: [_jsx("div", { className: "ops-group-head", children: _jsxs("div", { className: "ops-field-text", children: [_jsx("h4", { className: "ops-group-title", children: t('executorTitle') }), _jsx("p", { className: "ops-field-hint", children: t('executorHint') })] }) }), _jsxs("div", { className: "ops-card-body", children: [savedChoice.engine === 'mixed' && _jsx("p", { className: "ops-field-hint", children: t('executorMixed') }), _jsxs("label", { className: "ops-choice", children: [_jsx("input", { type: "radio", name: "ops-executor", checked: choice.engine === 'niubash', disabled: editor.busy || saving, onChange: () => { setChoice({ engine: 'niubash', path: '' }); setCheck(undefined); } }), _jsxs("span", { className: "ops-field-text", children: [_jsx("span", { className: "ops-field-label", children: t('executorNiubash') }), _jsx("span", { className: "ops-field-hint", children: t('executorNiubashHint') })] })] }), _jsxs("label", { className: "ops-choice", children: [_jsx("input", { type: "radio", name: "ops-executor", checked: choice.engine === 'git', disabled: editor.busy || saving, onChange: () => setChoice({ engine: 'git', path: savedChoice.engine === 'git' ? savedChoice.path : '' }) }), _jsxs("span", { className: "ops-field-text", children: [_jsx("span", { className: "ops-field-label", children: t('executorGit') }), _jsx("span", { className: "ops-field-hint", children: t('executorGitHint') })] })] }), choice.engine === 'git' && _jsxs(_Fragment, { children: [_jsxs("div", { className: "ops-field", children: [_jsx("span", { className: "ops-field-label", children: t('executorCandidates') }), candidates.length === 0
                                                ? _jsx("p", { className: "ops-field-hint", children: t('executorNoCandidates') })
                                                : _jsx("div", { className: "ops-actions", children: candidates.map(file => _jsx("button", { type: "button", className: "ops-text-button ops-candidate", title: file, disabled: editor.busy || saving, onClick: () => { setChoice({ engine: 'git', path: file }); void inspectPath(file); }, children: file }, file)) }), _jsx("div", { className: "ops-actions", children: _jsx("button", { type: "button", className: "ops-text-button", disabled: editor.busy || saving || executor.busy, onClick: () => executor.refresh(), children: t('executorScan') }) })] }), _jsxs("label", { className: "ops-field", children: [_jsx("span", { className: "ops-field-label", children: t('executorPath') }), _jsx("input", { className: "ops-input", type: "text", value: choice.path, placeholder: t('executorPathPlaceholder'), disabled: editor.busy || saving, "aria-invalid": check?.ok === false, onChange: event => setChoice({ engine: 'git', path: event.target.value }), onBlur: () => void inspectPath(choice.path) }), _jsx("div", { className: "ops-actions", children: _jsx("button", { type: "button", className: "ops-text-button", disabled: editor.busy || saving || choice.path.trim() === '', onClick: () => void inspectPath(choice.path), children: t('executorCheck') }) }), check !== undefined && _jsx("p", { className: check.ok ? 'ops-field-hint' : 'ops-field-error', role: "status", children: check.text })] })] }), _jsx("p", { className: "ops-field-hint", children: t('executorAppliesOnSave') })] })] }, "bash-executor"), _jsx(FormActions, { busy: editor.busy || saving, dirty: editor.dirty || executorDirty, valid: true, reset: () => { editor.reset(); setChoice(savedChoice); setCheck(undefined); }, message: editor.message, t: t })] });
}
function SwitchRow(props) {
    const { spec, checked, gate, busy, t, Switch, onChange } = props;
    return _jsx("div", { className: "ops-field", children: _jsxs("div", { className: "ops-switch-row", children: [_jsxs("div", { className: "ops-field-text", children: [_jsx("span", { className: "ops-field-label", children: t(spec.label) }), spec.hint !== undefined && _jsx("p", { className: "ops-field-hint", children: t(spec.hint) })] }), _jsx(Switch, { checked: checked, label: t(spec.label), disabled: busy || !gate, onChange: onChange })] }) });
}
/** The host's disclosure chevron, copied from the native group toggle (12px, 1px stroke). */
function Chevron({ open }) {
    return _jsx("svg", { className: "ops-chevron", width: "12", height: "12", viewBox: "0 0 16 16", fill: "none", strokeWidth: "1", "aria-hidden": "true", style: { transform: open ? 'none' : 'rotate(-90deg)' }, children: _jsx("path", { d: "M4 6L7.29289 9.29289C7.68342 9.68342 8.31658 9.68342 8.70711 9.29289L12 6", stroke: "currentColor" }) });
}
