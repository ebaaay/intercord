import { resolveCommunity } from "./discover";
import { parseAddress } from "./protocol";

export interface Channel {
    id: string;
    name: string;
    category: string;
    topic: string;
    type: "text" | "announcement";
    latestMessageId?: string;
}

export interface Member {
    id: string;
    name: string;
    role: string;
    color: string;
}

export interface Message {
    id: string;
    authorId: string;
    content: string;
    createdAt: string;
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

function list<T extends { id: string; }>(doc: unknown, max: number, parse: (item: unknown) => T) {
    if (!Array.isArray(doc) || doc.length > max) throw new Error("Invalid community list");
    const items = doc.map(parse);
    if (new Set(items.map(item => item.id)).size !== items.length) throw new Error("Duplicate identifier");
    return items;
}

function parseChannel(doc: unknown): Channel {
    if (!record(doc) || (doc.type !== "text" && doc.type !== "announcement")) throw new Error("Invalid channel");
    return {
        id: identifier(doc.id), name: label(doc.name), category: label(doc.category),
        topic: label(doc.topic, 1024, true), type: doc.type,
        ...doc.latestMessageId !== undefined && { latestMessageId: identifier(doc.latestMessageId) }
    };
}

function parseMember(doc: unknown): Member {
    if (!record(doc) || typeof doc.color !== "string" || !/^#[0-9a-f]{6}$/i.test(doc.color)) {
        throw new Error("Invalid member");
    }
    return { id: identifier(doc.id), name: label(doc.name), role: label(doc.role), color: doc.color };
}

export function parseChannels(doc: unknown) {
    if (!record(doc)) throw new Error("Invalid channel directory");
    return { channels: list(doc.channels, 200, parseChannel), members: list(doc.members, 1000, parseMember) };
}

function messageContent(value: unknown) {
    if (typeof value !== "string" || value.length > 4000 || !value.trim() || Array.from(value).length > 2000 ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cs}]/u.test(value)) throw new Error("Invalid message content");
    return value;
}

export function parseSend(content: unknown, nonce: unknown) {
    return { content: messageContent(content), nonce: identifier(nonce) };
}

export function parseMessage(doc: unknown, members: Member[]): Message {
    if (!record(doc)) throw new Error("Invalid message");
    const authorId = identifier(doc.authorId);
    if (!members.some(member => member.id === authorId)) throw new Error("Unknown message author");
    const { createdAt } = doc;
    if (typeof createdAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(createdAt) ||
        !Number.isFinite(Date.parse(createdAt)) || new Date(createdAt).toISOString() !== createdAt.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z")) {
        throw new Error("Invalid message timestamp");
    }
    return { id: identifier(doc.id), authorId, content: messageContent(doc.content), createdAt };
}

export function parseHistory(doc: unknown, members: Member[]) {
    return list(doc, 50, item => parseMessage(item, members));
}

export interface Connection {
    request(hostname: string, path: string, maxBytes: number, post?: ReturnType<typeof parseSend>): Promise<unknown>;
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

    async function messages(address: string, origin: string, id: string, channelId: string, post?: ReturnType<typeof parseSend>) {
        const session = open(address);
        const { connection } = session;
        const saved = cache.get(session.key);
        if (!saved || saved.data.origin !== origin || saved.data.id !== id) throw new Error("Unverified community");
        const data = Date.now() < saved.expires ? saved.data : await load(session, saved.data);
        const channel = data.channels.find(entry => entry.id === channelId);
        if (!channel) throw new Error("Unknown channel");
        if (post && (!connection.canSend || channel.type !== "text")) throw new Error("Read-only channel");
        const host = new URL(data.origin).hostname;
        const path = `/v1/channels/${channel.id}/messages`;
        const doc = await connection.request(host, path, post ? 16 * 1024 : 1024 * 1024, post);
        return { doc, members: data.members };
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
            const { doc, members } = await messages(address, origin, id, channelId);
            return parseHistory(doc, members);
        },
        async send(address: string, origin: string, id: string, channelId: string, content: string, nonce: string) {
            const { doc, members } = await messages(address, origin, id, channelId, parseSend(content, nonce));
            const message = parseMessage(doc, members);
            if (message.content !== content) throw new Error("Unexpected message acknowledgement");
            return message;
        }
    };
}
