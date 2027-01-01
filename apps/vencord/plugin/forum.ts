import { parseSequenceCursor } from "./sequenceCursor";
import { identifier, record } from "./validation";

export interface ForumTag {
    id: string;
    name: string;
    required: boolean;
    restricted: boolean;
}

export interface ForumConfig {
    guidelines: string;
    tags: ForumTag[];
}

export type ForumVisibility = "public" | "private";

export interface ForumThread {
    id: string;
    channelId: string;
    title: string;
    authorId: string;
    tags: string[];
    starterId: string;
    pinned: boolean;
    locked: boolean;
    archived: boolean;
    visibility: ForumVisibility;
    // Only a private thread of a text channel says whether every member of it may invite.
    invitable?: boolean;
    // The message that a public thread of a text or announcement channel started from,
    // where the host says it.
    sourceId?: string;
    // After so many minutes without activity it closes, on hosts that do that.
    autoArchive?: number;
    createdAt: string;
    activityAt: string;
}

export interface ForumMessage {
    id: string;
    authorId: string;
    content: string;
    createdAt: string;
}

export interface ForumThreadSummary {
    thread: ForumThread;
    starter: ForumMessage;
}

export interface ForumPage {
    threads: ForumThreadSummary[];
    nextCursor: string | null;
}

export interface ForumThreadDetail {
    thread: ForumThread;
    messages: ForumMessage[];
}

// The starter comes with every page. `messages` are replies, oldest first.
export interface ForumThreadPage {
    thread: ForumThread;
    starter: ForumMessage;
    messages: ForumMessage[];
    nextCursor: string | null;
}

export interface ForumListOptions {
    tag?: string;
    sort?: "latest" | "created";
    limit?: number;
    archived?: boolean;
    visibility?: ForumVisibility;
    cursor?: string;
}

export interface ForumPostInput {
    nonce: string;
    title: string;
    tags: string[];
    content: string;
    visibility?: ForumVisibility;
    invitable?: boolean;
    source?: string;
    autoArchive?: number;
}

export interface ForumReplyInput {
    nonce: string;
    content: string;
}

export interface ForumUpdateInput {
    nonce: string;
    pinned?: boolean;
    locked?: boolean;
    archived?: boolean;
    invitable?: boolean;
    autoArchive?: number;
}

const memberIdPattern = /^m_[A-Za-z0-9_-]{43}$/;
const threadIdPattern = /^thread-[1-9][0-9]{0,18}$/;
const messageIdPattern = /^fmsg-[1-9][0-9]{0,18}$/;
const maxSignedI64 = 9223372036854775807n;
const cursorPattern = /^vfc1\.[0-9a-f]+$/;
const maxCursorLength = 1024;
const maxTitleLength = 100;
const maxContentLength = 2000;
const maxGuidelinesLength = 2000;
const maxTagNameLength = 40;
const maxTags = 20;

// As the host does it. JavaScript also trims U+FEFF, so two tags that differ for
// the host would be equal here, and the forum would be refused.
function trimmed(value: string) {
    return value.replace(/^[^\S\uFEFF]+|[^\S\uFEFF]+$/gu, "");
}

function text(value: unknown, max: number) {
    if (typeof value !== "string" || !trimmed(value) || Array.from(trimmed(value)).length > max ||
        /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value)) {
        throw new Error("Invalid forum text");
    }
    return value;
}

export function forumTitle(value: unknown) {
    return text(value, maxTitleLength);
}

function forumContent(value: unknown) {
    if (typeof value !== "string" || value.length > 4000 || !value.trim() ||
        Array.from(value).length > maxContentLength ||
        // eslint-disable-next-line no-control-regex -- Reject control characters except tabs and line breaks.
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cs}]/u.test(value)) {
        throw new Error("Invalid forum content");
    }
    return value;
}

function timestamp(value: unknown) {
    if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value) ||
        !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z")) {
        throw new Error("Invalid forum timestamp");
    }
    return value;
}

function memberId(value: unknown) {
    if (typeof value !== "string" || !memberIdPattern.test(value)) throw new Error("Invalid forum author");
    return value;
}

function boundedId(value: unknown, pattern: RegExp, prefix: "thread-" | "fmsg-") {
    if (typeof value !== "string" || !pattern.test(value) || BigInt(value.slice(prefix.length)) > maxSignedI64) return;
    return value;
}

