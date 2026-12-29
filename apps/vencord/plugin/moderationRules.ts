// Who can be acted on, as the host decides it (decide_member_action in
// services/storage/src/roles.rs). This only keeps the menus from offering what
// would be refused. The host checks every request, whatever is shown here.
import type { Directory, Member } from "./chat";

export type ModerationKind = "timeout" | "endTimeout" | "kick" | "ban";
export const moderationKinds: ModerationKind[] = ["timeout", "endTimeout", "kick", "ban"];

// Why the host would refuse, or undefined if it accepts.
export type Refusal = "ended" | "right" | "self" | "owner" | "rank" | "administrator" | "gone";

const MAX_REASON = 512;
const breaksText = /[\p{Cc}\p{Cs}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u;
const shows = /[^\p{White_Space}\p{Default_Ignorable_Code_Point}\u2800]/u;

// The rule that the worker and the gateway share, tested with the same cases:
// services/storage/fixtures/moderation-reasons.json.
export function reasonProblem(reason: string): "empty" | "long" | "characters" | undefined {
    if (Array.from(reason).length > MAX_REASON) return "long";
    if (breaksText.test(reason)) return "characters";
    return shows.test(reason) ? undefined : "empty";
}

function rank(member: Member | undefined) {
    return Math.max(0, ...member?.roles?.map(role => role.position) ?? []);
}

export function moderationRefusal(server: Directory, me: string, target: string, kind: ModerationKind): Refusal | undefined {
    const { can, ownerId, members, roles } = server;
    const right = kind === "kick" ? can?.kick : kind === "ban" ? can?.ban : can?.moderate;
    if (!right) return "right";
    if (target === me) return "self";
    if (target === ownerId) return "owner";
    const person = members.find(member => member.id === target);
    // Someone who has left has no rank, and can only be banned.
    if (!person && kind !== "ban") return "gone";
    if (me !== ownerId && rank(members.find(member => member.id === me)) <= rank(person)) return "rank";
    if (kind !== "timeout") return undefined;
    // Older hosts do not say which roles these are. They answer for themselves.
    const administrator = person?.roles?.some(role => role.administrator) || roles?.some(role => role.id === "everyone" && role.administrator);
    return administrator ? "administrator" : undefined;
}
