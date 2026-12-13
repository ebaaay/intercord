import { resolveCommunity } from "./discover";
import { parseAddress } from "./protocol";

export interface Role {
    id: string;
    name: string;
    position: number;
    color: string | null;
    hoist: boolean;
    permissions: string;
}

export interface PermissionOverwrite {
    id: string;
    type: "role" | "member";
    allow: string;
    deny: string;
}

export interface Channel {
    id: string;
    discordId?: string;
    name: string;
    category: string;
    topic: string;
    type: "text" | "announcement";
    latestMessageId?: string;
    permissionOverwrites?: PermissionOverwrite[];
    guestPermissions?: string;
    publicPermissions?: string;
}

export interface Member {
    id: string;
    discordId?: string;
    name: string;
    role: string;
    color: string;
    roleIds?: string[];
    roles?: Role[];
    roleId?: string;
}

interface Directory {
    channels: Channel[];
    members: Member[];
    roles?: Role[];
    ownerId?: string;
}

export interface Message {
    id: string;
    discordId?: string;
    authorId: string;
    content: string;
    createdAt: string;
    editedAt?: string;
    replyTo?: string;
}

function record(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function identifier(value: unknown) {
    if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new Error("Invalid identifier");
    return value;
}

function label(value: unknown, limit = 100, allowEmpty = false) {
    if (typeof value !== "string" || (!allowEmpty && !value.trim()) || Array.from(value).length > limit ||
        /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value)) throw new Error("Invalid display text");
    return value.trim();
}

function list<T extends { id: string; }>(doc: unknown, max: number, parse: (item: unknown) => T,
    key: (item: T) => string = item => item.id) {
    if (!Array.isArray(doc) || doc.length > max) throw new Error("Invalid community list");
    const items = doc.map(parse);
    if (new Set(items.map(key)).size !== items.length) throw new Error("Duplicate identifier");
    return items;
}

function snowflake(value: unknown) {
    if (typeof value !== "string" || !/^[1-9][0-9]{0,19}$/.test(value) || BigInt(value) >= 1n << 64n) {
        throw new Error("Invalid Discord ID");
    }
    return value;
}

function permissions(value: unknown) {
    if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value) || BigInt(value) >= 1n << 64n) {
        throw new Error("Invalid permissions");
    }
    return value;
}

