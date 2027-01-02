import { Button } from "@components/Button";
import { FormSwitch } from "@components/FormSwitch";
import { Paragraph } from "@components/Paragraph";
import { TextInput, useEffect, useRef, useState } from "@webpack/common";

import { failures, limited, type StepProps, unknown, useAction, useOpen } from "./channelActions";
import {
    afterSave, applyChanges, atEnd, channelChanges, type ChannelDraft, draftOf, mergeChannel, placeIn, siblings, startAfter, step
} from "./channelDraft";
import { ChannelPermissionsPage } from "./ChannelPermissionsPage";
import { problemText, TextField } from "./CommunityOverview";
import type { ForumTag } from "./forum";
import {
    type ChannelChanges, type ChannelType, MAX_CHANNEL_NAME, MAX_GUIDELINES, MAX_TAG_NAME, MAX_TAGS,
    MAX_TOPIC, type NewChannel, type Place, type StoredChannel
} from "./membershipChannelEditor";
import type { Directory } from "./room";
import { SettingsForm, type SettingsPageProps, StatusBox, useReport, useSettingsStatus } from "./SettingsParts";
import { hasCalls } from "./stageScreen";

type View = { page: "list"; } | { page: "create"; parent: string | null; } | { page: "edit" | "delete" | "permissions"; id: string; };

const typeNames: Record<ChannelType, string> = {
    text: "Text", announcement: "Announcement", voice: "Voice", stage: "Stage", forum: "Forum", category: "Category"
};
const what = (type: ChannelType | undefined) => type === "category" ? "category" : "channel";

