import { Button } from "@components/Button";
import { useEffect, useRef, useState } from "@webpack/common";

import { type AutoModRule, type AutoModRules, type AutoModSave, ruleLimits, ruleProblem } from "./membershipAutoMod";
import { SettingsForm, type SettingsPageProps, useSettingsStatus } from "./SettingsParts";

const labels = { 1: "Block Custom Words", 5: "Block Mention Spam" };
const lines = (text: string) => text.split(/[\n,]/).map(word => word.trim()).filter(Boolean);

function Exemptions({ label, options, names, value, readOnly, change }: {
    label: string; options: { id: string; name: string; }[]; names?: { id: string; name: string; }[]; value: string[]; readOnly?: boolean; change: (value: string[]) => void;
}) {
    // Something deleted stays in the list, or a save would drop it unseen.
    const missing = value.filter(id => !options.some(option => option.id === id))
        .map(id => ({ id, name: names?.find(option => option.id === id)?.name ?? id }));
    return <fieldset className="ic-automod-exempt" disabled={readOnly}>
        <legend>{label}</legend>
        {[...options, ...missing].filter(({ id }) => !readOnly || value.includes(id)).map(({ id, name }) => <label key={id}>
            <input type="checkbox" checked={value.includes(id)}
                onChange={event => change(event.target.checked ? [...value, id] : value.filter(other => other !== id))} /> {name}
        </label>)}
    </fieldset>;
}

function RuleFields({ rule, server, readOnly, change }: {
    rule: AutoModRule; server: SettingsPageProps["server"]; readOnly?: boolean; change: (rule: AutoModRule) => void;
}) {
    const problem = ruleProblem(rule);
    return <div className="ic-automod-fields">
        <label>Rule name<input value={rule.name} readOnly={readOnly} onChange={event => change({ ...rule, name: event.target.value })} /></label>
        <label><input type="checkbox" checked={rule.enabled} disabled={readOnly} onChange={event => change({ ...rule, enabled: event.target.checked })} /> Enabled</label>
        {rule.trigger_type === 1 ? <>
            <label>Keywords<textarea defaultValue={rule.keyword_filter.join("\n")} readOnly={readOnly}
                onChange={event => change({ ...rule, keyword_filter: lines(event.target.value) })} /></label>
            <label>Allow List<textarea defaultValue={rule.allow_list.join("\n")} readOnly={readOnly}
                onChange={event => change({ ...rule, allow_list: lines(event.target.value) })} /></label>
            <p>Separate words or phrases with a comma or a new line. Put an asterisk at either end to match part of a word.</p>
        </> : <label>Mention limit<input type="number" min={1} max={50} readOnly={readOnly} value={Number.isNaN(rule.mention_total_limit) ? "" : rule.mention_total_limit}
            onChange={event => change({ ...rule, mention_total_limit: event.target.valueAsNumber })} /></label>}
        <label>Custom message<input value={rule.custom_message ?? ""} readOnly={readOnly} onChange={event => {
            const next: AutoModRule = { ...rule, custom_message: event.target.value };
            if (!next.custom_message) delete next.custom_message;
            change(next);
        }} /></label>
        <p>Only the author sees this message when AutoMod blocks their text.</p>
        <Exemptions label="Exempt roles" options={(server.roles ?? []).filter(role => role.id !== "everyone")}
            value={rule.exempt_roles} readOnly={readOnly} change={exempt_roles => change({ ...rule, exempt_roles })} />
        {/* The host looks at the channel itself, so an exempt category would do nothing. */}
        <Exemptions label="Exempt channels" options={server.channels.filter(channel => channel.type !== "category")} names={server.channels}
            value={rule.exempt_channels} readOnly={readOnly} change={exempt_channels => change({ ...rule, exempt_channels })} />
        <div className="ic-settings-problem" role="status">{problem}</div>
    </div>;
}