function threadId(value: unknown) {
    const id = boundedId(value, threadIdPattern, "thread-");
    if (id === undefined) throw new Error("Invalid forum thread");
    return id;
}

function messageId(value: unknown) {
    const id = boundedId(value, messageIdPattern, "fmsg-");
    if (id === undefined) throw new Error("Invalid forum message");
    return id;
}

function forumVisibility(value: unknown): ForumVisibility {
    if (value !== "public" && value !== "private") throw new Error("Invalid forum visibility");
    return value;
}

function idList(value: unknown, max: number) {
    if (!Array.isArray(value) || value.length > max) throw new Error("Invalid forum identifiers");
    const ids = value.map(identifier);
    if (new Set(ids).size !== ids.length) throw new Error("Duplicate forum identifier");
    return ids;
}

function parseTag(doc: unknown): ForumTag {
    if (!record(doc) || Object.keys(doc).length !== 4 || !("id" in doc) || !("name" in doc) ||
        !("required" in doc) || !("restricted" in doc)) throw new Error("Invalid forum tag");
    const id = identifier(doc.id);
    const name = text(doc.name, maxTagNameLength);
    if (typeof doc.required !== "boolean" || typeof doc.restricted !== "boolean" || doc.required && doc.restricted) {
        throw new Error("Invalid forum tag");
    }
    return { id, name, required: doc.required, restricted: doc.restricted };
}

export function parseForumConfig(doc: unknown): ForumConfig {
    if (!record(doc) || Object.keys(doc).length !== 2 || !("guidelines" in doc) || !("tags" in doc)) {
        throw new Error("Invalid forum metadata");
    }
    const guidelines = text(doc.guidelines, maxGuidelinesLength);
    if (!Array.isArray(doc.tags) || doc.tags.length < 1 || doc.tags.length > maxTags) {
        throw new Error("Invalid forum tags");
    }
    const tags = doc.tags.map(parseTag);
    if (new Set(tags.map(tag => tag.id)).size !== tags.length ||
        new Set(tags.map(tag => trimmed(tag.name).toLowerCase())).size !== tags.length) {
        throw new Error("Duplicate forum tag");
    }
    return { guidelines, tags };
}

// Discord's choices for how long a quiet thread stays open.
export const ARCHIVE_MINUTES = [60, 1440, 4320, 10080] as const;

function archiveMinutes(value: unknown) {
    if (!ARCHIVE_MINUTES.some(minutes => minutes === value)) throw new Error("Invalid thread duration");
    return value as number;
}

export function parseForumThread(doc: unknown): ForumThread {
    const invitable = record(doc) && Object.hasOwn(doc, "invitable"), closes = record(doc) && Object.hasOwn(doc, "autoArchive");
    if (!record(doc) || Object.keys(doc).length !== 12 + Number(invitable) + Number(closes) || !("id" in doc) || !("channelId" in doc) ||
        !("title" in doc) || !("authorId" in doc) || !("tags" in doc) || !("starterId" in doc) ||
        !("pinned" in doc) || !("locked" in doc) || !("archived" in doc) || !("visibility" in doc) ||
        !("createdAt" in doc) || !("activityAt" in doc)) throw new Error("Invalid forum thread");
    const thread = {
        id: threadId(doc.id), channelId: identifier(doc.channelId), title: forumTitle(doc.title),
        authorId: memberId(doc.authorId), tags: idList(doc.tags, maxTags), starterId: messageId(doc.starterId),
        pinned: doc.pinned, locked: doc.locked, archived: doc.archived, visibility: forumVisibility(doc.visibility),
        ...invitable && { invitable: doc.invitable },
        ...closes && { autoArchive: archiveMinutes(doc.autoArchive) },
        createdAt: timestamp(doc.createdAt), activityAt: timestamp(doc.activityAt)
    };
    if (typeof thread.pinned !== "boolean" || typeof thread.locked !== "boolean" || typeof thread.archived !== "boolean" ||
        invitable && (typeof doc.invitable !== "boolean" || thread.visibility !== "private") ||
        Date.parse(thread.activityAt) < Date.parse(thread.createdAt)) {
        throw new Error("Invalid forum thread");
    }
    return thread as ForumThread;
}

