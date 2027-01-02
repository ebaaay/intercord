// The directory of a signed-in member. The host splits it into 66 sections:
// the head (owner, roles, channels), the newest message IDs and 64 groups of
// members, keyed by the first character of the member ID. Each has a digest.
// A request names the digests held here and the answer has only what differs,
// so one kind of request covers "nothing changed", a delta and more pages.
// See docs/member-directory.md. The guest lab uses parseChannels in chat.ts.
import type { Channel, Directory, Member, Role, ThreadRights } from "./chat";
import { parseForumConfig } from "./forum";
import { memberLabels, type Profile, profileOf } from "./memberProfile";
import { validEmoji } from "./membershipReactions";
import { iconHash } from "./protocol";
import { color, identifier, nameColor, record, snowflake } from "./validation";

const SECTIONS = 66;
const DIGEST = 16;
const NOTHING = "A".repeat(DIGEST);
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const MAX_MEMBERS = 5000;
// The last time that a Date can show.
const LAST_DATE = 8_640_000_000_000_000;
// 5,000 members fit in a few pages. More rounds mean that the community changes
// faster than it can be read, or that the host never finishes.
const MAX_ROUNDS = 16;
export const DIRECTORY_LIMIT = 5 * 1024 * 1024;

export interface Category {
    id: string;
    name: string;
}

export interface DirectoryRights {
    manageCommunity: boolean;
    manageRoles: boolean;
    editRoles?: boolean;
    manageChannels: boolean;
    managePermissions: boolean;
    moderate: boolean;
    kick: boolean;
    ban: boolean;
    viewAuditLog: boolean;
    // Only from hosts with custom emoji: adding them and changing one's own, and changing all.
    createExpressions?: boolean;
    manageExpressions?: boolean;
}

interface Head {
    ownerId: string;
    can: DirectoryRights;
    catalogRevision?: number;
    timedOutUntil?: number;
    banner?: string | null;
    roles: Role[];
    categories: Category[];
    channels: Channel[];
}

interface Row {
    id: string;
    discordId?: string;
    generation?: number;
    roleIds: string[];
    // What the community says their sign-in told it.
    profile?: Profile;
}

// Never changed in place. A failed or overtaken read leaves the last one usable.
export interface DirectoryState {
    digests: string[];
    head?: Head;
    latest: Map<string, string>;
    members: Map<number, Row[]>;
}

const empty: DirectoryState = { digests: Array<string>(SECTIONS).fill(NOTHING), latest: new Map(), members: new Map() };

function invalid(what: string): never {
    throw new Error("Invalid member directory: " + what);
}

// Hosts and clients update at different times, so a host may add fields. They are
// ignored: only the fields named in this file are ever read. A field that a
// client must understand needs a new version of the directory.
function object(value: unknown, ...required: string[]) {
    return record(value) && required.every(key => Object.hasOwn(value, key)) ? value : invalid("fields");
}

function rows(value: unknown, max: number) {
    if (!Array.isArray(value) || value.length > max) return invalid("list");
    return value as unknown[];
}

function unique<T>(items: T[], key: (item: T) => unknown) {
    if (new Set(items.map(key)).size !== items.length) invalid("duplicate");
    return items;
}

function flag(value: unknown) {
    return typeof value === "boolean" ? value : invalid("flag");
}

function whole(value: unknown, min: number, max: number) {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : invalid("number");
}

function text(value: unknown, limit: number) {
    if (typeof value !== "string" || /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value)) return invalid("text");
    const trimmed = value.trim();
    return Array.from(trimmed).length <= limit ? trimmed : invalid("text");
}

// The host may accept a name that looks empty here. Show its ID instead of
// losing the whole directory for everyone.
function named(value: unknown, id: string) {
    return text(value, 100) || id;
}

function memberId(value: unknown) {
    return typeof value === "string" && /^m_[A-Za-z0-9_-]{43}$/.test(value) ? value : invalid("member");
}

function permissionBits(value: unknown) {
    return typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) < 1n << 64n ? value : invalid("permissions");
}

