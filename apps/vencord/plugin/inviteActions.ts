import type { InviteCreated, InviteList, InviteRevoked } from "./membershipInvites";

export interface InviteActions {
    memberId: string;
    list: () => Promise<InviteList>;
    create: (maxAge: number, maxUses: number, requestId: string) => Promise<InviteCreated>;
    revoke: (id: string, requestId: string) => Promise<InviteRevoked>;
}

interface Bridge {
    invites: (visit: string) => Promise<InviteList>;
    createInvite: (visit: string, maxAge: number, maxUses: number, requestId: string) => Promise<InviteCreated>;
    revokeInvite: (visit: string, id: string, requestId: string) => Promise<InviteRevoked>;
}

// The dialogs can outlive the visit. They must not act or learn anything after it.
export function inviteActions(bridge: Bridge, visit: string, memberId: string, open: () => boolean): InviteActions {
    async function during<T>(ask: () => Promise<T>) {
        if (!open()) throw new Error("No member session");
        const result = await ask();
        if (!open()) throw new Error("No member session");
        return result;
    }
    return {
        memberId,
        list: () => during(() => bridge.invites(visit)),
        create: (maxAge, maxUses, requestId) => during(() => bridge.createInvite(visit, maxAge, maxUses, requestId)),
        revoke: (id, requestId) => during(() => bridge.revokeInvite(visit, id, requestId))
    };
}