// A channel message names its host ID, for example msg-7.
export function channelMessageId(value: unknown) {
    const number = typeof value === "string" ? /^msg-([1-9][0-9]{0,18})$/.exec(value)?.[1] : undefined;
    if (number === undefined || BigInt(number) > maxSignedI64) throw new Error("Invalid thread source");
    return value as string;
}

// The thread below a message of the channel. Private ones never start from a message.
export function parseMessageThread(doc: unknown, messageId: string): ForumThread {
    if (!record(doc)) throw new Error("Invalid message thread");
    const { sourceId, ...rest } = doc, thread = parseForumThread(rest);
    if (channelMessageId(sourceId) !== messageId || thread.visibility !== "public" || thread.tags.length || thread.pinned) throw new Error("Invalid message thread");
    return { ...thread, sourceId: messageId };
}

export function parseForumMessage(doc: unknown): ForumMessage {
    if (!record(doc) || Object.keys(doc).length !== 4 || !("id" in doc) || !("authorId" in doc) ||
        !("content" in doc) || !("createdAt" in doc)) throw new Error("Invalid forum message");
    return {
        id: messageId(doc.id), authorId: memberId(doc.authorId), content: forumContent(doc.content),
        createdAt: timestamp(doc.createdAt)
    };
}

export function parseForumList(doc: unknown): ForumPage {
    if (!record(doc) || Object.keys(doc).length !== 2 || !("threads" in doc) || !("nextCursor" in doc)) {
        throw new Error("Invalid forum page");
    }
    if (!Array.isArray(doc.threads) || doc.threads.length > 50) throw new Error("Invalid forum page");
    const threads = doc.threads.map(item => {
        if (!record(item) || Object.keys(item).length !== 2 || !("thread" in item) || !("starter" in item)) {
            throw new Error("Invalid forum page");
        }
        const thread = parseForumThread(item.thread);
        const starter = parseForumMessage(item.starter);
        if (starter.id !== thread.starterId || starter.authorId !== thread.authorId ||
            starter.createdAt !== thread.createdAt) throw new Error("Invalid forum page");
        return { thread, starter };
    });
    if (new Set(threads.map(item => item.thread.id)).size !== threads.length) throw new Error("Duplicate forum thread");
    let nextCursor: string | null;
    if (doc.nextCursor === null) nextCursor = null;
    else {
        if (typeof doc.nextCursor !== "string" || doc.nextCursor.length > maxCursorLength ||
            !cursorPattern.test(doc.nextCursor)) throw new Error("Invalid forum cursor");
        nextCursor = doc.nextCursor;
    }
    return { threads, nextCursor };
}

export function parseForumThreadDetail(doc: unknown): ForumThreadDetail {
    if (!record(doc) || Object.keys(doc).length !== 2 || !("thread" in doc) || !("messages" in doc)) {
        throw new Error("Invalid forum thread page");
    }
    const thread = parseForumThread(doc.thread);
    if (!Array.isArray(doc.messages) || doc.messages.length < 1 || doc.messages.length > 200) {
        throw new Error("Invalid forum thread page");
    }
    const messages = doc.messages.map(parseForumMessage);
    if (messages[0].id !== thread.starterId || messages[0].authorId !== thread.authorId ||
        messages[0].createdAt !== thread.createdAt) {
        throw new Error("Invalid forum thread page");
    }
    let previous = 0n;
    for (const message of messages) {
        const sequence = BigInt(message.id.slice("fmsg-".length));
        if (sequence <= previous) throw new Error("Invalid forum thread page");
        previous = sequence;
    }
    return { thread, messages };
}

export function forumSequence(message: ForumMessage) {
    return BigInt(message.id.slice("fmsg-".length));
}

export function parseForumThreadCursor(value: unknown) {
    return parseSequenceCursor(value, "ftc1", "Invalid forum thread cursor");
}

