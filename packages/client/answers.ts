// What a host may answer. Unknown fields are ignored, because newer hosts add
// some. A wrong value in a field that is read makes the whole answer invalid.
import type { DiscoveryV1 } from "@intercord/protocol";

import { InvalidAnswerError } from "./request.ts";

/** History pages have at most this many messages. */
export const PAGE_SIZE = 50;

export interface Author {
    /** The host's own ID of the member. */
    id: string;
    /** Missing if an older host sent a message of somebody it did not list. */
    name?: string;
}

export interface Message {
    /** The host's own ID, also the one that `replyTo` names. */
    id: string;
    /** The decimal ID of the Discord-shaped API, if it was read there. */
    discordId?: string;
    author: Author;
    content: string;
    createdAt: string;
    editedAt?: string;
    replyTo?: string;
    /** Only the Discord-shaped API says that the parent was deleted. */
    replyToDeleted?: true;
}

export interface ChannelInfo {
    id: string;
    /** Present if the host offers the Discord-shaped history of this channel. */
    discordId?: string;
    name: string;
    /** "text", "announcement", or a type that this library may not know. */
    type: string;
    category?: string;
    topic: string;
}

/** A member as the directory lists it, to check and name the authors of messages. */
export interface Member {
    id: string;
    discordId?: string;
    name: string;
}

type Fields = Record<string, unknown>;

function invalid(what: string): never {
    throw new InvalidAnswerError(`The host sent an invalid ${what}`);
}

function fields(value: unknown, what: string): Fields {
    if (value === null || typeof value !== "object" || Array.isArray(value)) invalid(what);
    return value as Fields;
}

function list(value: unknown, max: number, what: string): unknown[] {
    if (!Array.isArray(value) || value.length > max) invalid(what);
    return value;
}

// The gateway's rule for its own IDs, valid_id? in chat_controller.ex.
function identifier(value: unknown) {
    if (typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value)) return value;
    return invalid("ID");
}

// The rule of services/identity/src/nativeHandoff.mjs. A JSON number is refused,
// because it may already have lost its last digits.
function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) < 1n << 64n;
}

function snowflake(value: unknown) {
    return isSnowflake(value) ? value : invalid("Discord ID");
}

// The rule for a community's name in services/identity/src/browserLogin.mjs.
function name(value: unknown, what: string) {
    const text = line(value, 100, what);
    return text === "" ? invalid(what) : text;
}

function line(value: unknown, max: number, what: string) {
    const text = typeof value === "string" ? value.trim() : "";
    if (typeof value !== "string" || Array.from(text).length > max ||
        /[\p{Cc}\p{Bidi_Control}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) invalid(what);
    return text;
}

function timestamp(value: unknown) {
    if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?(Z|[+-]\d\d:\d\d)$/.test(value) ||
        Number.isNaN(Date.parse(value))) invalid("time");
    // JavaScript reads February 30 as March 2.
    const day = value.slice(0, 10);
    if (new Date(day).toISOString().slice(0, 10) !== day) invalid("time");
    return value;
}

// The gateway accepts the same control characters in a message: tab and new lines.
function messageText(value: unknown) {
    if (typeof value !== "string") invalid("message");
    const characters = Array.from(value);
    if (characters.length > 2000 || /\p{Cs}/u.test(value) ||
        characters.some(char => char < " " && !"\t\n\r".includes(char) || char === "\x7f")) invalid("message");
    return value;
}

function unique(ids: (string | undefined)[], what: string) {
    const known = ids.filter(id => id !== undefined);
    if (new Set(known).size !== known.length) invalid(what + " with a repeated ID");
}

// A DNS name on port 443. IP addresses end in a number or a bracket.
function isPublic({ protocol, port, hostname }: URL) {
    const labels = hostname.split(".");
    return protocol === "https:" && port === "" && hostname.length <= 253 && labels.length > 1 &&
        labels.every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)) && /^[a-z]/.test(labels.at(-1)!);
}

/** The origin that a caller names. Plain HTTP is only for a host on the same machine. */
export function parseOrigin(address: string) {
    const url = new URL(address);
    const loopback = url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash || !loopback && !isPublic(url)) {
        throw new TypeError("Expected an HTTPS origin with a domain name, such as https://games.example");
    }
    return { origin: url.origin, loopback };
}

export function parseDiscovery(doc: unknown): DiscoveryV1 {
    const { version, origin, default: selected, communities } = fields(doc, "discovery document");
    if (version !== 1) invalid("discovery document or one of an unsupported version");
    if (typeof origin !== "string" || !URL.canParse(origin) || new URL(origin).origin !== origin || !isPublic(new URL(origin))) {
        invalid("operator origin");
    }
    const entries = Object.entries(fields(communities, "community list")).map(([slug, id]) => {
        if (!/^[a-z0-9-]{1,64}$/.test(slug)) invalid("community name");
        return [slug, identifier(id)] as const;
    });
    if (typeof selected !== "string" || !entries.some(([slug]) => slug === selected)) invalid("default community");
    return { version, origin, default: selected, communities: Object.fromEntries(entries) };
}

