import { Button } from "@components/Button";
import { FormSwitch } from "@components/FormSwitch";
import { TextInput, useEffect, useRef, useState } from "@webpack/common";

import type { CommunitySettings, SettingsValues } from "./membershipSettings";
import { MAX_DESCRIPTION, MAX_NAME, textProblem } from "./protocol";
import { SettingsForm, type SettingsPageProps, useSettingsStatus } from "./SettingsParts";

type Draft = { name: string; description: string; direct: boolean; };
type Field = keyof Draft;
const fieldNames: Record<Field, string> = { name: "the name", description: "the description", direct: "who can join" };
const fields = Object.keys(fieldNames) as Field[];

function draftOf(values: SettingsValues): Draft {
    return { name: values.name, description: values.description ?? "", direct: values.direct };
}

function valuesOf(draft: Draft): SettingsValues {
    return { name: draft.name.trim(), description: draft.description.trim() || null, direct: draft.direct };
}

// Spaces at the ends are never saved, so they are no difference.
function differs(field: Field, one: Draft, other: Draft) {
    return valuesOf(one)[field] !== valuesOf(other)[field];
}

// Take everything from the host except what this member has edited since.
export function mergeDraft(draft: Draft, before: Draft, after: Draft): Draft {
    const mine = <K extends Field>(field: K) => differs(field, draft, before) ? draft[field] : after[field];
    return { name: mine("name"), description: mine("description"), direct: mine("direct") };
}

// After a save: what was sent, as it was stored, and what was typed meanwhile
// exactly as it was typed.
function afterSave(draft: Draft, sending: Draft, saved: Draft): Draft {
    const now = <K extends Field>(field: K) => draft[field] === sending[field] ? saved[field] : draft[field];
    return { name: now("name"), description: now("description"), direct: now("direct") };
}

function conflictText(draft: Draft, before: Draft, after: Draft) {
    const theirs = fields.filter(field => differs(field, before, after)).map(field => fieldNames[field]);
    const left = fields.some(field => differs(field, mergeDraft(draft, before, after), after));
    // They may also have changed something and then changed it back.
    const what = theirs.length ? "changed " + new Intl.ListFormat("en").format(theirs) : "saved these settings";
    return `Someone else ${what} first. ` + (left
        ? "Your changes were not saved and are still here. Check them and save again." : "Nothing of yours is left to save.");
}

export function problemText(value: string, max: number, required: boolean) {
    const text = value.trim();
    if (!text) return required ? "Enter a name." : undefined;
    switch (textProblem(text, max)) {
        case undefined: return undefined;
        case "long": return `Use at most ${max} characters. An emoji counts as two or more.`;
        case "empty": return "Use at least one visible character.";
        default: return "Remove invisible characters and characters that change the text direction.";
    }
}

interface TextFieldProps {
    id: string;
    label: string;
    value: string;
    max: number;
    problem?: string;
    theirs?: string;
    placeholder?: string;
    readOnly?: boolean;
    onChange: (value: string) => void;
}

export function TextField({ id, label, value, max, problem, theirs, placeholder, readOnly, onChange }: TextFieldProps) {
    return <section className="ic-settings-field">
        <label htmlFor={id}>{label}</label>
        <TextInput id={id} value={value} placeholder={placeholder} maxLength={null} readOnly={readOnly} onChange={onChange}
            aria-label={label} aria-invalid={!!problem} aria-describedby={id + "-help"} />
        <div id={id + "-help"} className="ic-settings-help">
            {problem ? <span className="ic-settings-problem">{problem}</span> : <span>{value.trim().length} of {max} characters</span>}
            {theirs !== undefined && <span>Someone else changed this to: <bdi>{theirs || "nothing"}</bdi></span>}
        </div>
    </section>;
}

// A save whose answer was lost. Sending exactly this again is safe.
interface Attempt { id: string; revision: number; values: SettingsValues; }

const same = (one: SettingsValues, other: SettingsValues) => fields.every(field => one[field] === other[field]);