export function parseForumThreadPage(doc: unknown, before?: bigint): ForumThreadPage {
    if (!record(doc) || Object.keys(doc).length !== 4 || !("thread" in doc) || !("starter" in doc) ||
        !("messages" in doc) || !("nextCursor" in doc) || !Array.isArray(doc.messages) || doc.messages.length > 50) {
        throw new Error("Invalid forum thread page");
    }
    const thread = parseForumThread(doc.thread);
    const starter = parseForumMessage(doc.starter);
    if (starter.id !== thread.starterId || starter.authorId !== thread.authorId || starter.createdAt !== thread.createdAt) {
        throw new Error("Invalid forum thread page");
    }
    const messages = doc.messages.map(parseForumMessage);
    let previous = forumSequence(starter);
    for (const message of messages) {
        const sequence = forumSequence(message);
        if (sequence <= previous || before !== undefined && sequence >= before) throw new Error("Invalid forum thread page");
        previous = sequence;
    }
    if (doc.nextCursor === null) return { thread, starter, messages, nextCursor: null };
    // The next page must continue exactly where this one starts.
    if (messages.length !== 50 || parseForumThreadCursor(doc.nextCursor) !== forumSequence(messages[0])) {
        throw new Error("Invalid forum thread cursor");
    }
    return { thread, starter, messages, nextCursor: doc.nextCursor as string };
}

export function parseForumPostBody(doc: unknown): ForumPostInput {
    if (!record(doc) || !("nonce" in doc) || !("title" in doc) || !("tags" in doc) || !("content" in doc)) {
        throw new Error("Invalid forum post");
    }
    const keys = Object.keys(doc);
    if (keys.length < 4 || keys.length > 8 ||
        keys.some(key => !["nonce", "title", "tags", "content", "visibility", "invitable", "source", "autoArchive"].includes(key))) {
        throw new Error("Invalid forum post");
    }
    const post: ForumPostInput = {
        nonce: identifier(doc.nonce), title: forumTitle(doc.title), tags: idList(doc.tags, maxTags),
        content: forumContent(doc.content)
    };
    if ("visibility" in doc) post.visibility = forumVisibility(doc.visibility);
    if ("invitable" in doc) {
        if (typeof doc.invitable !== "boolean" || post.visibility !== "private") throw new Error("Invalid forum post");
        post.invitable = doc.invitable;
    }
    if ("source" in doc) {
        if (post.visibility === "private") throw new Error("Invalid forum post");
        post.source = channelMessageId(doc.source);
    }
    if ("autoArchive" in doc) post.autoArchive = archiveMinutes(doc.autoArchive);
    return post;
}

export function parseForumReplyBody(doc: unknown): ForumReplyInput {
    if (!record(doc) || Object.keys(doc).length !== 2 || !("nonce" in doc) || !("content" in doc)) {
        throw new Error("Invalid forum reply");
    }
    return { nonce: identifier(doc.nonce), content: forumContent(doc.content) };
}

export function parseForumUpdateBody(doc: unknown): ForumUpdateInput {
    if (!record(doc) || !("nonce" in doc)) throw new Error("Invalid forum update");
    const keys = Object.keys(doc);
    if (keys.length < 2 || keys.length > 6 ||
        keys.some(key => !["nonce", "pinned", "locked", "archived", "invitable", "autoArchive"].includes(key))) {
        throw new Error("Invalid forum update");
    }
    const update: ForumUpdateInput = { nonce: identifier(doc.nonce) };
    for (const key of ["pinned", "locked", "archived", "invitable"] as const) {
        if (!(key in doc)) continue;
        if (typeof doc[key] !== "boolean") throw new Error("Invalid forum update");
        update[key] = doc[key];
    }
    if ("autoArchive" in doc) update.autoArchive = archiveMinutes(doc.autoArchive);
    return update;
}

export function parseForumListOptions(doc: unknown): ForumListOptions {
    if (doc === undefined) return {};
    if (!record(doc)) throw new Error("Invalid forum query");
    const keys = Object.keys(doc);
    if (keys.some(key => !["tag", "sort", "limit", "archived", "visibility", "cursor"].includes(key))) throw new Error("Invalid forum query");
    const options: ForumListOptions = {};
    if ("tag" in doc) options.tag = identifier(doc.tag);
    if ("sort" in doc) {
        if (doc.sort !== "latest" && doc.sort !== "created") throw new Error("Invalid forum sort");
        options.sort = doc.sort;
    }
    if ("limit" in doc) {
        if (typeof doc.limit !== "number" || !Number.isSafeInteger(doc.limit) || doc.limit < 1 || doc.limit > 50) {
            throw new Error("Invalid forum limit");
        }
        options.limit = doc.limit;
    }
    if ("archived" in doc) {
        if (typeof doc.archived !== "boolean") throw new Error("Invalid forum archived filter");
        options.archived = doc.archived;
    }
    if ("visibility" in doc) options.visibility = forumVisibility(doc.visibility);
    if ("cursor" in doc) {
        if (typeof doc.cursor !== "string" || doc.cursor.length > maxCursorLength || !cursorPattern.test(doc.cursor)) {
            throw new Error("Invalid forum cursor");
        }
        options.cursor = doc.cursor;
    }
    return options;
}

