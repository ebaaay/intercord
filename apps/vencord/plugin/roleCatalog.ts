import type { ChannelReplacementResult } from "./membershipChannels";
import { validGeneration, validMember, validRevision } from "./membershipFeature";
import { color, identifier, label, record } from "./validation";

export interface EditableRole {
    id: string;
    name: string;
    color: string | null;
    hoist: boolean;
    permissions: string;
}

export interface RoleAssignment {
    member: string;
    generation: number;
    roleIds: string[];
}

// Roles run from the highest to @everyone. Their order is their rank.
export interface RoleEdits {
    roles: EditableRole[];
    assignments: RoleAssignment[];
}

export interface RoleSnapshot extends RoleEdits { revision: number; }

export type RoleReplacementResult = ChannelReplacementResult;

interface ChannelOverwrites {
    id: string;
    overwrites: { type: "role" | "member"; id: string; generation: number | null; allow: string; deny: string; }[];
}

export interface RoleCatalog {
    snapshot: RoleSnapshot;
    channels: ChannelOverwrites[];
}

export const MAX_ROLES = 250;
export const MAX_ASSIGNMENTS = 256;

// Only what the host enforces today. A switch for anything else would promise
// something that does not happen. Other stored bits are kept as they are.
// `channel` marks those that a channel or category can also allow or deny.
export const rolePermissions = [
    { bit: 10n, channel: true, name: "View Channels", detail: "See channels, except private ones." },
    { bit: 11n, channel: true, name: "Send Messages", detail: "Post in text channels, and post and reply in forums." },
    { bit: 16n, channel: true, name: "Read Message History", detail: "Without this, text channels and forums stay closed." },
    { bit: 13n, channel: true, name: "Manage Messages", detail: "Post in announcement channels." },
    { bit: 52n, channel: true, name: "Bypass Slowmode", detail: "Post without waiting for a channel's slowmode." },
    { bit: 20n, channel: true, name: "Connect", detail: "Join voice channels." },
    { bit: 21n, channel: true, name: "Speak", detail: "Talk in voice channels." },
    { bit: 40n, channel: false, name: "Time Out Members", detail: "Time out members with a lower role, and moderate forums." },
    { bit: 1n, channel: false, name: "Kick Members", detail: "Remove members with a lower role. They can join again." },
    { bit: 5n, channel: false, name: "Manage Server", detail: "Change the name and description of the server, and who can join." },
    { bit: 4n, channel: false, name: "Manage Channels", detail: "Create, change, move and delete the channels that they can see." },
    {
        bit: 28n, channel: false, name: "Manage Roles",
        detail: "Together with Manage Channels: change who can use a channel, for the permissions that they have there. Only the owner can manage roles."
    },
    {
        bit: 3n, channel: false, name: "Administrator",
        detail: "All of the above, in every channel, private ones too. Only the owner can manage roles. Give this only to people you trust."
    }
] as const;

export function hasPermission(permissions: string, bit: bigint) {
    return (BigInt(permissions) >> bit & 1n) === 1n;
}

export function withPermission(permissions: string, bit: bigint, on: boolean) {
    const bits = BigInt(permissions);
    return String(on ? bits | 1n << bit : bits & ~(1n << bit));
}

// The same roles and assignments, whatever order the assignments are in. The
// host does not get spaces around a name.
export function sameRoles(a: RoleEdits, b: RoleEdits) {
    const plain = ({ roles, assignments }: RoleEdits) => JSON.stringify([
        roles.map(({ id, name, color, hoist, permissions }) => [id, name.trim(), color, hoist, permissions]),
        assignments.filter(item => item.roleIds.length).map(item => [item.member, item.generation, item.roleIds.toSorted()])
            .sort(([one], [two]) => one < two ? -1 : 1)
    ]);
    return plain(a) === plain(b);
}

// What a merge could not keep of the edits made here.
export interface Dropped {
    order: boolean;
    // The names of deleted roles, and the IDs of members who left.
    roles: string[];
    members: string[];
}

function sameOrder(a: RoleEdits, b: RoleEdits) {
    const shared = (one: RoleEdits, other: RoleEdits) => one.roles.map(role => role.id).filter(id => other.roles.some(role => role.id === id));
    return shared(a, b).join() === shared(b, a).join();
}