export function AutoModPage({ session, server, guard, onSaved }: SettingsPageProps) {
    const [base, setBase] = useState<AutoModRules>();
    const [rules, setRules] = useState<AutoModRule[]>([]);
    const [conflict, setConflict] = useState<true | AutoModRules>();
    const [pending, setPending] = useState<AutoModSave>();
    const [busy, setBusy] = useState(false);
    const [formVersion, setFormVersion] = useState(0);
    const added = useRef<string>(undefined);
    const heading = useRef<HTMLHeadingElement>(null);
    const live = useRef(false);
    const inFlight = useRef(false);
    // Without the right or the session the fields stay, so that the text can be copied.
    const [refused, setRefused] = useState(false);
    const readOnly = refused || guard.ended || !!guard.revoked;
    const { status, note, tell } = useSettingsStatus();
    const dirty = !!base && JSON.stringify(base.rules) !== JSON.stringify(rules);
    const failed = rules.some(rule => !!ruleProblem(rule));

    function refuse(text: string) {
        setRefused(true);
        tell(text, true);
        onSaved();
    }

    async function run(work: () => Promise<void>) {
        if (inFlight.current) return;
        inFlight.current = true;
        setBusy(true);
        try { await work(); }
        finally { inFlight.current = false; if (live.current) setBusy(false); }
    }

    async function read(newer = false) {
        const result = await session.autoMod().catch(() => undefined);
        if (!live.current) return;
        if (result?.state === "denied") return refuse("You can no longer see or change AutoMod rules.");
        if (result?.state === "unauthorized") return refuse("Your session has ended.");
        if (result?.state !== "loaded") return tell(newer ? "Could not load the newer rules. Your draft is still here." : "Could not load AutoMod rules.", true);
        const current = { revision: result.revision, rules: result.rules };
        if (newer) {
            setConflict(current);
            tell("Someone saved newer AutoMod rules. Review them below. Your draft is still here.", true);
        } else {
            setBase(current);
            setRules(current.rules);
            note();
        }
    }

    useEffect(() => {
        live.current = true;
        note("Loading AutoMod rules…");
        void run(() => read());
        return () => { live.current = false; };
    }, [session]);

    async function save() {
        if (!base || conflict || failed || readOnly) return;
        const change = pending ?? { revision: base.revision, rules, request_id: crypto.randomUUID() };
        note("Saving AutoMod rules…");
        const result = await session.autoMod(change).catch(() => undefined);
        if (!live.current) return;
        setPending(undefined);
        if (result?.state === "unauthorized") return refuse("Your session has ended, so this was not saved.");
        if (result?.state === "denied") return refuse("You can no longer change AutoMod rules, so this was not saved.");
        if (result?.state === "limited") {
            return tell(`You are saving too often. Your changes are still here. Try again in ${result.seconds} seconds.`, true);
        }
        if (result?.state === "saved") {
            setBase({ revision: result.revision, rules: change.rules });
            return tell("AutoMod rules saved.");
        }
        if (result?.state === "conflict") {
            setConflict(true);
            return read(true);
        }
        if (result?.state === "invalid") return tell("The server refused these rules. Review your changes and try again.", true);
        setPending(change);
        tell("The server did not confirm the save. Retry to check the same request.", true);
    }

    function add(trigger_type: 1 | 5) {
        const id = crypto.randomUUID();
        added.current = id;
        setRules([...rules, {
            id, trigger_type, name: labels[trigger_type], enabled: true, keyword_filter: [], allow_list: [],
            exempt_channels: [], exempt_roles: [], ...trigger_type === 5 && { mention_total_limit: 5 }
        }]);
    }

    function reset() {
        const current = typeof conflict === "object" ? conflict : base;
        if (!current) return;
        setBase(current);
        setRules(current.rules);
        setConflict(undefined);
        setPending(undefined);
        setFormVersion(formVersion + 1);
        note();
    }

    return <SettingsForm guard={guard} status={status} dirty={!refused && (dirty || !!pending)} stay={refused && !!base} saving={busy}
        blocked={!base || failed || !!conflict || refused} saveLabel={pending ? "Retry save" : "Save changes"}
        onSave={() => void run(save)} onReset={reset}>
        <h2 ref={heading} tabIndex={-1}>AutoMod</h2>
        <p>Block messages with custom words or too many mentions.</p>
        {!base && !busy && !readOnly && <Button type="button" onClick={() => void run(() => read())}>Retry loading rules</Button>}
        {conflict === true && <Button type="button" disabled={busy || readOnly} onClick={() => void run(() => read(true))}>Load newer rules</Button>}
        {typeof conflict === "object" && <section aria-label="Newer rules on the server">
            <h3>Newer rules on the server</h3>
            {conflict.rules.length ? <div className="ic-audit">{conflict.rules.map(rule => <div key={rule.id}>
                <h4>{rule.name} · {rule.enabled ? "Enabled" : "Disabled"}</h4>
                <RuleFields rule={rule} server={server} readOnly change={() => {}} />
            </div>)}</div> : <p>No rules.</p>}
            <p>Keeping your draft lets you replace these rules the next time you save.</p>
            <Button type="button" disabled={readOnly} onClick={() => {
                setBase(conflict);
                setConflict(undefined);
                tell("Draft kept. Save changes when you’re ready.");
            }}>Keep draft</Button>
        </section>}
        {base && <fieldset className="ic-automod-rules" disabled={busy || !!pending && !readOnly}>
            <legend>Rules</legend>
            {([1, 5] as const).map(trigger => <section key={trigger} className="ic-automod-group">
                <h3>{labels[trigger]}</h3>
                <Button type="button" disabled={readOnly || rules.filter(rule => rule.trigger_type === trigger).length >= ruleLimits[trigger]}
                    onClick={() => add(trigger)}>
                    {trigger === 1 ? "Create keyword rule" : "Create mention rule"}
                </Button>
                {rules.filter(rule => rule.trigger_type === trigger).map(rule => <details key={formVersion + ":" + rule.id}
                    className="ic-automod-rule">
                    <summary ref={node => { if (node && rule.id === added.current) {
                        (node.parentElement as HTMLDetailsElement).open = true;
                        added.current = undefined;
                        node.focus();
                    } }}>
                        {rule.name || "Untitled rule"} · {rule.enabled ? "Enabled" : "Disabled"}{ruleProblem(rule) && " · Needs a change"}
                    </summary>
                    <RuleFields rule={rule} server={server} readOnly={readOnly}
                        change={next => setRules(rules.map(item => item.id === rule.id ? next : item))} />
                    <Button type="button" disabled={readOnly} onClick={() => {
                        setRules(rules.filter(item => item.id !== rule.id));
                        heading.current?.focus();
                    }}>Delete rule</Button>
                </details>)}
            </section>)}
        </fieldset>}
    </SettingsForm>;
}