// Hosts from before the icons of roles do not send them.
function roleIcon({ icon = null, emoji = null }: Record<string, unknown>) {
    if (icon !== null && (!iconHash(icon) || emoji !== null) || emoji !== null && !validEmoji(emoji)) return invalid("role icon");
    return { ...icon !== null && { icon }, ...emoji !== null && { emoji } };
}

function parseRole(value: unknown, managed: boolean): Role {
    const doc = object(value);
    const id = identifier(doc.id);
    const position = whole(doc.position, 0, 249);
    if ((id === "everyone") !== (position === 0)) invalid("role");
    return {
        id, name: named(doc.name, id), position, hoist: flag(doc.hoist), color: doc.color === null ? null : color(doc.color),
        ...doc.discordId !== undefined && { discordId: snowflake(doc.discordId) },
        ...managed && { permissions: permissionBits(doc.permissions) },
        ...doc.administrator !== undefined && { administrator: flag(doc.administrator) }, ...roleIcon(doc)
    };
}

function forumConfig(value: unknown) {
    const { guidelines, tags } = object(value, "guidelines", "tags");
    return parseForumConfig({
        guidelines, tags: rows(tags, 20).map(tag => {
            const { id, name, required, restricted } = object(tag);
            return { id, name, required, restricted };
        })
    });
}

// Kinds that a newer host may add have no view here, so they are left out.
const kinds = new Set<unknown>(["category", "text", "announcement", "forum", "voice", "stage"]);

const threadRights = ["canCreatePublicThreads", "canCreatePrivateThreads", "canSendInThreads", "canManageThreads"] as const;

// All four, or none from a host that does not tell them.
function parseThreadRights(doc: Record<string, unknown>): ThreadRights {
    if (!threadRights.some(name => doc[name] !== undefined)) return {};
    return Object.fromEntries(threadRights.map(name => [name, flag(doc[name])]));
}

function parseChannel(doc: Record<string, unknown>, categories: Map<string, string>): Channel {
    const id = identifier(doc.id);
    const categoryId = doc.categoryId === null ? undefined : identifier(doc.categoryId);
    const category = categoryId === undefined ? "Text channels" : categories.get(categoryId) ?? invalid("category");
    whole(doc.slowmode, 0, 21_600);
    const base = {
        id, name: named(doc.name, id), category, ...categoryId !== undefined && { categoryId },
        topic: doc.topic === null ? "" : text(doc.topic, 1024)
    };
    switch (doc.type) {
        case "text":
        case "announcement":
            // Hosts from before these two permissions do not send them.
            return {
                ...base, type: doc.type, canSend: flag(doc.canSend),
                ...doc.canAttach !== undefined && { canAttach: flag(doc.canAttach) },
                ...doc.canReact !== undefined && { canReact: flag(doc.canReact) },
                ...doc.canMentionAll !== undefined && { canMentionAll: flag(doc.canMentionAll) },
                ...parseThreadRights(doc)
            };
        case "forum":
            return {
                ...base, type: doc.type, canSend: false, canPost: flag(doc.canPost), canModerate: flag(doc.canModerate),
                forum: forumConfig(doc.forum)
            };
        case "voice":
            return {
                ...base, type: doc.type, canSend: false, canConnect: flag(doc.canConnect), canSpeak: flag(doc.canSpeak),
                ...doc.canStream !== undefined && { canStream: flag(doc.canStream) }
            };
        case "stage":
            return {
                ...base, type: doc.type, canSend: false, canConnect: flag(doc.canConnect),
                canRequestToSpeak: flag(doc.canRequestToSpeak), canModerateStage: flag(doc.canModerateStage)
            };
        default:
            return invalid("channel type");
    }
}

