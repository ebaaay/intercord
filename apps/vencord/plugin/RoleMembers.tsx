import { Button } from "@components/Button";
import { Menu, showToast, useEffect, useRef, useState } from "@webpack/common";

import type { Member } from "./chat";
import { assignment, type Assignment, assignmentsFor, assignmentView, hasRole } from "./roleAssignments";
import type { SettingsSource } from "./SettingsScreen";

function useAssignments(source?: SettingsSource) {
    const changes = source && assignmentsFor(source);
    const [, render] = useState(0);
    useEffect(() => {
        if (!source || !changes) return;
        const update = () => render(value => value + 1);
        const unsubscribe = [source.subscribe(update), changes.subscribe(update)];
        update();
        return () => unsubscribe.forEach(stop => stop());
    }, [source, changes]);
    const pending = changes?.pending()?.action;
    return {
        ...assignmentView(source), pending,
        disabled: !!changes?.current().busy, send: changes?.send
    };
}

export function useRoleItems(source: SettingsSource | undefined, member: string) {
    const { enabled, members, roles, editable, disabled, pending, send } = useAssignments(source);
    const target = members.find(person => person.id === member);
    if (!enabled || !target) return [];
    async function run(change?: Assignment) {
        const message = await send?.(change);
        if (message) showToast({ text: message, variant: message === "Role updated." ? "success" : "critical" });
    }
    return [
        ...pending ? [<Menu.MenuItem key="retry" id="ic-retry-role" label={pending.member === member ? "Retry role change" : "Retry previous role change"}
            disabled={disabled} action={() => void run()} />] : [],
        ...roles.filter(role => role.id !== "everyone").map(role => {
            const held = hasRole(target, role.id);
            const change = assignment(target, role.id, !held);
            return <Menu.MenuCheckboxItem key={role.id} id={"ic-role-" + role.id}
                label={role.name} style={{ color: role.color ?? undefined }} checked={held}
                disabled={disabled || !!pending || !change || !editable.has(role.id)}
                action={() => { if (change) void run(change); }} />;
        })
    ];
}

const memberKey = (member: Member) => JSON.stringify([member.id, member.generation]);

export function RoleMembers({ source, role }: { source: SettingsSource; role: string; }) {
    const { members, editable, disabled, pending, send } = useAssignments(source);
    const [status, setStatus] = useState("");
    const [selected, select] = useState("");
    const title = useRef<HTMLHeadingElement>(null);
    useEffect(() => { title.current?.focus(); }, []);
    const holders = members.filter(member => hasRole(member, role));
    const candidates = members.filter(member => !hasRole(member, role) && member.generation !== undefined);
    const target = candidates.find(member => memberKey(member) === selected);
    const give = target && assignment(target, role, true);
    const writable = editable.has(role);
    const locked = disabled || !!pending;
    const names = new Set<string>();
    const duplicates = new Set<string>();
    for (const { name } of members) {
        if (names.has(name)) duplicates.add(name);
        names.add(name);
    }
    async function apply(change?: Assignment) {
        title.current?.focus();
        const message = await send?.(change);
        if (message) setStatus(message);
    }

    const label = (member: Member) => duplicates.has(member.name) ? `${member.name} (${member.id})` : member.name;

    return <section aria-label="Role members">
        <h3 ref={title} tabIndex={-1}>Members</h3>
        <p role="status" aria-atomic="true">{status}</p>
        {writable && <div className="ic-settings-field">
            <label htmlFor="ic-add-role-member">Add a member</label>
            <select id="ic-add-role-member" disabled={locked} value={target ? selected : ""} onChange={event => select(event.currentTarget.value)}>
                <option value="">Choose a member</option>
                {candidates.map(member => <option key={memberKey(member)} value={memberKey(member)}>{label(member)}</option>)}
            </select>
            <Button type="button" disabled={locked || !give} onClick={() => { if (give) { select(""); void apply(give); } }}>Add member</Button>
        </div>}
        {pending && <Button type="button" disabled={disabled} onClick={() => void apply()}>Retry role change</Button>}
        {holders.length ? <ul aria-label="Assigned members" className="ic-channel-list">
            {holders.map(member => <li key={memberKey(member)} className="ic-channel-row">
                <bdi style={{ color: member.color || undefined }}>{label(member)}</bdi>
                {writable && <Button type="button" variant="secondary" aria-label={`Remove ${label(member)}`}
                    disabled={locked || member.generation === undefined} onClick={() => {
                        const change = assignment(member, role, false);
                        if (change) void apply(change);
                    }}>Remove</Button>}
            </li>)}
        </ul> : <p>No members have this role.</p>}
    </section>;
}