export function forumListQuery(options: ForumListOptions) {
    const parts: string[] = [];
    if (options.tag !== undefined) parts.push("tag=" + options.tag);
    if (options.sort !== undefined) parts.push("sort=" + options.sort);
    if (options.limit !== undefined) parts.push("limit=" + options.limit);
    if (options.archived !== undefined) parts.push("archived=" + options.archived);
    if (options.visibility !== undefined) parts.push("visibility=" + options.visibility);
    if (options.cursor !== undefined) parts.push("cursor=" + options.cursor);
    return parts.length ? "?" + parts.join("&") : "";
}

export function parseForumListQuery(query: string | undefined): ForumListOptions {
    if (query === undefined || query === "") return {};
    if (query.includes("#") || query.length > 2048) throw new Error("Invalid forum query");
    const parts = query.split("&");
    if (parts.some(part => !part.includes("="))) throw new Error("Invalid forum query");
    const fields: Record<string, string> = {};
    for (const part of parts) {
        const index = part.indexOf("=");
        const key = decodeURIComponent(part.slice(0, index).replace(/\+/g, " "));
        const value = decodeURIComponent(part.slice(index + 1).replace(/\+/g, " "));
        if (!key || key in fields) throw new Error("Invalid forum query");
        fields[key] = value;
    }
    if (Object.keys(fields).some(key => !["tag", "sort", "limit", "archived", "visibility", "cursor"].includes(key))) {
        throw new Error("Invalid forum query");
    }
    const options: ForumListOptions = {};
    if ("tag" in fields) {
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(fields.tag)) throw new Error("Invalid forum tag");
        options.tag = fields.tag;
    }
    if ("sort" in fields) {
        if (fields.sort !== "latest" && fields.sort !== "created") throw new Error("Invalid forum sort");
        options.sort = fields.sort;
    }
    if ("limit" in fields) {
        if (!/^[1-9][0-9]?$/.test(fields.limit)) throw new Error("Invalid forum limit");
        const limit = Number(fields.limit);
        if (limit < 1 || limit > 50) throw new Error("Invalid forum limit");
        options.limit = limit;
    }
    if ("archived" in fields) {
        if (fields.archived !== "true" && fields.archived !== "false") throw new Error("Invalid forum archived filter");
        options.archived = fields.archived === "true";
    }
    if ("visibility" in fields) {
        if (fields.visibility !== "public" && fields.visibility !== "private") throw new Error("Invalid forum visibility");
        options.visibility = fields.visibility;
    }
    if ("cursor" in fields) {
        if (fields.cursor.length > maxCursorLength || !cursorPattern.test(fields.cursor)) {
            throw new Error("Invalid forum cursor");
        }
        options.cursor = fields.cursor;
    }
    return options;
}

export function parseForumPostAck(doc: unknown, input: ForumPostInput & { channelId: string; memberId: string; }) {
    if (!record(doc) || Object.keys(doc).length !== 2 || !("thread" in doc) || !("starter" in doc)) {
        throw new Error("Invalid forum post response");
    }
    const thread = parseForumThread(doc.thread);
    const starter = parseForumMessage(doc.starter);
    if (thread.channelId !== input.channelId || thread.title !== input.title ||
        thread.visibility !== (input.visibility ?? "public") || input.invitable !== undefined && thread.invitable !== input.invitable || thread.authorId !== input.memberId ||
        input.autoArchive !== undefined && thread.autoArchive !== input.autoArchive ||
        starter.id !== thread.starterId || starter.authorId !== input.memberId ||
        starter.content !== input.content || starter.createdAt !== thread.createdAt) {
        throw new Error("Invalid forum post response");
    }
    const requested = new Set(input.tags);
    if (requested.size !== input.tags.length || thread.tags.length !== requested.size ||
        thread.tags.some(tag => !requested.has(tag))) {
        throw new Error("Invalid forum post response");
    }
    return { thread, starter };
}

