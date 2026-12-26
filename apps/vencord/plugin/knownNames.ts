import type { Member } from "./chat";
import { validMember } from "./membershipFeature";

type User = { username?: string; globalName?: string | null; } | undefined;

function plain(value: unknown) {
    if (typeof value !== "string" || /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value)) return undefined;
    const name = value.trim();
    return name && Array.from(name).length <= 100 ? name : undefined;
}

// The Discord account that a community claims for a member, with the name that
// this person's own Discord app already has in memory for it. Nobody has checked
// the claim: a community could give any member the ID of a friend. So show it
// only in the member's details and next to that warning, never in place of the
// member's own label. `find` must never ask Discord: the community chooses the
// IDs, so a lookup would let it make this app request any account. The guest
// lab invents its IDs, so its members have no account.
export function claimedAccount({ id, discordId }: Member, find: (id: string) => User) {
    if (!discordId || !validMember(id)) return undefined;
    const user = find(discordId);
    return { id: discordId, name: plain(user?.globalName) ?? plain(user?.username) };
}