function CategorySelect({ server, value, label, disabled, onChange }: {
    server: Directory; value: string | null; label: string; disabled?: boolean; onChange: (parent: string | null) => void;
}) {
    return <select aria-label={label} value={value ?? ""} disabled={disabled}
        onChange={event => onChange(event.currentTarget.value || null)}>
        <option value="">No category</option>
        {server.categories?.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
    </select>;
}

function ChannelList({ session, server, guard, onSaved, said, show }: Omit<SettingsPageProps, "target"> & { said?: string; show: (view: View) => void; }) {
    const { status, tell, note } = useSettingsStatus();
    const [busy, setBusy] = useState(false);
    // The directory in which something was moved. The next move is worked out
    // from the new one, so it waits until that has arrived.
    const [moved, setMoved] = useState<Directory>();
    // A category that was chosen for a channel, but the channel is not there yet.
    // Choosing alone moves nothing, because the arrow keys also choose.
    const [chosen, choose] = useState<{ id: string; parent: string | null; }>();
    const act = useAction({ session });
    const open = useOpen();
    const locked = busy || moved === server || guard.ended;
    useReport(guard, false, busy);
    useEffect(() => { if (said) tell(said); }, [said]);
    useEffect(() => {
        if (!moved) return;
        const timer = setTimeout(() => setMoved(undefined), 5000);
        return () => clearTimeout(timer);
    }, [moved]);

    async function move(id: string, name: string, from: Place, to: Place | undefined, quiet = true) {
        if (!to || locked) return;
        setBusy(true);
        const result = await act({ action: "move", id, from, to });
        if (!open.current) return;
        setBusy(false);
        if (result.state === "saved") {
            setMoved(server);
            choose(undefined);
            // An arrow keeps the focus, so that it can be pressed again.
            (quiet ? note : tell)(`Moved ${name}.`);
        } else if (result.state === "conflict") tell(`Someone else moved or deleted something here first, so ${name} was not moved. Look at the list and try again.`, true);
        else if (result.state === "limited") tell(limited(result.seconds), true);
        else tell(failures[result.state] ?? "Couldn’t confirm the move. The list shows what the community has now.", true);
        onSaved();
    }

    function row({ id, name, type }: { id: string; name: string; type: ChannelType; }, list: { id: string; }[], parent: string | null) {
        const from = placeIn(list, parent, id);
        const goal = chosen?.id === id ? chosen.parent : parent;
        const goalName = server.categories?.find(category => category.id === goal)?.name ?? "no category";
        const [up, down] = [step(list, parent, id, -1), step(list, parent, id, 1)];
        return <div className="ic-channel-row" data-type={type}>
            <button type="button" id={"ic-channel-edit-" + id} onClick={() => show({ page: "edit", id })} aria-label={`Edit ${name}, ${typeNames[type]}`}>
                <bdi>{name}</bdi> <span>{typeNames[type]}</span>
            </button>
            {type !== "category" && <CategorySelect server={server} value={goal} label={`Category of ${name}`} disabled={guard.ended}
                onChange={next => choose(next === parent ? undefined : { id, parent: next })} />}
            {goal !== parent && <Button type="button" size="small" aria-label={`Move ${name} to ${goalName}`} disabled={locked}
                onClick={() => void move(id, name, from, atEnd(siblings(server.channels, goal), goal), false)}>Move</Button>}
            {/* Not disabled at the ends or while moving: that would take the focus away. */}
            <button type="button" aria-label={`Move ${name} up`} aria-disabled={locked || !up} onClick={() => void move(id, name, from, up)}>↑</button>
            <button type="button" aria-label={`Move ${name} down`} aria-disabled={locked || !down} onClick={() => void move(id, name, from, down)}>↓</button>
        </div>;
    }

    const categories = server.categories ?? [];
    const loose = siblings(server.channels, null);
    return <section className="ic-settings">
        <StatusBox {...status} />
        <div className="ic-settings-scroll">
            <h2>Channels</h2>
            <div className="ic-channel-buttons">
                <Button size="small" disabled={guard.ended} onClick={() => show({ page: "create", parent: null })}>Create channel or category</Button>
            </div>
            <ul className="ic-channel-list" aria-label="Channels without a category">
                {loose.map(channel => <li key={channel.id}>{row(channel, loose, null)}</li>)}
            </ul>
            <ul className="ic-channel-list" aria-label="Categories">
                {categories.map(({ id, name }) => {
                    const inside = siblings(server.channels, id);
                    return <li key={id}>
                        {row({ id, name, type: "category" }, categories, null)}
                        <ul aria-label={"Channels in " + name}>
                            {inside.map(channel => <li key={channel.id}>{row(channel, inside, id)}</li>)}
                        </ul>
                    </li>;
                })}
            </ul>
        </div>
    </section>;
}

const slowmodes = [
    [0, "Off"], [5, "5 seconds"], [10, "10 seconds"], [15, "15 seconds"], [30, "30 seconds"], [60, "1 minute"], [120, "2 minutes"],
    [300, "5 minutes"], [600, "10 minutes"], [900, "15 minutes"], [1800, "30 minutes"], [3600, "1 hour"], [7200, "2 hours"], [21_600, "6 hours"]
] as const;

export function tagProblem(tags: ForumTag[]) {
    if (!tags.length) return "A forum needs at least one tag.";
    for (const tag of tags) {
        const problem = problemText(tag.name, MAX_TAG_NAME, true);
        if (problem) return problem === "Enter a name." ? "Every tag needs a name." : `Tag “${tag.name.trim()}”: ${problem}`;
    }
    const names = tags.map(tag => tag.name.trim().toLowerCase());
    return new Set(names).size < names.length ? "Two tags have the same name." : undefined;
}

export const newTag = (name = ""): ForumTag => ({ id: "tag-" + crypto.randomUUID(), name, required: false, restricted: false });

function ForumFields({ guidelines, tags, theirs, readOnly, onGuidelines, onTags }: {
    guidelines: string; tags: ForumTag[]; theirs?: { guidelines?: string; tags?: string; }; readOnly?: boolean;
    onGuidelines: (guidelines: string) => void; onTags: (tags: ForumTag[]) => void;
}) {
    const edit = (id: string, change: Partial<ForumTag>) => onTags(tags.map(tag => tag.id === id ? { ...tag, ...change } : tag));
    const problem = tagProblem(tags);
    return <>
        <TextField id="ic-channel-guidelines" label="Post guidelines" value={guidelines} max={MAX_GUIDELINES} readOnly={readOnly}
            problem={problemText(guidelines, MAX_GUIDELINES, true)?.replace("Enter a name.", "A forum needs guidelines.")}
            theirs={theirs?.guidelines} onChange={onGuidelines} />
        <fieldset className="ic-settings-field ic-channel-tags" disabled={readOnly}>
            <legend>Tags</legend>
            {tags.map((tag, index) => <div key={tag.id}>
                <TextInput aria-label={`Name of tag ${index + 1}`} value={tag.name} maxLength={null} onChange={name => edit(tag.id, { name })} />
                {/* A tag that everyone must use cannot be for moderators only. */}
                <label><input type="checkbox" checked={tag.required}
                    onChange={event => edit(tag.id, { required: event.currentTarget.checked, ...event.currentTarget.checked && { restricted: false } })} />
                    Every post needs it</label>
                <label><input type="checkbox" checked={tag.restricted}
                    onChange={event => edit(tag.id, { restricted: event.currentTarget.checked, ...event.currentTarget.checked && { required: false } })} />
                    Moderators only</label>
                <Button type="button" size="small" variant="secondary" aria-label={`Remove tag ${tag.name.trim() || index + 1}`}
                    onClick={() => onTags(tags.filter(other => other !== tag))}>Remove</Button>
            </div>)}
            <Button type="button" size="small" variant="secondary" disabled={tags.length >= MAX_TAGS} onClick={() => onTags([...tags, newTag()])}>Add tag</Button>
            <div className="ic-settings-help" role="status">
                {problem && <span className="ic-settings-problem">{problem}</span>}
                {theirs?.tags !== undefined && <span>Someone else changed the tags to: <bdi>{theirs.tags}</bdi></span>}
            </div>
        </fieldset>
    </>;
}

function CreateChannel({ session, source, server, guard, onSaved, parent: start, back, permit }: StepProps & {
    parent: string | null; permit: (id: string, said: string) => void;
}) {
    const [type, setType] = useState<ChannelType>("text");
    const [name, setName] = useState("");
    const [parent, setParent] = useState(start);
    const [first] = useState(() => ({ guidelines: "Be kind and stay on topic.", tags: [newTag("General")] }));
    const [guidelines, setGuidelines] = useState(first.guidelines);
    const [tags, setTags] = useState(first.tags);
    const [hidden, setHidden] = useState(false);
    const [saving, setSaving] = useState(false);
    // Whether it was created is not known. The fields stay as they are until it
    // is, because another name would make another channel.
    const [lost, setLost] = useState<NewChannel>();
    const { status, tell } = useSettingsStatus();
    const act = useAction({ session });
    const open = useOpen();
    // Someone else may have deleted the category meanwhile.
    const known = parent === null || server.categories?.some(({ id }) => id === parent);
    const problem = problemText(name, MAX_CHANNEL_NAME, true);
    const forum = type === "forum" ? { guidelines: guidelines.trim(), tags: tags.map(tag => ({ ...tag, name: tag.name.trim() })) } : undefined;
    const wanted: NewChannel = { name: name.trim(), type, parent: type === "category" ? null : parent, ...forum && { forum }, ...hidden && { private: true } };
    // What is in the fields now. The answer must not throw away what was typed
    // while it was on its way.
    const current = useRef(wanted);
    current.current = wanted;
    const touched = !!name.trim() || guidelines !== first.guidelines || tags !== first.tags || hidden;
    const readOnly = guard.ended || guard.revoked || !!lost;

    async function save() {
        const channel = lost ?? wanted;
        setSaving(true);
        const result = await act({ action: "create", channel });
        if (!open.current) return;
        setSaving(false);
        setLost(result.state === "indeterminate" ? channel : undefined);
        if (result.state === "saved") {
            source.created(result.channel);
            onSaved();
            if (JSON.stringify(current.current) === JSON.stringify(channel)) {
                // The next step for a private one is to let somebody in.
                return channel.private ? permit(result.channel, `Created ${channel.name}. Choose who else can see it.`) : back(`Created ${channel.name}.`);
            }
            return tell(`Created ${channel.name}. What you typed since is still here, for another one.`);
        }
        if (result.state === "conflict") {
            onSaved();
            return tell("Someone else deleted this category first. Choose another one.", true);
        }
        tell(result.state === "limited" ? limited(result.seconds) : failures[result.state] ?? unknown, true);
    }

    function reset() {
        if (lost) {
            onSaved();
            return back(`${lost.name} may have been created. This is what the community has now.`);
        }
        setName("");
        setGuidelines(first.guidelines);
        setTags(first.tags);
        setHidden(false);
    }

    return <SettingsForm guard={guard} status={status} dirty={touched || !!lost} saving={saving} saveLabel={"Create " + what(type)}
        blocked={!lost && (!!problem || !known || !!forum && (!!problemText(guidelines, MAX_GUIDELINES, true) || !!tagProblem(tags)))}
        onSave={() => void save()} onReset={reset}>
        <Button type="button" id="ic-channel-back" size="small" variant="secondary" onClick={() => guard.leave(() => back())}>Back to all channels</Button>
        <h2>Create a channel or category</h2>
        <label className="ic-settings-field">Type
            <select value={type} disabled={readOnly} onChange={event => setType(event.currentTarget.value as ChannelType)}>
                {(Object.keys(typeNames) as ChannelType[]).filter(key => key !== "stage" || server.stageChannels).map(key => <option key={key} value={key}>{typeNames[key]}</option>)}
            </select>
        </label>
        <TextField id="ic-channel-name" label="Name" value={name} max={MAX_CHANNEL_NAME} problem={name || touched ? problem : undefined}
            readOnly={readOnly} onChange={setName} />
        {type !== "category" && <div className="ic-settings-field">
            <span>Category</span>
            <CategorySelect server={server} value={known ? parent : null} label="Category" disabled={readOnly} onChange={setParent} />
            {!known && <span className="ic-settings-problem" role="alert">This category is gone. Choose another one.</span>}
            {known && parent !== null && !hidden && <Paragraph>The channel gets the permissions of its category.</Paragraph>}
        </div>}
        {server.can?.managePermissions && <FormSwitch title={"Private " + what(type)} value={hidden} disabled={readOnly} hideBorder
            description="Only you, the owner and administrators can see it, until you let in others under Permissions." onChange={setHidden} />}
        {forum && <ForumFields guidelines={guidelines} tags={tags} readOnly={readOnly} onGuidelines={setGuidelines} onTags={setTags} />}
    </SettingsForm>;
}

const opening = "You can’t change who can post here. A channel for announcements can only be opened to everyone by who may manage messages in it. Nothing was saved.";

function EditChannel({ session, server, guard, onSaved, id, back, go }: StepProps & { id: string; go: (page: "delete" | "permissions") => void; }) {
    const [base, setBase] = useState<StoredChannel>();
    const [draft, setDraft] = useState<ChannelDraft>();
    const [conflict, setConflict] = useState<{ before: StoredChannel; after: StoredChannel; }>();
    const [busy, setBusy] = useState<"loading" | "saving" | undefined>("loading");
    const [refused, setRefused] = useState(false);
    const { status, tell, note } = useSettingsStatus();
    const act = useAction({ session });
    const open = useOpen();
    // The changes whose answer was lost, if any.
    const lost = useRef<ChannelChanges>(undefined);
    const current = useRef(draft);
    current.current = draft;

    const changes = base && draft ? channelChanges(base, draft) : {};
    // While a lost answer is open, the host may have other values than the fields,
    // even if the old ones are back in them.
    const dirty = !refused && (!!Object.keys(changes).length || lost.current !== undefined);
    const read = () => session.readChannel(id).catch(() => null);

    function refuse(text: string) {
        setRefused(true);
        tell(text, true);
    }

    async function load() {
        setBusy("loading");
        note("Loading the channel…");
        const channel = await read();
        if (!open.current) return;
        setBusy(undefined);
        if (channel === null) return tell("Couldn’t load the channel.", true);
        if (!channel) return refuse("This is gone, or you can no longer change it.");
        setBase(channel);
        setDraft(draftOf(channel));
        note();
    }
    useEffect(() => { void load(); }, [id]);

    // What the community has now. Undefined after it has said why there is none.
    async function again() {
        const latest = await read();
        if (!open.current) return undefined;
        if (latest === null) tell("Couldn’t reach the community. Your changes are still here.", true);
        else if (!latest) refuse("This is gone, or you can no longer change it.");
        else return latest;
        return undefined;
    }

    async function send(before: StoredChannel, now: ChannelDraft) {
        // What the changes start from, and what the community had last.
        let from = before, latest = before;
        if (lost.current && JSON.stringify(lost.current) !== JSON.stringify(channelChanges(from, now))) {
            const found = await again();
            if (!found) return;
            from = startAfter(before, lost.current, latest = found);
            setBase(latest);
            setDraft(mine => mergeChannel(mine ?? now, from, latest));
            lost.current = undefined;
            if (!Object.keys(channelChanges(from, now)).length) return tell("This is what the community has now.");
        }
        const wanted = channelChanges(from, now);
        const result = await act({ action: "update", id, changes: wanted });
        if (!open.current) return;
        lost.current = result.state === "indeterminate" ? wanted : undefined;
        if (result.state === "indeterminate") {
            return tell("Couldn’t confirm whether your changes were saved. Save again to check. Nothing is saved twice.", true);
        }
        if (result.state === "saved") {
            const after = applyChanges(latest, wanted);
            setBase(after);
            setDraft(mine => afterSave(mine ?? now, now, after));
            setConflict(undefined);
            tell("Saved.");
            return onSaved();
        }
        if (result.state === "conflict") {
            const newest = await again();
            if (!newest) return;
            const left = channelChanges(newest, mergeChannel(current.current ?? now, from, newest));
            setDraft(mine => mergeChannel(mine ?? now, latest, newest));
            setBase(newest);
            setConflict({ before: from, after: newest });
            tell(Object.keys(left).length
                ? "Someone else changed the same setting first. Your changes were not saved and are still here. Check them and save again."
                : "Someone else made the same change first. Nothing of yours is left to save.", true);
            return onSaved();
        }
        if (result.state === "limited") return tell(limited(result.seconds), true);
        if (result.state === "denied" && wanted.type) return tell(opening, true);
        if (result.state === "invalid") return tell("The community refused these values. Change them and try again.", true);
        refuse(failures[result.state]!);
    }

    async function save() {
        if (!base || !draft) return;
        setBusy("saving");
        await send(base, draft);
        if (open.current) setBusy(undefined);
    }

    async function reset() {
        let latest = base;
        if (lost.current !== undefined) {
            setBusy("loading");
            latest = await again();
            if (!open.current) return;
            setBusy(undefined);
            if (!latest) return;
            lost.current = undefined;
        }
        if (!latest) return;
        const saved = !!base && !!Object.keys(channelChanges(base, draftOf(latest))).length;
        setBase(latest);
        setDraft(draftOf(latest));
        setConflict(undefined);
        tell(saved ? "This is what the community has now." : "Your changes were undone.");
    }

    // The other person's value, where both changed the same one.
    const theirs = conflict && draft && channelChanges(conflict.before, draftOf(conflict.after));
    const other = <K extends "name" | "topic" | "guidelines">(key: K) => theirs?.[key] && changes[key] ? theirs[key].to ?? "" : undefined;
    const readOnly = refused || guard.ended || guard.revoked;
    const edit = (change: Partial<ChannelDraft>) => setDraft(before => before && { ...before, ...change });
    const problems = base && draft && [
        problemText(draft.name, MAX_CHANNEL_NAME, true), problemText(draft.topic, MAX_TOPIC, false),
        base.forum && problemText(draft.guidelines, MAX_GUIDELINES, true), base.forum && tagProblem(draft.tags)
    ];
    const listed = server.channels.find(channel => channel.id === id);
    const parent = listed?.categoryId && server.categories?.find(category => category.id === listed.categoryId)?.name;
    const gone = !!base && !refused && !listed && !server.categories?.some(category => category.id === id);
    // Only who can post in an announcement channel can open it to everyone.
    const closed = base?.type === "announcement" && listed?.canSend === false;
    return <SettingsForm guard={guard} status={status} dirty={dirty} saving={busy === "saving"} stay={refused && !!base}
        blocked={busy !== undefined || !!problems?.some(Boolean)} onSave={() => void save()} onReset={() => void reset()}>
        <Button type="button" id="ic-channel-back" size="small" variant="secondary" onClick={() => guard.leave(() => back())}>Back to all channels</Button>
        {gone && <Paragraph role="alert" className="ic-settings-problem">This was deleted, or you can no longer see it. Copy what you want to keep.</Paragraph>}
        {!base && !busy && !readOnly && <Button type="button" variant="secondary" onClick={() => void load()}>Try again</Button>}
        {base && draft && <>
            <h2>{typeNames[base.type]} {base.type === "category" ? "" : "channel "}<bdi>{base.name}</bdi></h2>
            {parent && <Paragraph>In the category <bdi>{parent}</bdi>.</Paragraph>}
            <TextField id="ic-channel-name" label="Name" value={draft.name} max={MAX_CHANNEL_NAME} readOnly={readOnly}
                problem={problems?.[0] ?? undefined} theirs={other("name")} onChange={name => edit({ name })} />
            {base.type !== "category" && <TextField id="ic-channel-topic" label="Topic" value={draft.topic} max={MAX_TOPIC} readOnly={readOnly}
                problem={problems?.[1] ?? undefined} theirs={other("topic")} onChange={topic => edit({ topic })} />}
            {(base.type === "text" || base.type === "announcement") && id !== "general" && <FormSwitch title="Announcement channel" hideBorder
                description={"Only people who may manage messages can post in it. Everyone who sees it can read." + (closed ? " You are not one of them, so you can’t change this." : "")}
                disabled={readOnly || closed}
                value={draft.announcement} onChange={announcement => edit({ announcement })} />}
            {base.type !== "category" && !hasCalls(base.type) && <label className="ic-settings-field">Slowmode
                <select value={draft.slowmode} disabled={readOnly} onChange={event => edit({ slowmode: Number(event.currentTarget.value) })}>
                    {!slowmodes.some(([seconds]) => seconds === draft.slowmode) && <option value={draft.slowmode}>{draft.slowmode} seconds</option>}
                    {slowmodes.map(([seconds, label]) => <option key={seconds} value={seconds}>{label}</option>)}
                </select>
                {theirs?.slowmode && changes.slowmode && <span className="ic-settings-help">Someone else changed this to {theirs.slowmode.to} seconds.</span>}
            </label>}
            {base.forum && <ForumFields guidelines={draft.guidelines} tags={draft.tags} readOnly={readOnly}
                theirs={{ guidelines: other("guidelines"), tags: theirs?.tags && changes.tags ? theirs.tags.to.map(tag => tag.name).join(", ") : undefined }}
                onGuidelines={guidelines => edit({ guidelines })} onTags={tags => edit({ tags })} />}
            {server.can?.managePermissions && !readOnly && <Button type="button" variant="secondary"
                onClick={() => guard.leave(() => go("permissions"))}>Permissions</Button>}
            {id === "general" ? <Paragraph>This channel cannot be deleted, because every community needs it.</Paragraph>
                : !readOnly && <Button type="button" variant="dangerSecondary" onClick={() => guard.leave(() => go("delete"))}>Delete {what(base.type)}</Button>}
        </>}
    </SettingsForm>;
}

export function lossText(channel: StoredChannel, server: Directory) {
    const inside = siblings(server.channels, channel.id).length;
    switch (channel.type) {
        case "category":
            // It may also hold channels that this member does not see.
            return inside
                ? `The ${inside === 1 ? "channel" : `${inside} channels`} in it will stay, without a category, and with the same permissions. So will any that you can’t see.`
                : "You see no channel in it. If there are any, they stay, without a category, and with the same permissions.";
        case "voice":
        case "stage": return "Everyone in it is disconnected.";
        case "forum": return "Nobody will be able to read its posts and replies again.";
        default: return "Nobody will be able to read its messages and files again.";
    }
}

function DeleteChannel({ session, server, guard, onSaved, id, back }: StepProps & { id: string; }) {
    const [channel, setChannel] = useState<StoredChannel>();
    const [busy, setBusy] = useState(true);
    const { status, tell, note } = useSettingsStatus();
    const act = useAction({ session });
    const open = useOpen();
    useReport(guard, false, busy && !!channel);

    async function load(said?: string) {
        setBusy(true);
        const found = await session.readChannel(id).catch(() => null);
        if (!open.current) return;
        setBusy(false);
        setChannel(found ?? undefined);
        if (found && said) tell(said, true);
        else if (found) note();
        else tell(found === null ? "Couldn’t load the channel." : "This is gone already, or you can no longer change it.", true);
    }
    useEffect(() => {
        note("Loading the channel…");
        void load();
    }, [id]);

    async function remove(target: StoredChannel) {
        setBusy(true);
        const result = await act({ action: "delete", id, name: target.name });
        if (!open.current) return;
        setBusy(false);
        if (result.state === "saved" || result.state === "missing") {
            onSaved();
            return back(result.state === "saved" ? `Deleted ${target.name}.` : `${target.name} was already gone.`);
        }
        if (result.state === "conflict") return void load("Someone else renamed this first, so nothing was deleted. Check that it is still the one you mean.");
        tell(result.state === "limited" ? limited(result.seconds) : failures[result.state] ?? unknown, true);
    }

    return <section className="ic-settings">
        <StatusBox {...status} />
        <div className="ic-settings-scroll">
            {channel ? <>
                <h2>Delete {what(channel.type)} <bdi>{channel.name}</bdi>?</h2>
                <Paragraph>{lossText(channel, server)}</Paragraph>
                <Paragraph weight="medium">This cannot be undone.</Paragraph>
            </> : !busy && !guard.ended && <Button variant="secondary" onClick={() => void load()}>Try again</Button>}
            <div className="ic-channel-buttons">
                <Button id="ic-channel-back" variant="secondary" onClick={() => guard.leave(() => back())}>{channel ? "Cancel" : "Back to all channels"}</Button>
                {channel && <Button variant="dangerPrimary" disabled={busy || guard.ended} onClick={() => void remove(channel)}>
                    {busy ? "Deleting…" : "Delete " + what(channel.type)}
                </Button>}
            </div>
        </div>
    </section>;
}

export function ChannelsPage({ target, ...props }: SettingsPageProps) {
    const [view, setView] = useState<View>(() => target?.action === "create" ? { page: "create", parent: target.id ?? null }
        : target?.id ? { page: target.action as "edit" | "delete", id: target.id } : { page: "list" });
    const [said, say] = useState<string>();
    // What the permissions page says when it opens after a private channel was made.
    const [first, setFirst] = useState<string>();
    // The channel that was opened last, to continue there in a long list.
    const last = useRef<string>(undefined);
    useEffect(() => {
        const place = view.page !== "list" ? "ic-channel-back" : last.current && "ic-channel-edit-" + last.current;
        if (place) document.getElementById(place)?.focus();
    }, [view]);
    function show(next: View) {
        if ("id" in next) last.current = next.id;
        props.guard.release();
        setView(next);
    }
    function back(text?: string) {
        say(text);
        show({ page: "list" });
    }
    switch (view.page) {
        case "create": return <CreateChannel {...props} parent={view.parent} back={back} permit={(id, text) => {
            setFirst(text);
            show({ page: "permissions", id });
        }} />;
        case "edit": return <EditChannel key={view.id} {...props} id={view.id} back={back} go={page => show({ page, id: view.id })} />;
        case "delete": return <DeleteChannel key={view.id} {...props} id={view.id} back={back} />;
        case "permissions": return <ChannelPermissionsPage key={view.id} {...props} id={view.id} said={first} back={() => {
            setFirst(undefined);
            show({ page: "edit", id: view.id });
        }} />;
        default: return <ChannelList {...props} said={said} show={next => {
            say(undefined);
            show(next);
        }} />;
    }
}