/** Returns the name. */
export function parseCommunity(doc: unknown, id: string) {
    const community = fields(doc, "community");
    if (community.id !== id) invalid("community, not the one asked for");
    return name(community.name, "community name");
}

export function parseDirectory(doc: unknown) {
    const directory = fields(doc, "channel directory");
    const members = list(directory.members, 1000, "member list").map((item): Member => {
        const member = fields(item, "member");
        return {
            id: identifier(member.id), name: name(member.name, "member name"),
            ...member.discordId !== undefined && { discordId: snowflake(member.discordId) }
        };
    });
    const channels = list(directory.channels, 200, "channel list").map((item): ChannelInfo => {
        const channel = fields(item, "channel");
        return {
            id: identifier(channel.id), name: name(channel.name, "channel name"), type: identifier(channel.type),
            topic: line(channel.topic ?? "", 1024, "topic"),
            ...channel.discordId !== undefined && { discordId: snowflake(channel.discordId) },
            ...channel.category != null && { category: name(channel.category, "category") }
        };
    });
    unique(members.map(member => member.id), "member list");
    unique(channels.map(channel => channel.id), "channel list");
    unique([...members, ...channels].map(item => item.discordId), "directory");
    return { members, channels };
}

/** The newest messages of the v1 route, which sends them oldest first. Returns them newest first. */
export function parseHistory(doc: unknown, members: Member[]) {
    const messages = list(doc, PAGE_SIZE, "history").map((item): Message => {
        const row = fields(item, "message");
        const id = identifier(row.authorId);
        const known = members.find(member => member.id === id);
        return {
            id: identifier(row.id), author: { id, ...known && { name: known.name } },
            content: messageText(row.content), createdAt: timestamp(row.createdAt),
            ...row.editedAt != null && { editedAt: timestamp(row.editedAt) },
            ...row.replyTo != null && { replyTo: identifier(row.replyTo) }
        };
    });
    unique(messages.map(message => message.id), "history");
    return messages.reverse();
}

/** A page of the Discord-shaped route: newest first, and all of it older than `before`. */
export function parseDiscordHistory(doc: unknown, channelId: string, members: Member[], before?: string) {
    let previous = before;
    // Each message, and each parent of a reply, must be older than the one before it.
    const older = (value: unknown, than: string | undefined) => {
        const id = snowflake(value);
        if (than !== undefined && BigInt(id) >= BigInt(than)) invalid("message order");
        return id;
    };
    const parents: { id: string; discordId: string; }[] = [];
    const messages = list(doc, PAGE_SIZE, "history").map((item): Message => {
        const row = fields(item, "message");
        // Other types may follow. Only a reply has a field of its own here.
        if (!Number.isInteger(row.type)) invalid("message type");
        if (row.channel_id !== channelId) invalid("message of another channel");
        const discordId = older(row.id, previous);
        previous = discordId;
        return {
            id: identifier(row.intercord_id), discordId, author: parseAuthor(row.author, members),
            content: messageText(row.content), createdAt: timestamp(row.timestamp),
            ...row.edited_timestamp != null && { editedAt: timestamp(row.edited_timestamp) },
            ...row.type === 19 && parseReply(row)
        };
        function parseReply({ message_reference, referenced_message }: Fields) {
            const parent = fields(message_reference, "reply");
            if (parent.channel_id !== channelId) invalid("reply to another channel");
            if (referenced_message != null) fields(referenced_message, "reply");
            const id = identifier(parent.intercord_id);
            parents.push({ id, discordId: older(parent.message_id, discordId) });
            return {
                replyTo: id,
                ...referenced_message === null && { replyToDeleted: true as const }
            };
        }
    });
    unique(messages.map(message => message.id), "history");
    // Both IDs of a parent on this page must name the same message.
    if (parents.some(parent => messages.some(message => (message.id === parent.id) !== (message.discordId === parent.discordId)))) {
        invalid("reply");
    }
    return messages;
}

// Somebody may have joined since the directory was read, and a listed member may have
// no Discord-shaped ID there. The IDs that are in both places must not contradict.
function parseAuthor(doc: unknown, members: Member[]): Author {
    const author = fields(doc, "author");
    const id = identifier(author.username);
    const discordId = snowflake(author.id);
    if (members.some(member => member.id === id
        ? member.discordId !== undefined && member.discordId !== discordId
        : member.discordId === discordId)) invalid("author");
    return { id, name: name(author.global_name, "author name") };
}