function color(value: unknown) {
    if (typeof value !== "string" || !/^#[0-9a-f]{6}$/i.test(value)) throw new Error("Invalid color");
    return value;
}

function parseRole(doc: unknown): Role {
    if (!record(doc) || typeof doc.hoist !== "boolean" || typeof doc.position !== "number" ||
        !Number.isInteger(doc.position) || doc.position < 0 || doc.position >= 250 ||
        (doc.id === "everyone") !== (doc.position === 0)) throw new Error("Invalid role");
    return {
        id: identifier(doc.id), name: label(doc.name), position: doc.position, hoist: doc.hoist,
        color: doc.color === null ? null : color(doc.color), permissions: permissions(doc.permissions)
    };
}

function parseOverwrite(doc: unknown, roles: Map<string, Role>, members: Set<string>): PermissionOverwrite {
    if (!record(doc) || (doc.type !== "role" && doc.type !== "member")) throw new Error("Invalid overwrite");
    const id = identifier(doc.id);
    if (!(doc.type === "role" ? roles : members).has(id)) throw new Error("Unknown overwrite target");
    const allow = permissions(doc.allow);
    const deny = permissions(doc.deny);
    if (BigInt(allow) & (1n << 3n)) throw new Error("Cannot grant administrator in a channel");
    if (BigInt(allow) & BigInt(deny)) throw new Error("Conflicting overwrite");
    return { id, type: doc.type, allow, deny };
}

function parseChannel(doc: unknown, members: Set<string>, roles?: Map<string, Role>): Channel {
    if (!record(doc) || (doc.type !== "text" && doc.type !== "announcement")) throw new Error("Invalid channel");
    if (!roles && ("permissionOverwrites" in doc || "guestPermissions" in doc || "publicPermissions" in doc)) {
        throw new Error("Missing roles");
    }
    return {
        id: identifier(doc.id), name: label(doc.name), category: label(doc.category),
        ..."discordId" in doc && { discordId: snowflake(doc.discordId) },
        topic: label(doc.topic, 1024, true), type: doc.type,
        ...roles && {
            permissionOverwrites: list(doc.permissionOverwrites, 1000, item => parseOverwrite(item, roles, members),
                item => item.type + ":" + item.id),
            publicPermissions: permissions(doc.publicPermissions),
            guestPermissions: permissions(doc.guestPermissions)
        },
        ...doc.latestMessageId !== undefined && { latestMessageId: identifier(doc.latestMessageId) }
    };
}

function parseMember(doc: unknown, index?: Map<string, Role>): Member {
    if (!record(doc)) throw new Error("Invalid member");
    const identity = {
        id: identifier(doc.id), name: label(doc.name),
        ..."discordId" in doc && { discordId: snowflake(doc.discordId) }
    };
    if (!index) {
        if ("roleIds" in doc) throw new Error("Missing roles");
        return { ...identity, role: label(doc.role), color: color(doc.color) };
    }
    const roles = list(doc.roleIds, index.size - 1, value => {
        const role = index.get(identifier(value));
        if (!role || role.id === "everyone") throw new Error("Invalid role assignment");
        return role;
    }).sort((a, b) => b.position - a.position);
    const group = roles.find(role => role.hoist);
    return {
        ...identity, roles, roleIds: roles.map(role => role.id),
        roleId: group?.id ?? "everyone", role: group?.name ?? "Members",
        color: roles.find(role => role.color)?.color ?? "#C0C5CE"
    };
}

export function parseChannels(doc: unknown): Directory {
    if (!record(doc)) throw new Error("Invalid channel directory");
    const roles = "roles" in doc ? list(doc.roles, 250, parseRole).sort((a, b) => b.position - a.position) : undefined;
    const index = roles && new Map(roles.map(role => [role.id, role]));
    if (roles && (!index?.has("everyone") || new Set(roles.map(role => role.position)).size !== roles.length)) {
        throw new Error("Invalid role hierarchy");
    }
    const members = list(doc.members, 1000, item => parseMember(item, index));
    const ids = new Set(members.map(member => member.id));
    const directory = list(doc.channels, 200, item => parseChannel(item, ids, index));
    const discordIds = [...members, ...directory].map(item => item.discordId).filter(Boolean);
    if (new Set(discordIds).size !== discordIds.length) throw new Error("Duplicate Discord ID");
    const channels = directory.filter(canRead);
    if (channels.some(channel => channel.discordId) && members.some(member => !member.discordId)) {
        throw new Error("Missing member Discord ID");
    }
    if (!roles && !("ownerId" in doc)) return { channels, members };
    const ownerId = identifier(doc.ownerId);
    if (!roles || !ids.has(ownerId)) throw new Error("Invalid owner");
    return { channels, members, roles, ownerId };
}

// VIEW_CHANNEL, SEND_MESSAGES and READ_MESSAGE_HISTORY for the lab writer.
// Anonymous reads are authorized separately by the community server.
const READ_PERMISSIONS = (1n << 10n) | (1n << 16n);
const POST_PERMISSIONS = READ_PERMISSIONS | (1n << 11n);

export function canRead(channel: Channel) {
    return channel.publicPermissions === undefined ||
        (BigInt(channel.publicPermissions) & READ_PERMISSIONS) === READ_PERMISSIONS;
}

export function canPost(channel: Channel) {
    return channel.type === "text" && canRead(channel) && (channel.guestPermissions === undefined ||
        (BigInt(channel.guestPermissions) & POST_PERMISSIONS) === POST_PERMISSIONS);
}

function messageContent(value: unknown) {
    if (typeof value !== "string" || value.length > 4000 || !value.trim() || Array.from(value).length > 2000 ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cs}]/u.test(value)) throw new Error("Invalid message content");
    return value;
}

