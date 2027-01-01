import type { Channel } from "./chat";
import type { ForumThread } from "./forum";
import type { ThreadMembers } from "./membershipThreads";
import type { Directory } from "./room";

// Hosts from before `threadRights` do not say what a member may do with threads, and
// then only a timeout is known. The host decides in any case.
type Place = Pick<Directory, "timedOutUntil">;
const may = ({ timedOutUntil }: Place, right: boolean | undefined) => timedOutUntil === undefined && right !== false;

export const mayStartPublic = (server: Place, channel: Channel) => may(server, channel.canCreatePublicThreads);
export const mayStartPrivate = (server: Place, channel: Channel) => may(server, channel.canCreatePrivateThreads);
export const mayWriteInThreads = (server: Place, channel: Channel) => may(server, channel.canSendInThreads);

// Without the host's word, the owner and administrators may manage threads, and so may
// whoever may remove others from a thread that is not theirs, or from a locked one.
export function mayManageThread(server: Directory, channel: Channel, self: string | undefined, thread: ForumThread, list?: Pick<ThreadMembers, "canRemove">) {
    if (!self || server.timedOutUntil !== undefined) return false;
    return channel.canManageThreads ?? (server.ownerId === self || !!server.members.find(({ id }) => id === self)?.roles?.some(role => role.administrator) ||
        !!list?.canRemove && (thread.authorId !== self || thread.locked));
}

// As in Discord, whoever started a thread closes and reopens it, unless it is locked.
export function mayCloseThread(server: Directory, self: string | undefined, thread: ForumThread, manage: boolean) {
    return manage || !!self && server.timedOutUntil === undefined && thread.authorId === self && !thread.locked;
}
