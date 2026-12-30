import type { Directory, Member } from "./chat";
import { validGeneration } from "./membershipFeature";
import type { RoleAction, RoleResult } from "./membershipRoles";

type Source = {
    current(): Directory & { memberRoles?: { version: 1; }; };
    ended(): boolean;
    refresh(): void;
    session: { memberId: string; roleSettings(action: RoleAction, id: string): Promise<RoleResult>; };
};

export const hasRole = (member: Member, role: string) => role === "everyone" || !!member.roleIds?.includes(role);
export type Assignment = Extract<RoleAction, { action: "member"; }>;

export function assignmentView(source?: Source) {
    const server = source?.current();
    const actor = server?.members.find(member => member.id === source?.session.memberId);
    const enabled = !!server?.memberRoles && !!server.can?.editRoles && !source?.ended();
    const top = actor && actor.id === server?.ownerId ? Infinity : Math.max(0, ...(actor?.roles ?? []).map(role => role.position));
    const roles = server?.roles ?? [];
    const editable = new Set(enabled ? roles.filter(role => role.position > 0 && role.position < top).map(role => role.id) : []);
    return { roles, members: server?.members ?? [], editable, enabled };
}

type Attempt = { action: Assignment; id: string; };
type State = { busy?: boolean; pending?: Attempt; };
const changes = new WeakMap<Source, ReturnType<typeof assignmentChanges>>();

export function assignmentsFor(source: Source) {
    let changesForVisit = changes.get(source);
    if (!changesForVisit) changes.set(source, changesForVisit = assignmentChanges(source));
    return changesForVisit;
}

function assignmentChanges(source: Source) {
    let state: State = {};
    const listeners = new Set<() => void>();
    const publish = (next: State) => {
        state = next;
        listeners.forEach(listener => listener());
    };
    function maySend(action: Assignment, retry: boolean) {
        const { members, editable } = assignmentView(source);
        const target = members.find(member => member.id === action.member);
        return editable.has(action.role) && target && target.generation === action.generation &&
            (retry || hasRole(target, action.role) !== action.give);
    }
    async function send(action?: Assignment) {
        if (state.busy) return;
        const pending = state.pending && maySend(state.pending.action, true) ? state.pending : undefined;
        if (action && (pending || !maySend(action, false))) return;
        const attempt = action ? { action, id: crypto.randomUUID() } : pending;
        if (!attempt) return;
        publish({ busy: true, pending });
        const result = await source.session.roleSettings(attempt.action, attempt.id).catch(() => ({ state: "indeterminate" } as const));
        if (source.ended()) return;
        const outcome = "state" in result ? result.state : "indeterminate";
        if (outcome === "indeterminate" || outcome === "limited") {
            const message = "seconds" in result ? `Try again in ${result.seconds} seconds.` : "Could not confirm the change. Use Retry role change.";
            publish({ pending: outcome === "limited" ? pending : attempt });
            return message;
        }
        source.refresh();
        const message = outcome === "conflict" ? "Membership changed. Review the current members and choose again."
            : outcome === "saved" ? "Role updated." : "The server refused the role change.";
        publish({});
        return message;
    }
    return {
        current: () => state,
        pending: () => state.pending && maySend(state.pending.action, true) ? state.pending : undefined,
        subscribe(listener: () => void) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        send
    };
}

export function assignment(member: Member, role: string, give: boolean): Assignment | undefined {
    if (validGeneration(member.generation)) return { action: "member", member: member.id, generation: member.generation, role, give };
}