function parseHead(value: unknown): Head {
    const doc = object(value);
    const rights = object(doc.can);
    const can = {
        // Older hosts do not send these three. The host's own `manageChannels` is
        // only for clients from before `editChannels`.
        manageCommunity: rights.manageCommunity === undefined ? false : flag(rights.manageCommunity),
        managePermissions: rights.managePermissions === undefined ? false : flag(rights.managePermissions),
        manageChannels: rights.editChannels === undefined ? false : flag(rights.editChannels),
        manageRoles: flag(rights.manageRoles),
        ...rights.editRoles !== undefined && { editRoles: flag(rights.editRoles) },
        moderate: flag(rights.moderate), kick: flag(rights.kick),
        // Missing from a host that is older than bans.
        ban: rights.ban !== undefined && flag(rights.ban),
        viewAuditLog: rights.viewAuditLog !== undefined && flag(rights.viewAuditLog),
        ...rights.createExpressions !== undefined && { createExpressions: flag(rights.createExpressions) },
        ...rights.manageExpressions !== undefined && { manageExpressions: flag(rights.manageExpressions) }
    };
    const roles = rows(doc.roles, 250).map(role => parseRole(role, can.manageRoles)).sort((a, b) => b.position - a.position);
    unique(roles, role => role.id);
    unique(roles, role => role.position);
    unique(roles.filter(role => role.discordId), role => role.discordId);
    if (!roles.some(role => role.id === "everyone")) invalid("roles");
    const listed = unique(rows(doc.channels, 200).map(item => record(item) ? item : invalid("channel")), item => item.id);
    const categories = listed.filter(item => item.type === "category").map(item => {
        const id = identifier(item.id);
        return { id, name: named(item.name, id) };
    });
    const names = new Map(categories.map(({ id, name }) => [id, name]));
    return {
        ownerId: memberId(doc.owner), can, roles, categories,
        // Missing unless this member is timed out, and from older hosts.
        ...doc.timedOutUntil !== undefined && { timedOutUntil: whole(doc.timedOutUntil, 1, LAST_DATE) },
        // Only from hosts with a banner. Null while there is none.
        ...doc.banner !== undefined && { banner: doc.banner === null || iconHash(doc.banner) ? doc.banner : invalid("banner") },
        // Needed to save roles.
        ...can.manageRoles && { catalogRevision: whole(doc.revision, 0, Number.MAX_SAFE_INTEGER) },
        channels: listed.filter(item => item.type !== "category" && kinds.has(item.type)).map(item => parseChannel(item, names))
    };
}

function parseLatest(value: unknown) {
    if (!record(value) || Object.keys(value).length > 200) return invalid("latest messages");
    return new Map(Object.entries(value).map(([channel, message]) => {
        if (typeof message !== "string" || !/^msg-[1-9][0-9]{0,18}$/.test(message)) return invalid("latest message");
        return [identifier(channel), message];
    }));
}

function parseRow(value: unknown, letter: string): Row {
    const doc = object(value);
    const id = memberId(doc.id);
    if (id[2] !== letter) invalid("member group");
    const profile = profileOf(doc);
    return {
        ...Object.keys(profile).length > 0 && { profile },
        id, roleIds: unique(rows(doc.roleIds, 249).map(identifier), role => role),
        ..."discordId" in doc && { discordId: snowflake(doc.discordId) },
        ..."generation" in doc && { generation: whole(doc.generation, 1, Number.MAX_SAFE_INTEGER) }
    };
}

// Add one answer to what is held. Everything in it must have been missing.
export function applyDirectory(state: DirectoryState, value: unknown): { state: DirectoryState; complete: boolean; } {
    if (record(value) && "unchanged" in value) {
        if (value.version !== 1 || value.unchanged !== true || !state.head) invalid("answer");
        return { state, complete: true };
    }
    const doc = object(value);
    if (doc.version !== 1 || typeof doc.digests !== "string" || !/^[A-Za-z0-9_-]{1056}$/.test(doc.digests)) invalid("answer");
    const target = Array.from({ length: SECTIONS }, (_, n) => (doc.digests as string).slice(n * DIGEST, (n + 1) * DIGEST));
    const differs = (section: number) => target[section] !== state.digests[section];
    if ("head" in doc !== differs(0) || "latest" in doc !== differs(1)) invalid("sections");

    const digests = [...state.digests];
    const members = new Map(state.members);
    const head = "head" in doc ? parseHead(doc.head) : state.head;
    const latest = "latest" in doc ? parseLatest(doc.latest) : state.latest;
    digests[0] = target[0];
    digests[1] = target[1];
    let progress = "head" in doc || "latest" in doc;
    for (let index = 0; index < 64; index++) {
        // The digest of an empty group says it all, so no page is sent for it.
        if (target[index + 2] !== NOTHING || !differs(index + 2)) continue;
        members.delete(index);
        digests[index + 2] = NOTHING;
        progress = true;
    }
    for (const page of rows(doc.buckets, 64)) {
        const { index: raw, members: list } = object(page);
        const index = whole(raw, 0, 63);
        if (digests[index + 2] === target[index + 2]) invalid("repeated members");
        const group = unique(rows(list, MAX_MEMBERS).map(row => parseRow(row, ALPHABET[index])), row => row.id);
        if (!group.length) invalid("empty members");
        members.set(index, group);
        digests[index + 2] = target[index + 2];
        progress = true;
    }
    if (!progress) invalid("no progress");
    let count = 0;
    for (const group of members.values()) count += group.length;
    if (count > MAX_MEMBERS) invalid("too many members");
    return { state: { digests, head, latest, members }, complete: digests.every((digest, n) => digest === target[n]) };
}

