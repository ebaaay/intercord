import type { Directory } from "./chat";

type User = { username?: string; globalName?: string | null; } | undefined;

function plain(value: unknown) {
    if (typeof value !== "string" || /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value)) return undefined;
    const name = value.trim();
    return name && Array.from(name).length <= 100 ? name : undefined;
}

// A host knows members only by an ID. Show the name that this person's own
// Discord app already has in memory for it. `find` must never ask Discord: the
// host chooses the IDs, so a lookup would let it make this app request any
// account. The name does not say that the host checked it. The host's own label
// stays in `hostName`, and the ID in `account`, for the member's details.
export function withKnownNames<T extends Pick<Directory, "members">>(server: T, find: (id: string) => User): T {
    return {
        ...server, members: server.members.map(member => {
            if (!member.discordId) return member;
            const user = find(member.discordId);
            const name = plain(user?.globalName) ?? plain(user?.username);
            return { ...member, account: member.discordId, ...name && { name, hostName: member.name } };
        })
    };
}