// Someone else saved first. Put what was edited here on top of that. If both
// changed one value, the edit here wins. A role that is gone stays gone.
// `earlier` has the roles that were read before the edits, then every save whose
// answer was lost. A value that differs from any of them was edited here.
export function mergeRoles(earlier: RoleEdits[], mine: RoleEdits, after: RoleEdits): { edits: RoleEdits; dropped: Dropped; } {
    const versions = (id: string) => earlier.flatMap(edits => edits.roles.find(role => role.id === id) ?? []);
    const edited = new Map(mine.roles.map(role => [role.id, role]));
    const merged = new Map<string, EditableRole>();
    for (const role of after.roles) {
        const old = versions(role.id), now = edited.get(role.id);
        // Without `now` it is either new, or it was deleted here.
        if (!now && old.length) continue;
        if (!now) {
            merged.set(role.id, role);
            continue;
        }
        const pick = <K extends keyof EditableRole>(key: K) => old.some(was => was[key] !== now[key]) ? now[key] : role[key];
        const flipped = old.reduce((bits, was) => bits | BigInt(was.permissions) ^ BigInt(now.permissions), 0n);
        merged.set(role.id, {
            id: role.id, name: pick("name"), color: pick("color"), hoist: pick("hoist"),
            permissions: String(BigInt(role.permissions) & ~flipped | BigInt(now.permissions) & flipped)
        });
    }
    const gone = mine.roles.filter(role => !merged.has(role.id) && earlier[0].roles.some(item => item.id === role.id));
    for (const role of mine.roles) if (!merged.has(role.id) && !gone.includes(role)) merged.set(role.id, role);

    // Keep the order made here, unless someone else changed the order too. A role
    // that only the other list has goes below the role that it was below there.
    const moved = earlier.some(edits => !sameOrder(edits, mine));
    const theirs = !earlier.some(edits => sameOrder(edits, after));
    const [first, second] = moved && !theirs ? [mine, after] : [after, mine];
    const order = first.roles.map(role => role.id).filter(id => merged.has(id));
    let previous = -1;
    for (const { id } of second.roles) {
        if (!merged.has(id)) continue;
        const index = order.indexOf(id);
        if (index < 0) order.splice(++previous, 0, id);
        else previous = index;
    }

    const held = (edits: RoleEdits, member: string) => edits.assignments.find(item => item.member === member);
    const given = new Set<string>(), left: string[] = [];
    const members = new Set([...after.assignments, ...mine.assignments].map(item => item.member));
    const assignments = Array.from(members).flatMap(member => {
        const now = held(mine, member), current = held(after, member);
        // Only the same membership. Nothing carries over to a later one.
        const old = earlier.map(edits => {
            const was = held(edits, member);
            return was && was.generation === now?.generation ? was.roleIds : [];
        });
        const added = now?.roleIds.filter(id => old.some(ids => !ids.includes(id))) ?? [];
        for (const id of added) given.add(id);
        const start = current?.roleIds.filter(id => merged.has(id)) ?? [];
        if (current && now?.generation !== current.generation) {
            if (added.length) left.push(member);
            return [{ ...current, roleIds: start }];
        }
        const generation = current?.generation ?? now?.generation;
        if (!now || generation === undefined) return [];
        const taken = old.flat().filter(id => !now.roleIds.includes(id));
        const roleIds = Array.from(new Set([...start, ...added])).filter(id => merged.has(id) && !taken.includes(id));
        return roleIds.length || current ? [{ member, generation, roleIds }] : [];
    });

    const touched = (role: EditableRole) => given.has(role.id) || versions(role.id).some(was =>
        was.name !== role.name || was.color !== role.color || was.hoist !== role.hoist || was.permissions !== role.permissions);
    return {
        edits: { roles: order.map(id => merged.get(id)!), assignments },
        dropped: {
            order: moved && !sameOrder(mine, { ...after, roles: order.map(id => merged.get(id)!) }),
            roles: gone.filter(touched).map(role => role.name.trim()), members: left
        }
    };
}

// The entries that a save sends. The host refuses to drop the owner's own
// entry, so that one stays without roles.
export function sentAssignments(saved: RoleEdits, edits: RoleEdits, owner: string) {
    const kept = saved.assignments.find(item => item.member === owner);
    const list = edits.assignments.filter(item => item.roleIds.length);
    return kept && !list.some(item => item.member === owner) ? [...list, { ...kept, roleIds: [] }] : list;
}

