import { Button } from "@components/Button";
import { FormSwitch } from "@components/FormSwitch";
import { Paragraph } from "@components/Paragraph";
import { TextInput, useEffect, useRef, useState } from "@webpack/common";

import type { Member } from "./chat";
import { problemText } from "./CommunityOverview";
import { type EditableRole, hasPermission, mergeRoles, type RoleEdits, rolePermissions, type RoleSnapshot, sameRoles, withPermission } from "./roleCatalog";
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

export function RoleSettings({ session, server, guard, onSaved }: SettingsPageProps) {
    const [base, setBase] = useState<RoleSnapshot>();
    const [draft, setDraft] = useState<RoleEdits>(empty);
    const [selected, setSelected] = useState("everyone");
    const [busy, setBusy] = useState<"loading" | "saving" | undefined>("loading");
    const [refused, setRefused] = useState(false);
    const { status, tell, note } = useSettingsStatus();
    const closed = useRef(false);
    // Edits go on while a save runs, so a save must not use the old ones.
    const current = useRef(draft);
    current.current = draft;
    // The save whose answer was lost. It may have reached the host.
    const lost = useRef<RoleSnapshot | undefined>(undefined);

    const dirty = !!base && !refused && !sameRoles(base, draft);
    const named = draft.roles.find(role => problemText(role.name, MAX_NAME, true));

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

    const editRole = (id: string, change: Partial<EditableRole>) => setDraft(current => ({
        ...current, roles: current.roles.map(role => role.id === id ? { ...role, ...change } : role)
    }));

    function create() {
        const role = newRole();
        // Just above @everyone, so it outranks nobody until someone moves it.
        setDraft(current => ({ ...current, roles: current.roles.toSpliced(-1, 0, role) }));
        setSelected(role.id);
    }

    function move(index: number, by: 1 | -1) {
        setDraft(current => {
            const roles = [...current.roles];
            [roles[index], roles[index + by]] = [roles[index + by], roles[index]];
            return { ...current, roles };
        });
    }

    function remove(role: EditableRole) {
        setDraft(current => ({
            roles: current.roles.filter(item => item.id !== role.id),
            assignments: current.assignments.map(item => ({ ...item, roleIds: item.roleIds.filter(id => id !== role.id) }))
        }));
        setSelected("everyone");
        // The button that had the focus is gone now.
        tell(`${role.name.trim() || "The role"} is deleted when you save.`);
    }

    function assign(member: Member, role: string, on: boolean) {
        setDraft(current => {
            const held = current.assignments.find(item => item.member === member.id);
            const generation = member.generation ?? held?.generation;
            if (generation === undefined) return current;
            const rest = held?.roleIds.filter(id => id !== role) ?? [];
            const next = { member: member.id, generation, roleIds: on ? [...rest, role] : rest };
            return { ...current, assignments: [...current.assignments.filter(item => item !== held), next] };
        });
    }

    function takeOver(before: RoleEdits, latest: RoleSnapshot) {
        setBase(latest);
        setDraft(mergeRoles(before, current.current, latest));
        tell("Someone else changed roles or channels first. Nothing of yours was saved. Check your remaining changes and save again.", true);
        onSaved();
    }

    // What the host has now, if the outcome of the last save is unknown.
    async function settle(before: RoleSnapshot) {
        const latest = lost.current ? await read() : before;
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
        lost.current = undefined;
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
        if (lost.current && !sameRoles(lost.current, sent)) {
            // If the lost save did arrive, these changes start from it. It is
            // not somebody else's.
            const latest = await settle(before);
            if (!latest) return;
            const mine = sameRoles(latest, lost.current);
            lost.current = undefined;
            if (latest.revision !== before.revision && !mine) return takeOver(before, latest);
            from = latest;
            setBase(latest);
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
            return takeOver(from, latest);
        }
        if (result.state === "denied") return refuse(lostRight + " This was not saved.");
        if (result.state === "unauthorized") return refuse("Your session has ended, so this was not saved.");
        if (result.state === "indeterminate") lost.current = { ...sent, revision: from.revision };
        tell(failures[result.state], true);
    }

    function done(saved: RoleSnapshot, sent: RoleEdits) {
        lost.current = undefined;
        setBase(saved);
        setDraft(mergeRoles(sent, current.current, saved));
        tell("Saved.");
        onSaved();
    }

    const readOnly = refused || guard.ended || busy === "loading";
    const index = draft.roles.findIndex(role => role.id === selected);
    const role = draft.roles[index] ?? draft.roles.at(-1);
    const everyone = role?.id === "everyone";
    const problem = role && problemText(role.name, MAX_NAME, true);
    return <SettingsForm guard={guard} status={status} dirty={dirty} saving={busy === "saving"} stay={refused && !!base}
        blocked={busy !== undefined || !!named} onSave={() => base && void save(base)} onReset={() => base && void reset(base)}>
        {!base && !busy && !refused && !guard.ended && <Button type="button" variant="secondary" onClick={() => void open()}>Try again</Button>}
        {base && role && <>
            <h2>Roles</h2>
            <Paragraph>A role outranks the roles below it. Members get the color of their highest role that has one.</Paragraph>
            <div className="ic-roles">
                <div className="ic-role-list">
                    <Button type="button" size="small" variant="secondary" disabled={readOnly || draft.roles.length >= 250} onClick={create}>Create role</Button>
                    <ul aria-label="Roles, highest first">
                        {draft.roles.map(item => <li key={item.id}>
                            <button type="button" aria-current={item.id === role.id} onClick={() => setSelected(item.id)}>
                                <span className="ic-role-dot" style={{ background: item.color ?? DEFAULT_COLOR }} aria-hidden />
                                <bdi className="ic-ellipsis">{item.name.trim() || "Unnamed role"}</bdi>
                            </button>
                        </li>)}
                    </ul>
                </div>
                <section className="ic-role-editor" aria-label={"Edit " + (role.name.trim() || "unnamed role")}>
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
                            <Button type="button" size="small" variant="secondary" disabled={readOnly || index === 0}
                                onClick={() => move(index, -1)}>Move up</Button>
                            <Button type="button" size="small" variant="secondary" disabled={readOnly || index >= draft.roles.length - 2}
                                onClick={() => move(index, 1)}>Move down</Button>
                            <Button type="button" size="small" variant="dangerPrimary" disabled={readOnly} onClick={() => remove(role)}>Delete role</Button>
                        </div>
                        <FormSwitch title="Show members separately" description="Group members with this role in the member list."
                            disabled={readOnly} value={role.hoist} onChange={hoist => editRole(role.id, { hoist })} />
                    </>}
                    <h3>Permissions</h3>
                    {rolePermissions.map(({ bit, name, detail }) => <FormSwitch key={name} title={name} description={detail} disabled={readOnly}
                        value={hasPermission(role.permissions, bit)}
                        onChange={on => editRole(role.id, { permissions: withPermission(role.permissions, bit, on) })} />)}
                    {!everyone && <>
                        <h3>Members</h3>
                        <ul className="ic-role-members">
                            {server.members.map(member => {
                                const held = draft.assignments.find(item => item.member === member.id);
                                return <li key={member.id}><label>
                                    <input type="checkbox" checked={!!held?.roleIds.includes(role.id)}
                                        disabled={readOnly || !held && member.generation === undefined}
                                        onChange={event => assign(member, role.id, event.currentTarget.checked)} />
                                    <bdi>{member.name}</bdi>
                                </label></li>;
                            })}
                        </ul>
                    </>}
                </section>
            </div>
            {named && named.id !== role.id && <Paragraph role="alert">The name of another role needs a change before you can save.</Paragraph>}
        </>}
    </SettingsForm>;
}