export function parseSend(content: unknown, nonce: unknown, replyTo?: unknown) {
    return {
        content: messageContent(content), nonce: identifier(nonce),
        ...replyTo !== undefined && { replyTo: identifier(replyTo) }
    };
}

function timestamp(value: unknown) {
    if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value) ||
        !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z")) {
        throw new Error("Invalid message timestamp");
    }
    return value;
}

export function parseMessage(doc: unknown, members: Member[]): Message {
    if (!record(doc)) throw new Error("Invalid message");
    const authorId = identifier(doc.authorId);
    if (!members.some(member => member.id === authorId)) throw new Error("Unknown message author");
    return {
        id: identifier(doc.id), authorId, content: messageContent(doc.content), createdAt: timestamp(doc.createdAt),
        ...doc.editedAt !== undefined && { editedAt: timestamp(doc.editedAt) },
        ...doc.replyTo !== undefined && { replyTo: identifier(doc.replyTo) }
    };
}

export function parseHistory(doc: unknown, members: Member[]) {
    return list(doc, 50, item => parseMessage(item, members));
}

function parseDiscordHistory(doc: unknown, channelId: string, members: Member[]) {
    // A reply can target a deleted message or one outside this page. Bind both
    // directions even for those parents so later records cannot remap them.
    const localIds = new Map<string, string>();
    const discordIds = new Map<string, string>();
    function bind(local: unknown, remote: unknown) {
        const id = identifier(local);
        const discordId = snowflake(remote);
        if ((localIds.has(discordId) && localIds.get(discordId) !== id) ||
            (discordIds.has(id) && discordIds.get(id) !== discordId)) throw new Error("Conflicting message IDs");
        localIds.set(discordId, id);
        discordIds.set(id, discordId);
        return { id, discordId };
    }

    let previousId: bigint | undefined;
    return list(doc, 50, item => {
        if (!record(item) || item.channel_id !== channelId || !record(item.author) ||
            item.flags !== 0 || item.mention_everyone !== false ||
            [item.mentions, item.mention_roles, item.attachments, item.embeds].some(value => !Array.isArray(value) || value.length)) {
            throw new Error("Invalid Discord message");
        }
        const { author, message_reference: reference } = item;
        const authorId = snowflake(author.id);
        const member = members.find(entry => entry.discordId === authorId);
        if (!member || author.username !== member.id || author.global_name !== member.name ||
            author.discriminator !== "0" || author.avatar !== null) throw new Error("Invalid Discord author");

        const { id, discordId } = bind(item.intercord_id, item.id);
        const currentId = BigInt(discordId);
        if (previousId !== undefined && currentId >= previousId) throw new Error("Invalid message order");
        previousId = currentId;
        let replyTo: string | undefined;
        if (item.type === 19) {
            if (!record(reference) || reference.channel_id !== channelId) throw new Error("Invalid reply reference");
            const parent = bind(reference.intercord_id, reference.message_id);
            if (BigInt(parent.discordId) >= currentId) throw new Error("Invalid reply target");
            replyTo = parent.id;
        } else if (item.type !== 0 || reference !== undefined) {
            throw new Error("Invalid message type");
        }
        return {
            id, discordId, authorId: member.id, content: messageContent(item.content), createdAt: timestamp(item.timestamp),
            ...item.edited_timestamp !== null && { editedAt: timestamp(item.edited_timestamp) },
            ...replyTo !== undefined && { replyTo }
        };
    }).reverse();
}

type Write =
    | { method: "POST"; body: ReturnType<typeof parseSend>; }
    | { method: "PATCH"; messageId: string; body: { content: string; }; }
    | { method: "DELETE"; messageId: string; body?: never; };

export interface Connection {
    request(hostname: string, path: string, maxBytes: number, write?: Write): Promise<unknown>;
    canSend: boolean;
}

type Community = Awaited<ReturnType<typeof resolveCommunity>> & ReturnType<typeof parseChannels>;

const CACHE_MS = 5 * 60 * 1000;
const MAX_COMMUNITIES = 32;