export function CommunityOverview({ session, guard, onSaved }: SettingsPageProps) {
    const [base, setBase] = useState<CommunitySettings>();
    const [draft, setDraft] = useState<Draft>({ name: "", description: "", direct: false });
    // The last conflict: what this member had seen, and what the host has.
    const [conflict, setConflict] = useState<{ before: Draft; after: Draft; }>();
    const [busy, setBusy] = useState<"loading" | "saving" | undefined>("loading");
    // Set when nothing can be saved any more. The text stays to be copied.
    const [refused, setRefused] = useState(false);
    const { status, tell, note } = useSettingsStatus();
    const closed = useRef(false);
    const attempt = useRef<Attempt>(undefined);
    // What is in the fields now. A save must not undo what was typed meanwhile.
    const current = useRef(draft);
    current.current = draft;

    const values = valuesOf(draft);
    const nameProblem = problemText(draft.name, MAX_NAME, true);
    const descriptionProblem = problemText(draft.description, MAX_DESCRIPTION, false);
    // While a lost answer is open, the host may have other values than the fields,
    // even if the old ones are back in them.
    const dirty = !!base && !refused && (!same(values, base) || !!attempt.current);

    // Undefined if this member may not, null if the host did not answer.
    const read = () => session.readSettings().catch(() => null);

    function refuse(text: string) {
        setRefused(true);
        tell(text, true);
    }

    async function open() {
        setBusy("loading");
        note("Loading the settings…");
        const settings = await read();
        if (closed.current) return;
        setBusy(undefined);
        if (settings === null) return tell("Couldn’t load the settings.", true);
        if (!settings) return refuse("You can no longer change these settings.");
        setBase(settings);
        setDraft(draftOf(settings));
        note();
    }

    useEffect(() => {
        closed.current = false;
        void open();
        return () => { closed.current = true; };
    }, [session]);

    function edit(change: Partial<Draft>) {
        setDraft(before => ({ ...before, ...change }));
    }

    function takeOver(before: CommunitySettings, latest: CommunitySettings) {
        const [old, after] = [draftOf(before), draftOf(latest)];
        setBase(latest);
        setDraft(mergeDraft(current.current, old, after));
        setConflict({ before: old, after });
        tell(conflictText(current.current, old, after), true);
        onSaved();
    }

    async function reset(before: CommunitySettings) {
        let latest: CommunitySettings | null | undefined = before;
        if (attempt.current) {
            // The host may have saved the last try, so ask what it has now.
            setBusy("loading");
            latest = await read();
            if (closed.current) return;
            setBusy(undefined);
            if (latest === null) return tell("Couldn’t reach the community. Your changes are still here.", true);
            if (!latest) return refuse("You can no longer change these settings.");
            attempt.current = undefined;
        }
        setBase(latest);
        setDraft(draftOf(latest));
        setConflict(undefined);
        tell(latest.revision === before.revision ? "Your changes were undone." : "These are the settings that the community has now.");
    }

    async function save(before: CommunitySettings) {
        setBusy("saving");
        await send(before);
        if (!closed.current) setBusy(undefined);
    }

    async function send(before: CommunitySettings) {
        let from = before;
        const sending = current.current;
        const sent = valuesOf(sending);
        if (attempt.current && (attempt.current.revision !== before.revision || !same(attempt.current.values, sent))) {
            // Something else than the try whose answer was lost. If that one was
            // saved, it is where these changes start, and not somebody else's.
            const latest = await read();
            if (closed.current) return;
            if (latest === null) return tell("Couldn’t reach the community. Your changes are still here.", true);
            if (!latest) return refuse("You can no longer change these settings.");
            const mine = latest.revision === attempt.current.revision + 1 && same(latest, attempt.current.values);
            attempt.current = undefined;
            if (!mine && (latest.revision !== before.revision || !same(latest, before))) return takeOver(before, latest);
            from = latest;
            setBase(latest);
            if (same(latest, sent)) return tell("These are the settings that the community has now.");
        }
        attempt.current ??= { id: crypto.randomUUID(), revision: from.revision, values: sent };
        const result = await session.saveSettings(from, sent, attempt.current.id)
            .catch(() => ({ state: "indeterminate" as const }));
        if (closed.current) return;
        if (result.state === "indeterminate") {
            return tell("Couldn’t confirm whether your changes were saved. Save again to check. Nothing is saved twice.", true);
        }
        attempt.current = undefined;
        if (result.state === "saved") {
            setBase({ ...sent, revision: result.revision });
            setDraft(afterSave(current.current, sending, draftOf(sent)));
            setConflict(undefined);
            tell("Saved.");
            onSaved();
        } else if (result.state === "conflict") {
            const latest = await read();
            if (closed.current) return;
            if (latest === undefined) return refuse("You can no longer change these settings.");
            if (latest) return takeOver(from, latest);
            tell("Someone else changed the settings first, and the new ones couldn’t be loaded. " +
                "Your changes were not saved and are still here.", true);
        } else if (result.state === "limited") {
            tell(`You are saving too often. Your changes are still here. Try again in ${result.seconds} seconds.`, true);
        } else if (result.state === "denied") {
            refuse("You can no longer change these settings, so this was not saved.");
        } else if (result.state === "unauthorized") {
            refuse("Your session has ended, so this was not saved.");
        } else {
            tell("The community refused these values. Change them and try again.", true);
        }
    }

    const theirs = (field: "name" | "description") => conflict && differs(field, conflict.before, conflict.after) &&
        differs(field, draft, conflict.after) ? conflict.after[field] : undefined;
    const readOnly = refused || guard.ended || guard.revoked;
    return <SettingsForm guard={guard} status={status} dirty={dirty} saving={busy === "saving"} stay={refused && !!base}
        blocked={busy !== undefined || !!nameProblem || !!descriptionProblem}
        onSave={() => base && void save(base)} onReset={() => base && void reset(base)}>
        {!base && !busy && !readOnly && <Button type="button" variant="secondary" onClick={() => void open()}>Try again</Button>}
        {base && <>
            <h2>Overview</h2>
            <TextField id="ic-settings-name" label="Server name" value={draft.name} max={MAX_NAME} readOnly={readOnly}
                problem={nameProblem} theirs={theirs("name")} onChange={name => edit({ name })} />
            <TextField id="ic-settings-description" label="Description" value={draft.description} max={MAX_DESCRIPTION} readOnly={readOnly}
                placeholder="What is this community about?" problem={descriptionProblem} theirs={theirs("description")}
                onChange={description => edit({ description })} />
            <FormSwitch title="Require an invite to join" value={!draft.direct} hideBorder disabled={readOnly}
                description="New members need an invite. Everyone who is a member already stays."
                onChange={required => edit({ direct: !required })} />
        </>}
    </SettingsForm>;
}
