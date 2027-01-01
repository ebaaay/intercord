import type { ForumThread } from "./forum";
import type { ThreadMembers } from "./membershipThreads";
import type { Directory } from "./room";

// Hosts do not say who may manage the threads of a channel. The owner and
// administrators may, and so does whoever may remove others from a thread that is
// not theirs, or from a locked one. The host decides in any case.
export function mayManageThread(server: Directory, self: string | undefined, thread: ForumThread, list?: Pick<ThreadMembers, "canRemove">) {
    if (!self || server.timedOutUntil !== undefined) return false;
    return server.ownerId === self || !!server.members.find(({ id }) => id === self)?.roles?.some(role => role.administrator) ||
        !!list?.canRemove && (thread.authorId !== self || thread.locked);
}

// As in Discord, whoever started a thread closes and reopens it, unless it is locked.
export function mayCloseThread(server: Directory, self: string | undefined, thread: ForumThread, manage: boolean) {
    return manage || !!self && server.timedOutUntil === undefined && thread.authorId === self && !thread.locked;
}
