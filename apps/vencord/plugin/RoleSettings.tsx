import { Button } from "@components/Button";
import { FormSwitch } from "@components/FormSwitch";
import { Paragraph } from "@components/Paragraph";
import { TextInput, useEffect, useRef, useState } from "@webpack/common";

import type { Member } from "./chat";
import { problemText } from "./CommunityOverview";
import { type EditableRole, hasPermission, MAX_ASSIGNMENTS, MAX_ROLES, mergeRoles, type RoleEdits, rolePermissions, type RoleSnapshot, sameRoles, sentAssignments, withPermission } from "./roleCatalog";
import { SettingsForm, type SettingsPageProps, useSettingsStatus } from "./SettingsParts";

const DEFAULT_COLOR = "#99aab5";
// Discord's value for "no color".
const BLACK = "#000000";
const MAX_NAME = 100;
const empty: RoleEdits = { roles: [], assignments: [] };

const lostRight = "You can no longer manage roles.";
const unreachable = "Couldn’t reach the community. Your changes are still here.";
const failures = {
    invalid: "The community refused these roles. A member with a changed role may have left. Check the changes and try again.",
    unavailable: "The community didn’t take the change now. Nothing was saved. Try again.",
    // Safe to repeat: the host refuses a save that is based on older roles.
    indeterminate: "Couldn’t confirm whether your changes were saved. Save again to check. Nothing is saved twice."
};

function newRole(): EditableRole {
    return { id: "role-" + crypto.randomUUID(), name: "new role", color: null, hoist: false, permissions: "0" };
}

const nameOf = (role: EditableRole) => role.name.trim() || "Unnamed role";
const listed = (names: string[]) => new Intl.ListFormat("en").format(names);

// This member's roles in these edits. A member who left and joined again has a
// higher generation, and none of the roles from before.
function entryOf(edits: RoleEdits, member: Member) {
    const held = edits.assignments.find(item => item.member === member.id);
    const generation = Math.max(member.generation ?? 0, held?.generation ?? 0);
    if (!generation) return undefined;
    return { member: member.id, generation, roleIds: held?.generation === generation ? held.roleIds : [] };
}