function invalid(): never {
    throw new Error("Invalid role catalog");
}

function bits(value: unknown) {
    return typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) < 1n << 64n ? value : invalid();
}

function items(value: unknown, max: number) {
    return Array.isArray(value) && value.length <= max && value.every(record) ? value : invalid();
}

function unique<T>(list: T[], key: (item: T) => unknown) {
    return new Set(list.map(key)).size === list.length ? list : invalid();
}

function roleIds(value: unknown, known: Set<string>) {
    if (!Array.isArray(value)) return invalid();
    return unique(value.map(identifier), id => id).map(id => id !== "everyone" && known.has(id) ? id : invalid());
}

function assignment(value: Record<string, unknown>, known: Set<string>): RoleAssignment {
    const { member, generation } = value;
    if (!validMember(member) || !validGeneration(generation)) return invalid();
    return { member, generation, roleIds: roleIds(value.roleIds, known) };
}

export function parseRoleCatalog(doc: unknown): RoleCatalog {
    if (!record(doc) || !validRevision(doc.revision)) return invalid();
    const ranked = items(doc.roles, MAX_ROLES).map(role => {
        const { position } = role;
        const id = identifier(role.id);
        if (typeof position !== "number" || !Number.isInteger(position) || position < 0 || position >= MAX_ROLES ||
            typeof role.hoist !== "boolean" || typeof role.name !== "string" || (id === "everyone") !== (position === 0)) return invalid();
        return {
            position, role: {
                id, name: role.name, hoist: role.hoist, color: role.color === null ? null : color(role.color),
                permissions: bits(role.permissions)
            }
        };
    }).sort((a, b) => b.position - a.position);
    const roles = unique(unique(ranked, item => item.position).map(item => item.role), role => role.id);
    if (roles.at(-1)?.id !== "everyone") invalid();
    const known = new Set(roles.map(role => role.id));
    const assignments = unique(items(doc.assignments, MAX_ASSIGNMENTS).map(item => assignment(item, known)), item => item.member);
    const channels = unique(items(doc.channels, 200).map(channel => ({
        id: identifier(channel.id),
        overwrites: items(channel.overwrites, 1000).map(({ type, id, generation, allow, deny }) => {
            if (type !== "role" && type !== "member" || (type === "role" ? generation !== null : !validGeneration(generation))) return invalid();
            return { type: type as "role" | "member", id: identifier(id), generation: generation as number | null, allow: bits(allow), deny: bits(deny) };
        })
    })), channel => channel.id);
    if (!channels.length) invalid();
    return { snapshot: { revision: doc.revision, roles, assignments }, channels };
}

// The whole request. The host replaces all roles and assignments, and only the
// overwrites of the channels that are named.
export function serializeRoles({ snapshot, channels }: RoleCatalog, edits: unknown, actor: string) {
    if (!record(edits)) return invalid();
    const list = items(edits.roles, MAX_ROLES).map(role => {
        if (typeof role.hoist !== "boolean" || typeof role.name !== "string") return invalid();
        const id = identifier(role.id), name = role.name.trim();
        // The host may hold a name that would be refused here. Only a new one is judged.
        const stored = snapshot.roles.find(item => item.id === id)?.name;
        return {
            id, name: stored !== undefined && name === stored.trim() ? stored : label(name), hoist: role.hoist,
            color: role.color === null ? null : color(role.color), permissions: bits(role.permissions)
        };
    });
    const roles = unique(list, role => role.id).map((role, index) => ({ ...role, position: list.length - 1 - index }));
    if (roles.at(-1)?.id !== "everyone") invalid();
    const known = new Set(roles.map(role => role.id));
    const wanted = unique(items(edits.assignments, 5000).map(item => assignment(item, known)), item => item.member);
    const assignments = sentAssignments(snapshot, { roles: [], assignments: wanted }, actor);
    if (assignments.length > MAX_ASSIGNMENTS) invalid();

    // An override for a deleted role would make the host refuse the change.
    const orphaned = channels.filter(channel => channel.overwrites.some(item => item.type === "role" && !known.has(item.id)));
    const named = orphaned.length ? orphaned : channels.slice(0, 1);
    return {
        revision: snapshot.revision, roles, assignments,
        channels: named.map(({ id, overwrites }) => ({
            id, overwrites: overwrites.filter(item => item.type !== "role" || known.has(item.id))
        }))
    };
}