// Bind channel access to the verified directory, never to URLs supplied by IPC.
// Only the directory is cached. Each operation gets a fresh transport deadline.
export function createChat(connect: (address: string) => Connection) {
    const cache = new Map<string, { data: Community; expires: number; }>();

    function open(address: string) {
        const { domain, slug } = parseAddress(address);
        const key = slug ? `${domain}/${slug}` : domain;
        const connection = connect(key);
        return { key, connection };
    }

    async function lookup({ key, connection }: ReturnType<typeof open>) {
        const data = await resolveCommunity(key, (host, path) => connection.request(host, path, 16 * 1024));
        const previous = cache.get(key)?.data;
        if (previous && (previous.origin !== data.origin || previous.id !== data.id)) cache.delete(key);
        return data;
    }

    async function load(session: ReturnType<typeof open>, previous?: Community) {
        const { key, connection } = session;
        const info = await lookup(session);
        if (previous && (previous.origin !== info.origin || previous.id !== info.id)) {
            throw new Error("Community identity changed");
        }
        const host = new URL(info.origin).hostname;
        const directory = await connection.request(host, `/v1/communities/${info.id}/channels`, 256 * 1024);
        const data = { ...info, ...parseChannels(directory) };
        cache.delete(key);
        if (cache.size >= MAX_COMMUNITIES) cache.delete(cache.keys().next().value!);
        cache.set(key, { data, expires: Date.now() + CACHE_MS });
        return data;
    }

    async function messages(address: string, origin: string, id: string, channelId: string, write?: Write) {
        const session = open(address);
        const { connection } = session;
        const saved = cache.get(session.key);
        if (!saved || saved.data.origin !== origin || saved.data.id !== id) throw new Error("Unverified community");
        const data = Date.now() < saved.expires ? saved.data : await load(session, saved.data);
        const channel = data.channels.find(entry => entry.id === channelId);
        if (!channel) throw new Error("Unknown channel");
        if (write && (!connection.canSend || !canPost(channel))) throw new Error("Read-only channel");
        const host = new URL(data.origin).hostname;
        const suffix = write && write.method !== "POST" ? "/" + write.messageId : "";
        const path = !write && channel.discordId
            ? `/api/v10/channels/${channel.discordId}/messages?limit=50`
            : `/v1/channels/${channel.id}/messages${suffix}`;
        const doc = await connection.request(host, path, write ? 16 * 1024 : 1024 * 1024, write);
        return { doc, members: data.members, channel };
    }

    return {
        async discover(address: string) {
            return lookup(open(address));
        },
        async community(address: string) {
            const session = open(address);
            const data = await load(session);
            return { ...structuredClone(data), canSend: session.connection.canSend };
        },
        async history(address: string, origin: string, id: string, channelId: string) {
            const { doc, members, channel } = await messages(address, origin, id, channelId);
            return channel.discordId ? parseDiscordHistory(doc, channel.discordId, members) : parseHistory(doc, members);
        },
        async send(address: string, origin: string, id: string, channelId: string, content: string, nonce: string, replyTo?: string) {
            const { doc, members } = await messages(address, origin, id, channelId, {
                method: "POST", body: parseSend(content, nonce, replyTo)
            });
            const message = parseMessage(doc, members);
            // Replaying a nonce after an edit returns the current version.
            if (message.replyTo !== replyTo || (!message.editedAt && message.content !== content)) {
                throw new Error("Unexpected message acknowledgement");
            }
            return message;
        },
        async edit(address: string, origin: string, id: string, channelId: string, messageId: string, content: string) {
            const { doc, members } = await messages(address, origin, id, channelId, {
                method: "PATCH", messageId: identifier(messageId), body: { content: messageContent(content) }
            });
            const message = parseMessage(doc, members);
            if (message.id !== messageId || message.content !== content) throw new Error("Unexpected edit acknowledgement");
            return message;
        },
        async remove(address: string, origin: string, id: string, channelId: string, messageId: string) {
            const { doc } = await messages(address, origin, id, channelId, {
                method: "DELETE", messageId: identifier(messageId)
            });
            if (!record(doc) || doc.id !== messageId) throw new Error("Unexpected deletion acknowledgement");
            return { id: messageId };
        }
    };
}