export function parseForumReplyAck(doc: unknown, input: ForumReplyInput & { threadId: string; memberId: string; }) {
    if (!record(doc) || Object.keys(doc).length !== 2 || !("thread" in doc) || !("message" in doc)) {
        throw new Error("Invalid forum reply response");
    }
    const thread = parseForumThread(doc.thread);
    const message = parseForumMessage(doc.message);
    if (thread.id !== input.threadId || message.authorId !== input.memberId || message.content !== input.content ||
        message.id === thread.starterId) {
        throw new Error("Invalid forum reply response");
    }
    return { thread, message };
}

export function parseForumUpdateAck(doc: unknown, input: ForumUpdateInput & { threadId: string; }) {
    if (!record(doc) || Object.keys(doc).length !== 1 || !("thread" in doc)) {
        throw new Error("Invalid forum update response");
    }
    const thread = parseForumThread(doc.thread);
    if (thread.id !== input.threadId ||
        input.pinned !== undefined && thread.pinned !== input.pinned ||
        input.locked !== undefined && thread.locked !== input.locked ||
        input.archived !== undefined && thread.archived !== input.archived ||
        input.invitable !== undefined && thread.invitable !== input.invitable ||
        input.autoArchive !== undefined && thread.autoArchive !== input.autoArchive) {
        throw new Error("Invalid forum update response");
    }
    return { thread };
}

export type MemberForumRequest = "forum-list" | "forum-thread" | "forum-post" | "forum-reply" | "forum-update";

// Validate the complete member forum route and body before the native bridge
// consumes a credential. Query and body shapes mirror the gateway parser.
export function parseMemberForumRequest(communityId: string, method: string, path: string,
    body?: unknown): MemberForumRequest | undefined {
    if (typeof communityId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(communityId) || typeof path !== "string") return;
    const base = `/v1/communities/${communityId}/`;
    if (!path.startsWith(base)) return;
    // Every route that answers with threads takes this, always as the last one.
    const rest = path.slice(base.length).replace(/[?&]autoArchive=true$/, "");
    if (method === "GET") {
        if (body !== undefined) return;
        const list = /^forums\/([A-Za-z0-9_-]{1,128})\/threads(?:\?([^#]*))?$/.exec(rest);
        if (list) {
            try {
                parseForumListQuery(list[2]);
                return "forum-list";
            } catch {
                return;
            }
        }
        const thread = /^threads\/(thread-[1-9][0-9]{0,18})(?:\?limit=50(?:&cursor=([^&#]*))?)?$/.exec(rest);
        if (thread && validThreadId(thread[1])) {
            try {
                if (thread[2] !== undefined) parseForumThreadCursor(thread[2]);
                return "forum-thread";
            } catch {
                return;
            }
        }
        return;
    }
    if (method === "POST") {
        if (/^forums\/[A-Za-z0-9_-]{1,128}\/threads$/.test(rest)) {
            try {
                parseForumPostBody(body);
                return "forum-post";
            } catch {
                return;
            }
        }
        const reply = /^threads\/(thread-[1-9][0-9]{0,18})\/messages$/.exec(rest);
        if (reply && validThreadId(reply[1])) {
            try {
                parseForumReplyBody(body);
                return "forum-reply";
            } catch {
                return;
            }
        }
        return;
    }
    if (method === "PATCH") {
        const thread = /^threads\/(thread-[1-9][0-9]{0,18})$/.exec(rest);
        if (thread && validThreadId(thread[1])) {
            try {
                parseForumUpdateBody(body);
                return "forum-update";
            } catch {
                return;
            }
        }
    }
}

export function parseMemberForumListPath(path: string) {
    if (typeof path !== "string") throw new Error("Invalid forum path");
    const match = /^\/v1\/communities\/([A-Za-z0-9_-]{1,128})\/forums\/([A-Za-z0-9_-]{1,128})\/threads(?:\?([^#]*))?$/.exec(path);
    if (!match) throw new Error("Invalid forum path");
    return { communityId: match[1], channelId: match[2], options: parseForumListQuery(match[3]) };
}

export function validThreadId(value: unknown): value is string {
    return boundedId(value, threadIdPattern, "thread-") !== undefined;
}

export function validForumMemberId(value: unknown): value is string {
    return typeof value === "string" && memberIdPattern.test(value);
}

export { threadId as parseThreadId, forumContent as parseForumContent };