export function RoleSettings({ session, server, guard, onSaved }: SettingsPageProps) {
    const [base, setBase] = useState<RoleSnapshot>();
    const [draft, setDraft] = useState<RoleEdits>(empty);
    const [selected, setSelected] = useState("everyone");
    const [busy, setBusy] = useState<"loading" | "saving" | undefined>("loading");
    const [refused, setRefused] = useState(false);
    const { status, tell, note } = useSettingsStatus();
    // For screen readers: what the list itself shows to everyone else.
    const [said, say] = useState("");
    const list = useRef<HTMLDivElement>(null);
    // Members leave while this page is open. Their names are still needed.
    const names = useRef(new Map<string, string>());
    for (const member of server.members) names.current.set(member.id, member.name);
    const closed = useRef(false);
    // Edits go on while a save runs, so a save must not use the old ones.
    const current = useRef(draft);
    current.current = draft;
    const selection = useRef(selected);
    selection.current = selected;
    // Saves whose answer was lost. One of them may have reached the host.
    const lost = useRef<RoleEdits[]>([]);

    // After a lost answer the host may have other roles than this page shows.
    const dirty = !!base && !refused && (!sameRoles(base, draft) || lost.current.length > 0);
    // The host may hold a name that would be refused here. That one can stay.
    const problemOf = (role: EditableRole) => base?.roles.find(item => item.id === role.id)?.name.trim() === role.name.trim()
        ? undefined : problemText(role.name, MAX_NAME, true);
    const named = draft.roles.find(problemOf);
    const excess = base ? sentAssignments(base, draft, session.memberId).length - MAX_ASSIGNMENTS : 0;

    // Undefined if this member may not, null if the host did not answer.
    const read = () => session.ownerRoles().catch(() => null);

    function refuse(text: string) {
        setRefused(true);
        tell(text, true);
    }

    async function open() {
        setBusy("loading");
        note("Loading the roles…");
        const roles = await read();
        if (closed.current) return;
        setBusy(undefined);
        if (roles === null) return tell("Couldn’t load the roles.", true);
        if (!roles) return refuse(lostRight);
        setBase(roles);
        setDraft(roles);
        setSelected(roles.roles[0].id);
        note();
    }

    useEffect(() => {
        closed.current = false;
        void open();
        return () => { closed.current = true; };
    }, [session]);

    // The host refuses a role for someone who left, and nobody can untick them.
    useEffect(() => {
        if (!base || busy || refused || guard.ended) return;
        const left = draft.assignments.filter(({ member, generation }) =>
            // The host drops these itself, and then the roles have a new revision.
            !base.assignments.some(item => item.member === member && item.generation === generation) &&
            !server.members.some(item => item.id === member && (item.generation ?? 0) <= generation));
        if (!left.length) return;
        setDraft(current => ({ ...current, assignments: current.assignments.filter(item => !left.includes(item)) }));
        const lost = left.filter(item => item.roleIds.length).map(item => names.current.get(item.member) ?? "a member");
        if (lost.length) note((status.urgent && status.text ? status.text + " " : "") +
            "No longer in the member list, so the roles that you chose for them were taken out of your changes: " + listed(lost) + ".");
    }, [server, base, draft, busy]);

    function choose(id: string) {
        setSelected(id);
        // The editor of another role starts at the top.
        list.current?.closest(".ic-settings-scroll")?.scrollTo(0, 0);
    }

    const editRole = (id: string, change: Partial<EditableRole>) => setDraft(current => ({
        ...current, roles: current.roles.map(role => role.id === id ? { ...role, ...change } : role)
    }));

    function create() {
        const role = newRole();
        // Just above @everyone, so it outranks nobody until someone moves it.
        setDraft(current => ({ ...current, roles: current.roles.toSpliced(-1, 0, role) }));
        choose(role.id);
        say("Role created. It is the lowest one, above @everyone.");
    }

    function move(index: number, by: 1 | -1) {
        const place = index + by;
        if (place < 0 || place > draft.roles.length - 2) return;
        say(`${nameOf(draft.roles[index])} is now number ${place + 1} of ${draft.roles.length - 1}.`);
        setDraft(current => {
            const roles = [...current.roles];
            [roles[index], roles[place]] = [roles[place], roles[index]];
            return { ...current, roles };
        });
    }

    function remove(role: EditableRole) {
        setDraft(current => ({
            roles: current.roles.filter(item => item.id !== role.id),
            assignments: current.assignments.map(item => ({ ...item, roleIds: item.roleIds.filter(id => id !== role.id) }))
        }));
        // The button that has the focus goes away now, so take the focus to the
        // role that moves up.
        const next = draft.roles[draft.roles.indexOf(role) + 1].id;
        choose(next);
        list.current?.querySelector<HTMLElement>(`[data-role="${next}"]`)?.focus();
        note(`${nameOf(role)} is deleted when you save.`);
    }

    function assign(member: Member, role: string, on: boolean) {
        setDraft(current => {
            const entry = entryOf(current, member);
            if (!entry) return current;
            const rest = entry.roleIds.filter(id => id !== role);
            const next = { ...entry, roleIds: on ? [...rest, role] : rest };
            return { ...current, assignments: [...current.assignments.filter(item => item.member !== member.id), next] };
        });
    }

    function takeOver(before: RoleEdits, latest: RoleSnapshot, open: string) {
        const mine = current.current;
        const { edits, dropped } = mergeRoles([before, ...lost.current], mine, latest);
        const text = [lost.current.length
            ? "Someone else changed roles or channels too. Your last save may have arrived before that."
            : "Someone else changed roles or channels first. Nothing of yours was saved."];
        lost.current = [];
        const place = mine.roles.findIndex(role => role.id === open);
        const next = mine.roles.slice(place).find(role => edits.roles.some(item => item.id === role.id));
        if (place >= 0 && next && next.id !== open) {
            choose(next.id);
            const name = mine.roles[place].name.trim();
            if (!dropped.roles.includes(name)) text.push(`They deleted the role that you had open: ${name}.`);
        }
        if (dropped.roles.length) text.push(`They deleted these roles, so your changes to them are gone: ${listed(dropped.roles)}.`);
        if (dropped.members.length) {
            const left = dropped.members.map(id => names.current.get(id) ?? "a member");
            text.push(`They left and joined again, so the roles that you chose for them are gone: ${listed(left)}.`);
        }
        if (dropped.order) text.push("They changed the order of the roles too. Theirs is shown, and yours is gone.");
        text.push(sameRoles(latest, edits) ? "None of your changes is left to save." : "Check your remaining changes and save again.");
        setBase(latest);
        setDraft(edits);
        tell(text.join(" "), true);
        onSaved();
    }

    // What the host has now, if the outcome of the last save is unknown.
    async function settle(before: RoleSnapshot) {
        const latest = lost.current.length ? await read() : before;
        if (closed.current) return undefined;
        if (latest) return latest;
        if (latest === null) tell(unreachable, true);
        else refuse(lostRight);
        return undefined;
    }

    async function reset(before: RoleSnapshot) {
        setBusy("loading");
        const latest = await settle(before);
        if (closed.current) return;
        setBusy(undefined);
        if (!latest) return;
        lost.current = [];
        setBase(latest);
        setDraft(latest);
        tell(latest.revision === before.revision ? "Your changes were undone." : "These are the roles that the community has now.");
    }

    async function save(before: RoleSnapshot) {
        setBusy("saving");
        await send(before);
        if (!closed.current) setBusy(undefined);
    }

    async function send(before: RoleSnapshot) {
        let from = before;
        const sent = current.current;
        const last = lost.current.at(-1);
        if (last && !sameRoles(last, sent)) {
            // If the lost save did arrive, these changes start from it. It is
            // not somebody else's.
            const latest = await settle(before);
            if (!latest) return;
            if (latest.revision !== before.revision) {
                if (!lost.current.some(edits => sameRoles(latest, edits))) return takeOver(before, latest, selection.current);
                from = latest;
                setBase(latest);
            }
            if (sameRoles(latest, sent)) {
                lost.current = [];
                return tell("These are the roles that the community has now.");
            }
            if (from === latest) lost.current = [];
        }
        const result = await session.replaceRoles(from.revision, sent).catch(() => ({ state: "indeterminate" as const }));
        if (closed.current) return;
        if (result.state === "saved") return done({ ...sent, revision: result.revision }, sent);
        if (result.state === "conflict") {
            const latest = await read();
            if (closed.current) return;
            if (latest === undefined) return refuse(lostRight);
            if (!latest) return tell("Someone else changed the roles first, and the new ones couldn’t be loaded. Your changes were not saved and are still here.", true);
            // The save whose answer was lost, sent again.
            if (sameRoles(latest, sent)) return done(latest, sent);
            return takeOver(from, latest, selection.current);
        }
        if (result.state === "denied") return refuse(lostRight + " This was not saved.");
        if (result.state === "unauthorized") return refuse("Your session has ended, so this was not saved.");
        if (result.state === "indeterminate") lost.current.push(sent);
        tell(failures[result.state], true);
        // Find out who left.
        if (result.state === "invalid") onSaved();
    }

    function done(saved: RoleSnapshot, sent: RoleEdits) {
        lost.current = [];
        setBase(saved);
        setDraft(mergeRoles([sent], current.current, saved).edits);
        tell("Saved.");
        onSaved();
    }

    const readOnly = refused || guard.ended || busy === "loading";
    const index = draft.roles.findIndex(role => role.id === selected);
    const role = draft.roles[index] ?? draft.roles.at(-1);
    const everyone = role?.id === "everyone";
    const problem = role && problemOf(role);
    // A created, moved or newly chosen role can be outside the visible part of the list.
    useEffect(() => { list.current?.querySelector("[aria-current=true]")?.scrollIntoView({ block: "nearest" }); }, [role?.id, index]);
    return <SettingsForm guard={guard} status={status} dirty={dirty} saving={busy === "saving"} stay={refused && !!base}
        blocked={busy !== undefined || !!named || excess > 0} onSave={() => base && void save(base)} onReset={() => base && void reset(base)}>
        {!base && !busy && !refused && !guard.ended && <Button type="button" variant="secondary" onClick={() => void open()}>Try again</Button>}
        {base && role && <>
            <div className="ic-roles">
                <div className="ic-role-list" ref={list}>
                    <h2>Roles</h2>
                    <Button type="button" size="small" variant="secondary" disabled={readOnly || draft.roles.length >= MAX_ROLES} onClick={create}>Create role</Button>
                    <ul aria-label="Roles, highest first">
                        {draft.roles.map(item => <li key={item.id}>
                            <button type="button" data-role={item.id} aria-current={item.id === role.id} onClick={() => choose(item.id)}>
                                <span className="ic-role-dot" style={{ background: item.color ?? DEFAULT_COLOR }} aria-hidden />
                                <bdi className="ic-ellipsis">{nameOf(item)}</bdi>
                            </button>
                        </li>)}
                    </ul>
                    <div className="ic-role-said" role="status">{said}</div>
                </div>
                <section className="ic-role-editor" aria-label={"Edit " + nameOf(role)}>
                    <Paragraph>A role outranks the roles below it. Members get the color of their highest role that has one.</Paragraph>
                    {everyone ? <Paragraph>Every member has this role.</Paragraph> : <>
                        <div className="ic-settings-field">
                            <label htmlFor="ic-role-name">Role name</label>
                            <TextInput id="ic-role-name" aria-label="Role name" value={role.name} maxLength={null} disabled={readOnly}
                                aria-invalid={!!problem} aria-describedby="ic-role-name-help" onChange={name => editRole(role.id, { name })} />
                            <div id="ic-role-name-help" className="ic-settings-help">
                                {problem && <span className="ic-settings-problem">{problem}</span>}
                            </div>
                        </div>
                        <div className="ic-role-row">
                            <label>Color <input type="color" disabled={readOnly} value={role.color ?? DEFAULT_COLOR}
                                onChange={event => editRole(role.id, { color: event.currentTarget.value === BLACK ? null : event.currentTarget.value })} /></label>
                            <Button type="button" size="small" variant="secondary" disabled={readOnly || !role.color}
                                onClick={() => editRole(role.id, { color: null })}>No color</Button>
                            {/* A disabled button would lose the focus at the end of the list. */}
                            <Button type="button" size="small" variant="secondary" disabled={readOnly} aria-disabled={index === 0}
                                onClick={() => move(index, -1)}>Move up</Button>
                            <Button type="button" size="small" variant="secondary" disabled={readOnly} aria-disabled={index >= draft.roles.length - 2}
                                onClick={() => move(index, 1)}>Move down</Button>
                            <Button type="button" size="small" variant="dangerPrimary" disabled={readOnly} onClick={() => remove(role)}>Delete role</Button>
                        </div>
                        <FormSwitch title="Show members separately" description="Group members with this role in the member list."
                            disabled={readOnly} value={role.hoist} onChange={hoist => editRole(role.id, { hoist })} />
                    </>}
                    <h3>Permissions</h3>
                    {rolePermissions.map(({ bit, name, detail, channel }) => {
                        const on = hasPermission(role.permissions, bit);
                        return <div key={name}>
                            <FormSwitch title={name} description={detail} disabled={readOnly} value={on}
                                onChange={on => editRole(role.id, { permissions: withPermission(role.permissions, bit, on) })} />
                            {everyone && !channel && on && <Paragraph role="alert" className="ic-settings-problem">
                                Every member can do this, also everyone who joins later.
                            </Paragraph>}
                        </div>;
                    })}
                    {!everyone && <>
                        <h3>Members</h3>
                        <ul className="ic-role-members">
                            {server.members.map(member => {
                                const entry = entryOf(draft, member);
                                return <li key={member.id}><label>
                                    <input type="checkbox" checked={!!entry?.roleIds.includes(role.id)} disabled={readOnly || !entry}
                                        onChange={event => assign(member, role.id, event.currentTarget.checked)} />
                                    <bdi>{member.name}</bdi>
                                </label></li>;
                            })}
                        </ul>
                    </>}
                </section>
            </div>
            {named && named.id !== role.id && <Paragraph role="alert">The name of another role needs a change before you can save.</Paragraph>}
            {excess > 0 && <Paragraph role="alert">
                At most {MAX_ASSIGNMENTS} members can have roles here. Take all roles from {excess} of them before you save.
            </Paragraph>}
        </>}
    </SettingsForm>;
}