// The view that the rest of the plugin shares with the guest lab. It exists only
// for a state in which every section belongs to the same answer.
export function projectDirectory({ head, latest, members }: DirectoryState): Directory {
    if (!head) return invalid("missing head");
    const index = new Map(head.roles.map(role => [role.id, role]));
    const rows = Array.from(members.values()).flat();
    const labels = memberLabels(rows, head.roles.map(role => role.name));
    const people = rows.map((row): Member => {
        const roles = row.roleIds.map(id => {
            const role = index.get(id);
            return !role || id === "everyone" ? invalid("role assignment") : role;
        }).sort((a, b) => b.position - a.position);
        const group = roles.find(role => role.hoist);
        return {
            id: row.id, name: labels.get(row.id)!, roles, roleIds: roles.map(role => role.id),
            ...row.discordId && { discordId: row.discordId }, ...row.generation && { generation: row.generation },
            ...row.profile && { profile: row.profile },
            roleId: group?.id ?? "everyone", role: group?.name ?? "Members",
            // Empty means the text color of the theme, which any theme can show.
            color: nameColor(roles) ?? ""
        };
    }).sort((a, b) => a.id < b.id ? -1 : 1);
    unique(people.filter(person => person.discordId), person => person.discordId);
    if (!people.some(person => person.id === head.ownerId)) invalid("owner");
    const { ownerId, can, roles, categories, catalogRevision, timedOutUntil, banner } = head;
    return {
        ownerId, can, roles, categories, members: people, ...catalogRevision !== undefined && { catalogRevision },
        ...timedOutUntil !== undefined && { timedOutUntil }, ...banner !== undefined && { banner },
        channels: head.channels.map(channel => {
            const message = latest.get(channel.id);
            return message ? { ...channel, latestMessageId: message } : channel;
        })
    };
}

// `keep` receives what has arrived so far, and nothing once it is complete.
// `roleIds` asks for what a mention needs and `rights` for what this member may do
// with threads. `stream` asks where they may share a camera or screen. Hosts
// without them refuse it.
export async function readMemberDirectory(held: DirectoryState | undefined, get: (query: string) => Promise<unknown>,
    keep: (state?: DirectoryState) => void = () => {}, roleIds = false, rights = false, stream = false) {
    let state = held ?? empty;
    for (let round = 0; round < MAX_ROUNDS; round++) {
        const query = [state.digests.some(digest => digest !== NOTHING) && "known=" + state.digests.join(""), roleIds && "roleIds=true", rights && "threadRights=true", stream && "streamRights=true"]
            .filter(Boolean).join("&");
        const next = applyDirectory(state, await get(query && "?" + query));
        ({ state } = next);
        keep(next.complete ? undefined : state);
        if (next.complete) return { state, directory: projectDirectory(state) };
    }
    return invalid("it never completes");
}

export function allowedDirectoryPath(communityId: string, path: string) {
    const directory = "/v1/communities/" + communityId + "/directory";
    return path === directory || path.startsWith(directory + "?") &&
        /^(?=.)(?:known=[A-Za-z0-9_-]{1056}(?:&|$))?(?:roleIds=true(?:&|$))?(?:threadRights=true(?:&|$))?(?:streamRights=true)?$(?<!&)/.test(path.slice(directory.length + 1));
}
