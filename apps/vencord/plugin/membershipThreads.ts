// Who is in a private thread of a text channel. The host decides who may see and
// change that. For everybody else such a thread answers like one that does not exist.
import { validThreadId } from "./forum";
import { type MemberRequest, validMember, validRequestId } from "./membershipFeature";
import { timestamp } from "./chat";
import { record } from "./validation";

export const MAX_THREAD_MEMBERS = 100;

export interface ThreadMembers {
    members: { id: string; addedAt: string; }[];
    canAdd: boolean;
    canRemove: boolean;
}

// `membership` is the person's present membership of the community, sealed by the
// host for this thread. With the same request ID, a repeated change counts once.
export interface ThreadMemberChange { membership: string; requestId: string; }
export type ThreadChange = "changed" | "unchanged" | "conflict" | "full" | "refused" | "missing";

const exact = (value: unknown, ...names: string[]): value is Record<string, unknown> =>
    record(value) && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const validMembership = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{48}$/.test(value);

export function parseThreadMembers(doc: unknown): ThreadMembers {
    if (!exact(doc, "members", "canAdd", "canRemove") || !Array.isArray(doc.members) || doc.members.length > MAX_THREAD_MEMBERS ||
        typeof doc.canAdd !== "boolean" || typeof doc.canRemove !== "boolean") throw new Error("Invalid thread members");
    const members = doc.members.map((item: unknown) => {
        if (!exact(item, "id", "addedAt") || !validMember(item.id)) throw new Error("Invalid thread member");
        return { id: item.id, addedAt: timestamp(item.addedAt) };
    });
    if (new Set(members.map(({ id }) => id)).size !== members.length) throw new Error("Duplicate thread member");
    return { members, canAdd: doc.canAdd, canRemove: doc.canRemove };
}

export function parseThreadMembership(doc: unknown, member: string) {
    if (!exact(doc, "id", "membership") || doc.id !== member || !validMembership(doc.membership)) throw new Error("Invalid thread membership");
    return doc.membership;
}

export function parseThreadChanged(doc: unknown): ThreadChange {
    if (!exact(doc, "changed") || typeof doc.changed !== "boolean") throw new Error("Invalid thread change");
    return doc.changed ? "changed" : "unchanged";
}

export function parseMemberChange(value: unknown): ThreadMemberChange {
    if (!exact(value, "membership", "requestId") || !validMembership(value.membership) || !validRequestId(value.requestId)) {
        throw new Error("Invalid thread member change");
    }
    return { membership: value.membership, requestId: value.requestId };
}

export function allowedThreadRequest(id: string, method: MemberRequest["method"], path: string, body: unknown) {
    const prefix = "/v1/communities/" + id + "/threads/";
    const [thread, members, member, ...more] = path.startsWith(prefix) ? path.slice(prefix.length).split("/") : [];
    if (!validThreadId(thread) || members !== "members" || more.length) return false;
    if (method === "GET") return body === undefined && (member === undefined || validMember(member));
    if (method === "DELETE" && member === "@me") return exact(body, "requestId") && validRequestId(body.requestId);
    if (method !== "PUT" && method !== "DELETE" || !validMember(member)) return false;
    try {
        parseMemberChange(body);
        return true;
    } catch {
        return false;
    }
}
