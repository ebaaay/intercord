import type { Profile } from "./memberProfile";
import {
    ATTACHMENT_RESPONSE_LIMIT, MAX_MESSAGE_ATTACHMENTS, attachmentSize, parseAttachmentIds, parseAttachmentReference,
    parseAttachmentUpload, validAttachmentDigest, validAttachmentId, verifyAttachmentDigest
} from "./attachment";
import { parseSent, parseStickerIds, type SentSticker, stickerNames } from "./expressions";
import { resolveCommunity } from "./discover";
import { type Category, DIRECTORY_LIMIT, type DirectoryRights, type DirectoryState, readMemberDirectory } from "./memberDirectory";
import { type Mentions, parseMentions } from "./mentions";
import { parsePins, pinTime } from "./membershipPins";
import { type LinkCard, soundCards } from "./linkCards";
import { type NewPoll, newPoll, ownChoice, parsePoll, parsePollChange, type Poll, pollChoice, samePoll } from "./membershipPolls";
import { parseReactions, parseReactors, reactionPath, reactorsPath, removalPath, type Reaction } from "./membershipReactions";
import { parseMemberChange, parseThreadChanged, parseThreadMembers, parseThreadMembership, type ThreadChange } from "./membershipThreads";
import { validMember } from "./membershipFeature";
import { parseAddress } from "./protocol";
import { RateLimitedResponse, UntimedLimitResponse } from "./rateLimit";
import { maxSequence, parseSequenceCursor } from "./sequenceCursor";
import { normalizeSnapshot } from "./snapshot";
import { hasCalls } from "./stageScreen";
import { color, identifier, label, nameColor, record, snowflake } from "./validation";
import {
    type ForumThread, forumListQuery, parseForumConfig, parseForumList, parseForumListOptions, parseForumPostAck,
    parseForumPostBody, parseForumReplyAck, parseForumReplyBody, parseForumThreadDetail,
    parseForumThreadPage, parseForumThreadCursor, parseMessageThread, parseForumUpdateAck, parseForumUpdateBody, parseThreadId, type ForumConfig, type ForumVisibility
} from "./forum";

export interface Role {
    id: string;
    discordId?: string;
    name: string;
    position: number;
    color: string | null;
    hoist: boolean;
    // A member receives these only if they may manage roles.
    permissions?: string;
    // Known to members who may act on others. Nobody can time these out.
    administrator?: boolean;
    // The hash of a picture or a Unicode emoji, never both.
    icon?: string;
    emoji?: string;
}

export interface PermissionOverwrite {
    id: string;
    type: "role" | "member";
    allow: string;
    deny: string;
}

export interface Channel extends ThreadRights {
    id: string;
    discordId?: string;
    // What the host's Discord routes call it. Only from hosts with onboarding.
    number?: string;
    name: string;
    category: string;
    categoryId?: string;
    topic: string;
    type: "category" | "text" | "announcement" | "forum" | "voice" | "stage";
    canSend?: boolean;
    canPost?: boolean;
    canAttach?: boolean;
    // Only from newer hosts: whether this member may add an emoji of their own choice.
    canReact?: boolean;
    // Only from hosts with mentions: whether posts here may mention roles and everyone.
    canMentionAll?: boolean;
    canModerate?: boolean;
    canConnect?: boolean;
    canSpeak?: boolean;
    // Of a stage: whether this member may raise a hand there, and decide who speaks.
    canRequestToSpeak?: boolean;
    canModerateStage?: boolean;
    // Only from hosts with cameras and screens: whether this member may share one here.
    canStream?: boolean;
    forum?: ForumConfig;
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
    // Only for members who may act on this exact membership.
    generation?: number;
    // What the community says the member's sign-in told it.
    profile?: Profile;
}

// What this member may do with the threads of a text or announcement channel.
// Hosts that do not tell it leave all four out.
export interface ThreadRights {
    canCreatePublicThreads?: boolean;
    canCreatePrivateThreads?: boolean;
    canSendInThreads?: boolean;
    canManageThreads?: boolean;
}

export interface Directory {
    channels: Channel[];
    members: Member[];
    catalogRevision?: number;
    roles?: Role[];
    ownerId?: string;
    // Set for signed-in members. Includes categories without channels.
    categories?: Category[];
    can?: DirectoryRights;
    // Set while this member is timed out. The host's own time in milliseconds.
    timedOutUntil?: number;
    // The hash of the banner's picture.
    banner?: string | null;
}

export interface Message {
    id: string;
    discordId?: string;
    authorId: string;
    content: string;
    createdAt: string;
    editedAt?: string;
    replyTo?: string;
    parentDeleted?: true;
    attachments?: AttachmentReference[];
    reactions?: Reaction[];
    pinned?: true;
    // Whom the host says it mentions. Members who left and deleted roles are left out.
    mentions?: Mentions;
    // Its content is the question, as far as the author has not edited it with an older host.
    poll?: Poll;
    // Without a text, the content is empty.
    stickers?: SentSticker[];
    // What the host found behind its first link.
    embeds?: LinkCard[];
    // The public thread that started from it. Only its ID and title are sure to be current.
    thread?: ForumThread;
}

export type AttachmentReference = ReturnType<typeof parseAttachmentReference>;

export interface HistoryPage {
    messages: Message[];
    authors: string[];
    nextCursor: string | null;
    // Only from a host with memberMessageActions.
    changes?: HistoryChanges;
}

// The host's marker of the channel's last edit or deletion, and what became of
// the messages that changed after the marker the client named.
export interface HistoryChanges {
    latest: string;
    updated: Message[];
    deleted: string[];
    reset: boolean;
    canManage: boolean;
    canPin?: boolean;
    canPoll?: boolean;
}

export interface Attachment {
    id: string;
    channelId: string;
    filename: string;
    contentType: string;
    size: number;
    sha256: string;
    data: string;
    createdAt: string;
}

function list<T extends { id: string; }>(doc: unknown, max: number, parse: (item: unknown) => T,
    key: (item: T) => string = item => item.id) {
    if (!Array.isArray(doc) || doc.length > max) throw new Error("Invalid community list");
    const items = doc.map(parse);
    if (new Set(items.map(key)).size !== items.length) throw new Error("Duplicate identifier");
    return items;
}

function permissions(value: unknown) {
    if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value) || BigInt(value) >= 1n << 64n) {
        throw new Error("Invalid permissions");
    }
    return value;
}

function parseRole(doc: unknown): Role {
    if (!record(doc) || typeof doc.hoist !== "boolean" || typeof doc.position !== "number" ||
        !Number.isInteger(doc.position) || doc.position < 0 || doc.position >= 250 ||
        (doc.id === "everyone") !== (doc.position === 0)) throw new Error("Invalid role");
    return {
        id: identifier(doc.id), name: label(doc.name), position: doc.position, hoist: doc.hoist,
        ..."discordId" in doc && { discordId: snowflake(doc.discordId) },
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
    if (!record(doc) || (doc.type !== "category" && doc.type !== "text" && doc.type !== "announcement" &&
        doc.type !== "forum" && doc.type !== "voice")) {
        throw new Error("Invalid channel");
    }
    if (!roles && ("permissionOverwrites" in doc || "guestPermissions" in doc || "publicPermissions" in doc)) {
        throw new Error("Missing roles");
    }
    if ("canPost" in doc && typeof doc.canPost !== "boolean") throw new Error("Invalid channel");
    if ("canAttach" in doc && typeof doc.canAttach !== "boolean") throw new Error("Invalid channel");
    if ("canModerate" in doc && typeof doc.canModerate !== "boolean") throw new Error("Invalid channel");
    if ("canConnect" in doc && typeof doc.canConnect !== "boolean") throw new Error("Invalid channel");
    if ("canSpeak" in doc && typeof doc.canSpeak !== "boolean") throw new Error("Invalid channel");
    if ("canSend" in doc && typeof doc.canSend !== "boolean") throw new Error("Invalid channel");
    if (doc.type === "forum" && (typeof doc.canPost !== "boolean" || typeof doc.canModerate !== "boolean")) {
        throw new Error("Invalid channel");
    }
    const forum = "forum" in doc ? parseForumConfig(doc.forum) : undefined;
    if (doc.type === "forum" && !forum) throw new Error("Missing forum metadata");
    if (doc.type !== "forum" && forum) throw new Error("Unexpected forum metadata");
    if (doc.type === "forum" && doc.latestMessageId !== undefined) throw new Error("Unexpected forum latest message");
    if (doc.type === "voice" && doc.latestMessageId !== undefined) throw new Error("Unexpected voice latest message");
    if (doc.type === "forum" && (doc.permissionOverwrites !== undefined || doc.publicPermissions !== undefined || doc.guestPermissions !== undefined)) {
        throw new Error("Unexpected forum permissions");
    }
    const category = doc.type === "category" ? label(doc.name) : label(doc.category);
    return {
        id: identifier(doc.id), name: label(doc.name), category,
        ..."discordId" in doc && { discordId: snowflake(doc.discordId) },
        ..."categoryId" in doc && { categoryId: snowflake(doc.categoryId) },
        topic: label(doc.topic, 1024, true), type: doc.type,
        ...typeof doc.canSend === "boolean" && { canSend: doc.canSend },
        ...typeof doc.canPost === "boolean" && { canPost: doc.canPost },
        ...typeof doc.canAttach === "boolean" && { canAttach: doc.canAttach },
        ...typeof doc.canModerate === "boolean" && { canModerate: doc.canModerate },
        ...typeof doc.canConnect === "boolean" && { canConnect: doc.canConnect },
        ...typeof doc.canSpeak === "boolean" && { canSpeak: doc.canSpeak },
        ...forum && { forum },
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
        color: nameColor(roles) ?? "#C0C5CE"
    };
}

export function parseChannels(doc: unknown): Directory {
    if (!record(doc)) throw new Error("Invalid channel directory");
    let catalogRevision: number | undefined;
    if (doc.catalogRevision !== undefined) {
        if (typeof doc.catalogRevision !== "number" || !Number.isSafeInteger(doc.catalogRevision) || doc.catalogRevision < 0) {
            throw new Error("Invalid catalog revision");
        }
        catalogRevision = doc.catalogRevision;
    }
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
    if (!roles && !("ownerId" in doc)) return { channels, members, ...catalogRevision !== undefined && { catalogRevision } };
    const ownerId = identifier(doc.ownerId);
    if (!roles || !ids.has(ownerId)) throw new Error("Invalid owner");
    return { channels, members, roles, ownerId, ...catalogRevision !== undefined && { catalogRevision } };
}

// VIEW_CHANNEL, SEND_MESSAGES and READ_MESSAGE_HISTORY for the lab writer.
// Anonymous reads are authorized separately by the community server.
const READ_PERMISSIONS = (1n << 10n) | (1n << 16n);
const POST_PERMISSIONS = READ_PERMISSIONS | (1n << 11n);
const VOICE_VIEW_PERMISSION = 1n << 10n;

export function canRead(channel: Channel) {
    if (hasCalls(channel.type)) {
        return channel.publicPermissions === undefined || (BigInt(channel.publicPermissions) & VOICE_VIEW_PERMISSION) !== 0n;
    }
    return channel.publicPermissions === undefined ||
        (BigInt(channel.publicPermissions) & READ_PERMISSIONS) === READ_PERMISSIONS;
}

// Announcements need an explicit yes from the host. Hosts that never accept
// them send no flag or false.
export function canPost(channel: Channel) {
    const open = channel.type === "text" ? channel.canSend !== false : channel.type === "announcement" && channel.canSend === true;
    return open && canRead(channel) && (channel.guestPermissions === undefined ||
        (BigInt(channel.guestPermissions) & POST_PERMISSIONS) === POST_PERMISSIONS);
}

// Older hosts have no separate permission for files and send no flag.
export function canAttach(channel: Channel) {
    return channel.canSend === true && channel.canAttach !== false && canPost(channel);
}

// Forum parent channels never accept direct messages. Posting is governed by
// the worker-projected canPost flag plus the member/guest write capability.
export function canPostForum(channel: Channel) {
    return channel.type === "forum" && channel.forum !== undefined && channel.canPost === true && canRead(channel);
}

export function validMessageContent(value: unknown, maximum = 2000): value is string {
    return typeof value === "string" && value.length <= maximum * 2 && !!value.trim() && Array.from(value).length <= maximum &&
        // eslint-disable-next-line no-control-regex -- Reject control characters except tabs and line breaks.
        !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cs}]/u.test(value);
}

function messageContent(value: unknown) {
    if (!validMessageContent(value)) throw new Error("Invalid message content");
    return value;
}

export function parseSend(content: unknown, nonce: unknown, replyTo?: unknown) {
    return {
        content: messageContent(content), nonce: identifier(nonce),
        ...replyTo !== undefined && { replyTo: identifier(replyTo) }
    };
}

export function timestamp(value: unknown) {
    if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value) ||
        !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z")) {
        throw new Error("Invalid message timestamp");
    }
    return value;
}

function parseAttachmentResponse(response: unknown, scoped: boolean): Attachment {
    if (!record(response) || Object.keys(response).length !== 1) throw new Error("Invalid attachment response");
    const doc = response.attachment;
    if (!record(doc) || Object.keys(doc).length !== 8 || !validAttachmentId(doc.id) || typeof doc.data !== "string") {
        throw new Error("Invalid attachment");
    }
    const { id, data, size, sha256 } = doc;
    const channelId = identifier(doc.channelId);
    const filename = label(doc.filename, 255);
    const contentType = label(doc.contentType, 128);
    if (size !== attachmentSize(data)) throw new Error("Invalid attachment size");
    if (!validAttachmentDigest(sha256) || (!scoped && sha256 !== id.slice(4))) {
        throw new Error("Invalid attachment digest");
    }
    return { id, channelId, filename, contentType, size, sha256, data, createdAt: timestamp(doc.createdAt) };
}

class UnknownAuthor extends Error {}

const memberIdPattern = /^m_[A-Za-z0-9_-]{43}$/;
export function parseMemberHistoryCursor(token: unknown): bigint {
    return parseSequenceCursor(token, "mhc1", "Invalid member history cursor");
}

// Narrow member-history route accepted by the native bridge: legacy GET,
// exact limit=50, an optional opaque cursor, and opt-in attachment metadata.
export function parseMemberHistoryPath(path: unknown) {
    if (typeof path !== "string") throw new Error("Invalid member history path");
    const match = /^\/v1\/channels\/([A-Za-z0-9_-]{1,128})\/messages(?:\?([^#]*))?$/.exec(path);
    if (!match) throw new Error("Invalid member history path");
    const channel = match[1];
    const query = match[2];
    if (query === undefined) return { channel, cursor: undefined as string | undefined };
    const parts = query.split("&");
    const cursorPart = parts.find(part => part.startsWith("cursor="));
    if (!parts.includes("limit=50") || new Set(parts).size !== parts.length ||
        parts.some(part => part !== "limit=50" && part !== "attachments=1" && part !== cursorPart)) {
        throw new Error("Invalid member history query");
    }
    const cursor = cursorPart?.slice("cursor=".length);
    if (cursor !== undefined) parseMemberHistoryCursor(cursor);
    return { channel, cursor };
}

function parseMessageFields(doc: unknown): Message {
    if (!record(doc)) throw new Error("Invalid message");
    const authorId = identifier(doc.authorId);
    return {
        id: identifier(doc.id), authorId, content: messageContent(doc.content), createdAt: timestamp(doc.createdAt),
        ...doc.editedAt !== undefined && { editedAt: timestamp(doc.editedAt) },
        ...doc.replyTo !== undefined && { replyTo: identifier(doc.replyTo) }
    };
}

export function parseMessage(doc: unknown, members: Member[]): Message {
    const message = parseMessageFields(doc);
    if (!members.some(member => member.id === message.authorId)) throw new UnknownAuthor("Unknown message author");
    return message;
}

export function parseHistory(doc: unknown, members: Member[]) {
    return list(doc, 50, item => parseMessage(item, members));
}

export function memberMessageSequence(id: unknown) {
    if (typeof id !== "string") throw new Error("Invalid message identifier");
    const match = /^msg-([1-9][0-9]{0,19})$/.exec(id);
    if (!match) throw new Error("Invalid message identifier");
    const sequence = BigInt(match[1]);
    if (sequence > maxSequence) throw new Error("Invalid message identifier");
    return sequence;
}

function parseMemberHistoryMessage(doc: unknown, allowAttachments: boolean): Message {
    if (!record(doc) || !("id" in doc) || !("authorId" in doc) ||
        !("content" in doc) || !("createdAt" in doc)) {
        throw new Error("Invalid member history message");
    }
    let attachments: AttachmentReference[] | undefined;
    if ("attachments" in doc) {
        if (!allowAttachments || !Array.isArray(doc.attachments) || !doc.attachments.length ||
            doc.attachments.length > MAX_MESSAGE_ATTACHMENTS) throw new Error("Invalid message attachments");
        attachments = doc.attachments.map(parseAttachmentReference);
        parseAttachmentIds(attachments.map(item => item.id));
    }
    if (Object.keys(doc).length !== (attachments ? 5 : 4)) throw new Error("Invalid member history message");
    memberMessageSequence(doc.id);
    if (typeof doc.authorId !== "string" || !memberIdPattern.test(doc.authorId)) {
        throw new Error("Invalid member history author");
    }
    // Member rows always use the worker's millisecond UTC timestamp form.
    if (typeof doc.createdAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(doc.createdAt)) {
        throw new Error("Invalid member history message");
    }
    return {
        id: doc.id as string, authorId: doc.authorId,
        content: attachments && doc.content === "" ? "" : messageContent(doc.content), createdAt: timestamp(doc.createdAt),
        ...attachments && { attachments }
    };
}

// Stickers come only for a client that asks, and only they leave a message without a text or a file.
export function parseMemberMessage(doc: unknown, stickers = false): Message {
    if (!stickers || !record(doc) || !("stickers" in doc)) return parseWrittenMessage(doc);
    const { stickers: list, ...rest } = doc, sent = parseSent(list);
    return { ...parseWrittenMessage(rest.content === "" ? { ...rest, content: "-" } : rest), content: rest.content as string, stickers: sent };
}

// A message with the optional fields for replies and edits.
function parseWrittenMessage(doc: unknown): Message {
    if (!record(doc)) throw new Error("Invalid member history message");
    const { editedAt, replyTo, parentDeleted, ...plain } = doc;
    const message = parseMemberHistoryMessage(plain, true);
    if ("editedAt" in doc) {
        if (typeof editedAt !== "string" || !/\.\d{3}Z$/.test(editedAt) || timestamp(editedAt) < message.createdAt) {
            throw new Error("Invalid message timestamp");
        }
        message.editedAt = editedAt;
    }
    if ("replyTo" in doc) {
        if (memberMessageSequence(replyTo) >= memberMessageSequence(message.id)) throw new Error("Invalid reply target");
        message.replyTo = replyTo as string;
    }
    if ("parentDeleted" in doc) {
        if (parentDeleted !== true || !message.replyTo) throw new Error("Invalid reply target");
        message.parentDeleted = true;
    }
    return message;
}

// Hosts add reactions only for a client that asks, and only to messages that have some.
function parseReactedMessage(doc: unknown, stickers: boolean): Message {
    if (!record(doc) || !("reactions" in doc)) return parseMemberMessage(doc, stickers);
    const { reactions: list, ...plain } = doc;
    const reactions = parseReactions(list);
    if (!reactions.length) throw new Error("Invalid reactions");
    return { ...parseMemberMessage(plain, stickers), reactions };
}

function ascending(ids: string[]) {
    return ids.every((id, i) => i === 0 || memberMessageSequence(ids[i - 1]) < memberMessageSequence(id));
}

export function parseMessagePage(doc: unknown, before?: bigint, since?: string, reactions = false, pins = false, mentions = false, polls = false, threadsOf?: string, stickers = false, embeds = false): HistoryPage {
    const reacted = (row: unknown) => (reactions ? parseReactedMessage : parseMemberMessage)(row, stickers);
    const bare = (row: unknown): Message => {
        if (threadsOf === undefined || !record(row) || !("thread" in row)) return reacted(row);
        const { thread: started, ...rest } = row, message = reacted(rest), thread = parseMessageThread(started, message.id);
        if (thread.channelId !== threadsOf) throw new Error("Invalid message thread");
        return { ...message, thread };
    };
    const linked = (row: unknown): Message => {
        if (!record(row) || !("embeds" in row)) return bare(row);
        const { embeds: cards, ...rest } = row;
        return { ...bare(rest), ...embeds && soundCards(cards) };
    };
    const plain = (row: unknown): Message => {
        if (!polls || !record(row) || !("poll" in row)) return linked(row);
        const { poll, ...rest } = row;
        return { ...linked(rest), poll: parsePoll(poll) };
    };
    const base = (row: unknown): Message => {
        if (!mentions || !record(row) || !("mentions" in row)) return plain(row);
        const { mentions: named, ...rest } = row;
        return { ...plain(rest), mentions: parseMentions(named) };
    };
    const parse = (row: unknown): Message => {
        if (!pins || !record(row) || !("pinned" in row)) return base(row);
        const { pinned, ...plain } = row;
        if (pinned !== true) throw new Error("Invalid pinned message");
        return { ...base(plain), pinned };
    };
    if (!record(doc) || Object.keys(doc).length !== 8 + Number(pins) + Number(polls) ||
        (pins ? typeof doc.canPin !== "boolean" : "canPin" in doc) || (polls ? typeof doc.canPoll !== "boolean" : "canPoll" in doc)) throw new Error("Invalid member history page");
    const { messages, authors, nextCursor, canManage, change, updated: changed, deleted: gone, reset } = doc;
    if (typeof canManage !== "boolean" || typeof reset !== "boolean" || !changeMarker(change) ||
        !Array.isArray(changed) || changed.length > 100 || !Array.isArray(gone) || gone.length > 100 ||
        (reset || since === undefined) && (changed.length || gone.length) || reset && since === undefined) {
        throw new Error("Invalid message changes");
    }
    const updated = changed.map(parse);
    const deleted = gone.map(item => {
        memberMessageSequence(item);
        return item as string;
    });
    const page = historyRows({ messages, authors, nextCursor }, before, parse, updated, true);
    const existing = new Set([...page.messages, ...updated].map(message => message.id));
    if (!ascending(updated.map(message => message.id)) || !ascending(deleted) || deleted.some(item => existing.has(item))) {
        throw new Error("Invalid message changes");
    }
    return { ...page, changes: { latest: change, updated, deleted, reset, canManage, ...typeof doc.canPin === "boolean" && { canPin: doc.canPin }, ...typeof doc.canPoll === "boolean" && { canPoll: doc.canPoll } } };
}

// Opaque. The client only hands it back.
export function changeMarker(value: unknown): value is string {
    return typeof value === "string" && /^[0-9a-f.]{1,64}$/.test(value);
}

export function parseHistoryPage(doc: unknown, before?: bigint, allowAttachments = false): HistoryPage {
    if (!record(doc) || Object.keys(doc).length !== 3) throw new Error("Invalid member history page");
    return historyRows(doc, before, item => parseMemberHistoryMessage(item, allowAttachments), []);
}

function historyRows(doc: Record<string, unknown>, before: bigint | undefined, parse: (item: unknown) => Message,
    updated: Message[], allowShort = false): HistoryPage {
    // The authors of changed messages outside the page count as well.
    if (!Array.isArray(doc.messages) || !Array.isArray(doc.authors) ||
        doc.messages.length > 50 || doc.authors.length > 50 + updated.length) throw new Error("Invalid member history page");
    if (before !== undefined && (typeof before !== "bigint" || before < 1n || before > maxSequence)) {
        throw new Error("Invalid member history cursor");
    }
    const authors = new Set<string>();
    for (const value of doc.authors) {
        if (typeof value !== "string" || !memberIdPattern.test(value) || authors.has(value)) {
            throw new Error("Invalid member history authors");
        }
        authors.add(value);
    }
    const messages: Message[] = [];
    const sequences: bigint[] = [];
    const pageAuthors = new Set(updated.map(message => message.authorId));
    for (const item of doc.messages) {
        const message = parse(item);
        const sequence = memberMessageSequence(message.id);
        if (sequences.length && sequence <= sequences[sequences.length - 1]) throw new Error("Invalid message order");
        if (before !== undefined && sequence >= before) throw new Error("Invalid message order");
        if (!authors.has(message.authorId)) throw new Error("Invalid member history authors");
        messages.push(message);
        sequences.push(sequence);
        pageAuthors.add(message.authorId);
    }
    if (pageAuthors.size !== authors.size || [...pageAuthors].some(author => !authors.has(author))) throw new Error("Invalid member history authors");
    let nextCursor: string | null;
    if (doc.nextCursor === null) nextCursor = null;
    else {
        if (typeof doc.nextCursor !== "string") throw new Error("Invalid member history cursor");
        const sequence = parseMemberHistoryCursor(doc.nextCursor);
        if ((!allowShort && messages.length !== 50) || sequence !== sequences[0]) throw new Error("Invalid member history cursor");
        nextCursor = doc.nextCursor;
    }
    return { messages, authors: [...authors], nextCursor };
}

function parseDiscordHistory(doc: unknown, channelId: string, members: Member[], before?: string) {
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

    // Newest first: a reply always precedes its parent if both are on the page.
    const deletedParents = new Set<string>();
    let previousId = before === undefined ? undefined : BigInt(before);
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
        if (deletedParents.has(id)) throw new Error("Deleted reply parent in history");
        let replyTo: string | undefined;
        if (item.type === 19) {
            if (!record(reference) || reference.channel_id !== channelId) throw new Error("Invalid reply reference");
            const parent = bind(reference.intercord_id, reference.message_id);
            if (BigInt(parent.discordId) >= currentId) throw new Error("Invalid reply target");
            replyTo = parent.id;
            if (item.referenced_message === null) deletedParents.add(parent.id);
        } else if (item.type !== 0 || reference !== undefined) {
            throw new Error("Invalid message type");
        }
        return {
            id, discordId, authorId: member.id, content: messageContent(item.content), createdAt: timestamp(item.timestamp),
            ...item.edited_timestamp !== null && { editedAt: timestamp(item.edited_timestamp) },
            ...replyTo !== undefined && { replyTo },
            ...replyTo !== undefined && item.referenced_message === null && { parentDeleted: true as const }
        };
    }).reverse();
}

export type Write =
    | { method: "POST"; body: ReturnType<typeof parseSend> | {
        content: string; nonce: string; enforce_nonce: true; message_reference?: { channel_id: string; message_id: string; };
    }; }
    | { method: "PATCH"; messageId?: string; body: { content: string; nonce?: string; with?: string[]; } | { nonce: string; pinned?: boolean; locked?: boolean; archived?: boolean; }; }
    | { method: "DELETE"; messageId: string; body?: { nonce: string; }; }
    // Who is in a private thread.
    | { method: "PUT" | "DELETE"; messageId?: undefined; body: { membership?: string; requestId: string; }; }
    // A reaction or pin. Its path says everything.
    | { method: "PUT" | "DELETE"; messageId?: undefined; body?: undefined; }
    | { method: "PUT"; messageId?: undefined; body: { answers: number[]; }; }
    | { method: "POST"; body?: undefined; }
    | { method: "POST"; body: NewPoll & { nonce: string; }; }
    | { method: "POST"; body: { nonce: string; title: string; tags: string[]; content: string; visibility?: ForumVisibility; } |
        { nonce: string; content: string; attachments?: string[]; stickers?: string[]; replyTo?: string; mentionAuthor?: boolean; } | { nonce: string; content: string; } |
        { channel: string; nonce: string; filename: string; contentType: string; data: string; scoped?: true; } };

// Keep the transport signal distinct from response JSON and network error text.
export type Removal = "kicked" | "banned";
// Only a host that knows who asks says why, so only after a verified sign-in.
class RefusedResponse extends Error {
    removal?: Removal;
    constructor(message?: string, removal?: Removal) {
        super(message);
        this.removal = removal;
    }
}
export class ForbiddenResponse extends RefusedResponse {}
export class UnauthorizedResponse extends RefusedResponse {}
export class InvalidResponse extends Error {}
export class NotFoundResponse extends Error {}
export class TooLargeResponse extends Error {}
// The host has as many as it can hold. Waiting does not help.
export class FullResponse extends UntimedLimitResponse {}
export class BadRequestResponse extends Error {}
// Onboarding has too few channels to be switched on, or to stay so.
export class RequirementsResponse extends BadRequestResponse {}
export class NonceConflict extends Error {}
// No answer, or one that says to try later. It decides nothing.
export class UnavailableResponse extends Error {}
// The host itself said that it cannot do this now.
export class UnreadyResponse extends UnavailableResponse {}

// Only what identifies the host and the member. The owner can edit the name,
// branding and join policy, so those come from the latest verified metadata.
type MemberPin = {
    domain: string; origin: string; id: string; memberId: string;
    current: () => boolean; invalidate: () => void;
    trusts: (issuer: string | undefined) => boolean;
};

export interface Connection {
    icon?(hostname: string, path: string, hash: string): Promise<import("./communityIconCache").IconImage | "missing">;
    request(hostname: string, path: string, maxBytes: number, write?: Write): Promise<unknown>;
    canSend: boolean;
    member?: MemberPin;
}

type CommunityInfo = Awaited<ReturnType<typeof resolveCommunity>>;
type Community = CommunityInfo & ReturnType<typeof parseChannels>;
type DirectoryOrder = {
    pending: number;
    applied: number;
    catalogRevision?: number;
    verified?: { revision: number; info: CommunityInfo; };
};

const CACHE_MS = 5 * 60 * 1000;
const MAX_COMMUNITIES = 32;

// IPC supplies both IDs, but a 204 response cannot confirm which local row
// was removed. Bind targets to validated history or acknowledgements first.
function messageTargets() {
    const ids = new Map<string, string>();
    const key = (channel: Channel, id: string) => `${channel.id}:${channel.discordId}:${id}`;
    return {
        remember(channel: Channel, message: Message) {
            if (!message.discordId) return;
            const k = key(channel, message.id);
            ids.delete(k);
            ids.set(k, message.discordId);
            if (ids.size > 1024) ids.delete(ids.keys().next().value!);
        },
        verify(channel: Channel, id: string, discordId?: string) {
            const wire = snowflake(discordId);
            if (ids.get(key(channel, id)) !== wire) throw new Error("Unknown message target");
            return wire;
        }
    };
}

// Bind channel access to the verified directory, never to URLs supplied by IPC.
// Message bodies stay out of the cache. Each operation gets a fresh deadline.
export function createChat(connect: (address: string) => Connection) {
    const cache = new Map<string, {
        data: Community; expires: number; targets: ReturnType<typeof messageTargets>; directory?: DirectoryState;
    }>();
    const directoryReads = new Map<string, DirectoryOrder>();
    // The pages of a member directory that arrived before a read ran out of time.
    // The next read goes on from them, so a large one also loads on a slow line.
    const unfinished = new Map<string, { info: CommunityInfo; state: DirectoryState; }>();
    let nextRevision = 0;

    function open(address: string) {
        const { domain, slug } = parseAddress(address);
        const key = slug ? `${domain}/${slug}` : domain;
        const connection = connect(key);
        return { key, connection };
    }

    function identityChanged(previous: CommunityInfo, current: CommunityInfo) {
        return previous.origin !== current.origin || previous.id !== current.id ||
            previous.membership?.version !== current.membership?.version ||
            previous.guildSnapshot?.id !== current.guildSnapshot?.id ||
            previous.messageActions?.version !== current.messageActions?.version ||
            previous.historyPagination?.version !== current.historyPagination?.version ||
            previous.memberMessageActions?.version !== current.memberMessageActions?.version ||
            previous.messageAttachments?.version !== current.messageAttachments?.version;
    }

    function matchesPin(info: CommunityInfo, member: MemberPin) {
        return info.domain === member.domain && info.origin === member.origin && info.id === member.id &&
            info.membership !== undefined && member.trusts(info.signIn?.issuer);
    }

    async function readMemberInfo(key: string, connection: Connection, member: MemberPin, order: DirectoryOrder, revision: number) {
        let received = false;
        try {
            const info = await resolveCommunity(key, async (host, path) => {
                received = false;
                const result = await connection.request(host, path, 256 * 1024);
                received = true;
                return result;
            });
            if (!matchesPin(info, member)) throw new Error("Membership changed");
            return info;
        } catch (error) {
            // Reject any mismatch. Only a newer accepted directory can protect
            // the same visit from a late invalidation. Network failures alone
            // aren't evidence of a changed pin.
            if (received && revision >= order.applied) member.invalidate();
            throw error;
        }
    }

    async function lookup<T>({ key, connection }: ReturnType<typeof open>,
        read: (info: CommunityInfo, order: DirectoryOrder, revision: number) => T | Promise<T>) {
        // Keep ordering only while requests overlap for the same canonical pin.
        const saved = cache.get(key)?.data;
        const order = directoryReads.get(key) ?? {
            pending: 0, applied: 0, catalogRevision: saved?.catalogRevision
        };
        const revision = ++nextRevision;
        directoryReads.set(key, order);
        order.pending++;
        try {
            const info = connection.member
                ? await readMemberInfo(key, connection, connection.member, order, revision)
                : await resolveCommunity(key, (host, path) => connection.request(host, path, 16 * 1024));
            const { verified } = order;
            if (!verified || revision > verified.revision) {
                const previous = verified?.info ?? cache.get(key)?.data;
                if (previous && identityChanged(previous, info)) {
                    cache.delete(key);
                    order.applied = revision;
                }
                order.verified = { revision, info };
            }
            return await read(info, order, revision);
        } finally {
            if (--order.pending === 0) directoryReads.delete(key);
        }
    }

    async function load(session: ReturnType<typeof open>, previous?: Community) {
        const { key, connection } = session;
        return lookup(session, async (info, order, revision) => {
            if (previous && identityChanged(previous, info)) {
                throw new Error("Community identity changed");
            }
            const { member } = connection;
            if (!member && info.membership) throw new Error("Membership required");
            const host = new URL(info.origin).hostname;
            const current = cache.get(key);
            const partial = unfinished.get(key);
            const held = partial && !identityChanged(partial.info, info) ? partial.state
                : current && !identityChanged(current.data, info) ? current.directory : undefined;
            const read = member && info.memberDirectory ? await readMemberDirectory(held, query =>
                connection.request(host, `/v1/communities/${info.id}/directory${query}`, DIRECTORY_LIMIT), state => {
                if (state) unfinished.set(key, { info, state });
                else unfinished.delete(key);
            }, !!info.memberMentions, !!info.threadRights, !!info.voiceChatV2) : undefined;
            const directory = read ? undefined : info.guildSnapshot
                ? normalizeSnapshot(await connection.request(host, `/api/v10/guilds/${info.guildSnapshot.id}`, 1024 * 1024),
                    info.guildSnapshot, info.id, info.name)
                : await connection.request(host, `/v1/communities/${info.id}/channels`, 1024 * 1024);
            const data = { ...info, ...read ? read.directory : parseChannels(directory) };
            if (data.catalogRevision !== undefined && order.catalogRevision !== undefined &&
                data.catalogRevision < order.catalogRevision) throw new Error("Stale channel directory");
            if (data.catalogRevision !== undefined) order.catalogRevision = data.catalogRevision;
            if (member && (!data.members.some(item => item.id === member.memberId) || !read && (
                data.members.some(item => item.discordId || !/^m_[A-Za-z0-9_-]{43}$/.test(item.id) ||
                    item.name !== "Member " + item.id.slice(2, 10) || item.role !== "Members") ||
                data.channels.length > 0 && !data.channels.some(channel => channel.type !== "category") ||
                data.channels.some(channel => channel.discordId) || data.roles))) {
                if (revision >= order.applied) member.invalidate();
                throw new Error("Invalid member directory");
            }
            if (info.messageActions && data.channels.some(channel => !channel.discordId)) {
                throw new Error("Missing channel Discord ID for message actions");
            }
            // A newer directory or an operator change wins, even after eviction.
            if (revision < order.applied || (order.verified && identityChanged(order.verified.info, info))) return data;
            const prior = cache.get(key);
            const targets = prior && !identityChanged(prior.data, info) ? prior.targets : messageTargets();
            cache.delete(key);
            if (cache.size >= MAX_COMMUNITIES) cache.delete(cache.keys().next().value!);
            cache.set(key, { data, expires: Date.now() + CACHE_MS, targets, directory: read?.state });
            order.applied = revision;
            return data;
        });
    }

    // load() returns the caller's own Community, which may have lost a race.
    // Public callers retain that contract. A visit may project only the winner.
    function currentDirectory({ key, connection }: ReturnType<typeof open>, observed: Community) {
        const { member } = connection;
        if (!member) return observed;
        const latest = cache.get(key);
        if (!member.current() || !latest || Date.now() >= latest.expires || identityChanged(observed, latest.data) ||
            !matchesPin(latest.data, member) || !latest.data.members.some(item => item.id === member.memberId)) {
            throw new Error("Unverified member directory");
        }
        return latest.data;
    }

    async function messages(address: string, origin: string, id: string, channelId: string) {
        const session = open(address);
        const { connection } = session;
        const saved = cache.get(session.key);
        if (!saved || saved.data.origin !== origin || saved.data.id !== id) throw new Error("Unverified community");
        let current = saved;
        if (Date.now() >= saved.expires) {
            await load(session, saved.data);
            const latest = cache.get(session.key);
            if (!latest || Date.now() >= latest.expires || identityChanged(saved.data, latest.data)) throw new Error("Unverified community");
            current = latest;
        }
        const { data, targets } = current;
        const channel = data.channels.find(entry => entry.id === channelId);
        if (!channel) throw new Error("Unknown channel");
        if (channel.type === "forum") throw new Error("Forum channel requires thread routes");
        if (hasCalls(channel.type)) throw new Error("Voice channel requires voice routes");
        const host = new URL(data.origin).hostname;
        const wire = data.messageActions ? snowflake(channel.discordId) : undefined;
        const legacy = `/v1/channels/${channel.id}/messages`;
        const api = `/api/v10/channels/${channel.discordId}/messages`;
        const memberPagination = !!connection.member && !!data.historyPagination;
        const memberAttachments = memberPagination && !!data.messageAttachments;
        const memberActions = memberPagination && !!data.memberMessageActions;
        const memberReactions = memberActions && !!data.memberMessageReactions;
        const memberPins = memberActions && !!data.memberPins;
        const memberMentions = memberActions && !!data.memberMentions;
        const memberPolls = memberActions && !!data.memberPolls;
        const memberThreads = memberActions && !!data.messageThreads;
        const memberStickers = memberActions && !!data.memberMessageStickers;
        const memberCards = memberActions && !!data.linkPreviews;
        const base = `/v1/communities/${data.id}/channels/${channel.id}`;
        const scoped = base + "/messages";
        const extras = [memberReactions && "reactions", memberPins && "pins", memberMentions && "mentions", memberPolls && "polls", memberStickers && "stickers", memberThreads && "threads", memberCards && "embeds"].filter(Boolean).join(",");
        const readable = canRead(channel);
        function pinsPath() {
            if (!memberPins || !readable) throw new Error("Unsupported member pins");
            return base + "/pins";
        }
        function checkReactions(messageId: string) {
            if (!memberReactions) throw new Error("Unsupported member action");
            memberMessageSequence(messageId);
            if (connection.canSend !== true || !readable) throw new Error("Read-only channel");
        }
        function reactionsLeft(doc: unknown) {
            if (!record(doc) || Object.keys(doc).length !== 1) throw new Error("Invalid reactions");
            return parseReactions(doc.reactions);
        }
        return {
            wire, memberAttachments, memberActions, memberMentions, memberStickers,
            async history(cursor?: string, since?: string) {
                if (since !== undefined && (!memberActions || !changeMarker(since))) throw new Error("Invalid message change");
                if (memberPagination) {
                    const before = cursor === undefined ? undefined : parseMemberHistoryCursor(cursor);
                    const query = "?limit=50" + (cursor === undefined ? "" : `&cursor=${cursor}`) +
                        (memberAttachments ? "&attachments=1" : "");
                    const changes = [cursor !== undefined && "cursor=" + cursor, since !== undefined && "since=" + since,
                        extras && "with=" + extras]
                        .filter(Boolean).join("&");
                    const path = memberActions ? scoped + (changes && "?" + changes) : legacy + query;
                    let doc: unknown;
                    try {
                        doc = await connection.request(host, path, 1024 * 1024);
                    } catch (error) {
                        if (error instanceof ForbiddenResponse || error instanceof UnauthorizedResponse) {
                            return "revoked" as const;
                        }
                        // The host signs its cursors, and stops accepting them once its key changes.
                        if (cursor !== undefined && error instanceof BadRequestResponse) return "expired" as const;
                        const detail = error instanceof Error ? error.message : String(error);
                        throw new Error("Community request failed: " + detail, { cause: error });
                    }
                    // The page authors are authoritative for this page, including
                    // departed authors who are not in the active directory.
                    if (memberActions) return parseMessagePage(doc, before, since, memberReactions, memberPins, memberMentions, memberPolls, memberThreads ? channel.id : undefined, memberStickers, memberCards);
                    return parseHistoryPage(doc, before, memberAttachments);
                }
                if (cursor !== undefined && !channel.discordId) throw new Error("Pagination requires Discord history");
                let doc: unknown;
                try {
                    const query = cursor === undefined ? "?limit=50" : `?limit=50&before=${snowflake(cursor)}`;
                    doc = await connection.request(host, channel.discordId ? api + query : legacy, 1024 * 1024);
                } catch (error) {
                    // Only a history GET can revoke this view. Return a value that survives desktop IPC.
                    if (error instanceof ForbiddenResponse) return "revoked" as const;
                    const detail = error instanceof Error ? error.message : String(error);
                    throw new Error("Community request failed: " + detail, { cause: error });
                }
                if (!channel.discordId) {
                    const directory = currentDirectory(session, data);
                    try {
                        return parseHistory(doc, directory.members);
                    } catch (error) {
                        // Refresh the roster once, not the message request.
                        if (!connection.member || !(error instanceof UnknownAuthor)) throw error;
                        const fresh = await load(session, directory);
                        const accepted = currentDirectory(session, fresh);
                        if (!accepted.channels.some(entry => entry.id === channel.id)) return "revoked" as const;
                        return parseHistory(doc, accepted.members);
                    }
                }
                const page = parseDiscordHistory(doc, channel.discordId, data.members, cursor);
                if (wire) for (const message of page) targets.remember(channel, message);
                return page;
            },
            async pins(before?: string) {
                const query = [memberStickers && "with=stickers", before !== undefined && "before=" + encodeURIComponent(pinTime(before))].filter(Boolean).join("&");
                const path = pinsPath() + (query && "?" + query);
                try {
                    return parsePins(await connection.request(host, path, 1024 * 1024), before, memberStickers);
                } catch (error) {
                    if (error instanceof ForbiddenResponse) return "revoked" as const;
                    throw error;
                }
            },
            async pin(id: string, pinned: boolean) {
                memberMessageSequence(id);
                const path = pinsPath() + "/" + id;
                try {
                    const reply = await connection.request(host, path, 1024, { method: pinned ? "PUT" : "DELETE" });
                    if (reply !== undefined) throw new Error("Invalid pin acknowledgement");
                    return "confirmed" as const;
                } catch (error) {
                    if (error instanceof NonceConflict) return "full" as const;
                    if (error instanceof ForbiddenResponse) return "refused" as const;
                    throw error;
                }
            },
            async createPoll(value: unknown, nonce: string) {
                const asked = newPoll(value);
                if (!memberPolls || connection.canSend !== true || !canPost(channel)) throw new Error("Unsupported member polls");
                try {
                    const doc = await connection.request(host, base + "/polls", 16 * 1024, { method: "POST", body: { nonce: identifier(nonce), ...asked } });
                    if (!record(doc)) throw new Error("Invalid poll acknowledgement");
                    const { poll: posted, ...plain } = doc;
                    const message = parseMemberMessage(plain), poll = parsePoll(posted);
                    if (message.authorId !== connection.member?.memberId || !samePoll(poll, asked)) throw new Error("Unexpected poll acknowledgement");
                    return { ...message, poll };
                } catch (error) {
                    // This nonce posted another poll.
                    if (error instanceof NonceConflict) return "posted" as const;
                    throw error;
                }
            },
            async endPoll(id: string) {
                memberMessageSequence(id);
                if (!memberPolls || connection.canSend !== true || !readable) throw new Error("Unsupported member polls");
                const poll = parsePollChange(await connection.request(host, `${base}/polls/${id}/end`, 16 * 1024, { method: "POST" }));
                if (!poll.ended) throw new Error("Unexpected poll acknowledgement");
                return poll;
            },
            // The whole choice, so a repeated request never votes twice.
            async vote(id: string, answers: unknown) {
                const choice = pollChoice(answers);
                memberMessageSequence(id);
                if (!memberPolls || connection.canSend !== true || !readable) throw new Error("Unsupported member polls");
                try {
                    const poll = parsePollChange(await connection.request(host, `${base}/polls/${id}/vote`, 16 * 1024, { method: "PUT", body: { answers: choice } }));
                    if (ownChoice(poll).join() !== choice.join()) throw new Error("Unexpected vote acknowledgement");
                    return poll;
                } catch (error) {
                    if (error instanceof NonceConflict) return "closed" as const;
                    throw error;
                }
            },
            target(local: string, remote?: string) {
                if (memberActions) memberMessageSequence(local);
                return wire ? targets.verify(channel, identifier(local), remote) : identifier(local);
            },
            // Reading rights are enough to join a reaction or take back one's own.
            async react(messageId: string, emoji: unknown, reacted: boolean) {
                checkReactions(messageId);
                return reactionsLeft(await connection.request(host, reactionPath(scoped, messageId, emoji), 16 * 1024, { method: reacted ? "PUT" : "DELETE" }));
            },
            async reactors(messageId: string, emoji: unknown, after?: string) {
                checkReactions(messageId);
                return parseReactors(await connection.request(host, reactorsPath(scoped, messageId, emoji, after), 16 * 1024), after);
            },
            // The host asks for MANAGE_MESSAGES.
            async removeReactions(messageId: string, nonce: string, emoji?: unknown, member?: unknown) {
                checkReactions(messageId);
                return reactionsLeft(await connection.request(host, removalPath(scoped, messageId, emoji, member), 16 * 1024,
                    { method: "DELETE", messageId, body: { nonce } }));
            },
            write(write: Exclude<Write, { method: "POST"; body?: undefined; }>) {
                if (connection.member && !memberActions && (write.method !== "POST" || "replyTo" in write.body)) {
                    throw new Error("Unsupported member action");
                }
                // Members may correct and remove messages where they may no longer post.
                const allowed = memberActions && write.method !== "POST" ? canRead(channel) : canPost(channel);
                if (connection.canSend !== true || !allowed) throw new Error("Read-only channel");
                if ("body" in write && record(write.body) && "attachments" in write.body && !canAttach(channel)) {
                    throw new Error("Attachments are not permitted");
                }
                const suffix = write.method === "POST" ? "" : "/" + write.messageId;
                return connection.request(host, (wire ? api : memberActions ? scoped : legacy) + suffix, 16 * 1024, write);
            },
            acknowledgement(doc: unknown): Message {
                if (!wire) {
                    const message = memberActions ? parseMemberMessage(doc, memberStickers) : memberAttachments ? parseMemberHistoryMessage(doc, true) :
                        parseMessage(doc, currentDirectory(session, data).members);
                    if (connection.member && (message.authorId !== connection.member.memberId ||
                        !memberActions && (message.editedAt || message.replyTo))) {
                        throw new Error("Unexpected member acknowledgement");
                    }
                    return message;
                }
                const [message] = parseDiscordHistory([doc], wire, data.members);
                if (message.authorId !== "guest") throw new Error("Unexpected write author");
                return message;
            },
            remember: (message: Message) => targets.remember(channel, message)
        };
    }

    // Member forum routes are only available to an authenticated member whose
    // directory carries forum metadata. Forum parents reject direct messages.
    function memberForum(address: string, origin: string, id: string, channelId: string) {
        const session = open(address);
        const { connection } = session;
        if (!connection.member) throw new Error("Membership required");
        const saved = cache.get(session.key);
        if (!saved || saved.data.origin !== origin || saved.data.id !== id) throw new Error("Unverified community");
        const directory = currentDirectory(session, saved.data);
        const channel = directory.channels.find(entry => entry.id === channelId);
        // Threads of a text channel have no tags and no pins. Its private ones have members.
        // In an announcement channel each thread starts from a message, so all are public.
        const news = channel?.type === "announcement" && !!directory.messageThreads;
        const inText = news || channel?.type === "text" && !!directory.privateThreads;
        if (!channel || !inText && (channel.type !== "forum" || !channel.forum)) throw new Error("Unknown forum channel");
        const closes = inText && !!directory.threadAutoArchive;
        // Only who asks is told after how long a thread closes.
        const asking = (path: string) => closes ? path + (path.includes("?") ? "&" : "?") + "autoArchive=true" : path;
        const fits = (thread: ForumThread) => thread.channelId === channel.id &&
            (thread.invitable !== undefined) === (inText && thread.visibility === "private") && !(inText && (thread.tags.length || thread.pinned)) &&
            !(news && thread.visibility === "private") && (thread.autoArchive === undefined || closes);
        const host = new URL(directory.origin).hostname;
        const base = `/v1/communities/${id}`;
        async function read<T>(path: string, parse: (doc: unknown) => T, errorLabel: string) {
            let doc: unknown;
            try {
                doc = await connection.request(host, path, 1024 * 1024);
            } catch (error) {
                if (error instanceof ForbiddenResponse || error instanceof UnauthorizedResponse) {
                    return "revoked" as const;
                }
                // The view waits as long as this says.
                if (error instanceof RateLimitedResponse) throw error;
                const detail = error instanceof Error ? error.message : String(error);
                throw new Error(errorLabel + ": " + detail, { cause: error });
            }
            return parse(doc);
        }
        function bound<T extends { thread: ForumThread; }>(result: T | "revoked", threadId: string) {
            if (result !== "revoked" && (!fits(result.thread) || result.thread.id !== threadId)) {
                throw new Error("Invalid forum thread page");
            }
            return result;
        }
        async function write<T>(path: string, method: "POST" | "PATCH", body: object, parse: (doc: unknown) => T) {
            if (connection.canSend !== true) throw new Error("Read-only community");
            const doc = await connection.request(host, path, 64 * 1024, { method, body } as Write);
            return parse(doc);
        }
        function ready(allowed: boolean | undefined) {
            if (!inText && allowed !== true) throw new Error("Read-only channel");
            if (!connection.member?.current()) throw new Error("No member session");
        }
        function membersOf(threadId: string, rest = "") {
            if (!inText) throw new Error("Unsupported private threads");
            return `${base}/threads/${parseThreadId(threadId)}/members${rest}`;
        }
        // Only the text of an error reaches the view, so what it has to know is a value.
        async function changeMember(path: string, method: "PUT" | "DELETE", body: object): Promise<ThreadChange> {
            ready(true);
            if (connection.canSend !== true) throw new Error("Read-only community");
            try {
                return parseThreadChanged(await connection.request(host, path, 4096, { method, body } as Write));
            } catch (error) {
                if (error instanceof NonceConflict) return "conflict";
                if (error instanceof FullResponse) return "full";
                if (error instanceof ForbiddenResponse) return "refused";
                if (error instanceof NotFoundResponse) return "missing";
                throw error;
            }
        }
        return {
            async members(threadId: string) {
                try {
                    return await read(membersOf(threadId), parseThreadMembers, "Thread request failed");
                } catch (error) {
                    if (error instanceof Error && error.cause instanceof NotFoundResponse) return "missing" as const;
                    throw error;
                }
            },
            async membership(threadId: string, member: string) {
                if (!validMember(member)) throw new Error("Invalid thread member");
                try {
                    return { membership: parseThreadMembership(await connection.request(host, membersOf(threadId, "/" + member), 4096), member) };
                } catch (error) {
                    if (error instanceof ForbiddenResponse) return "refused" as const;
                    if (error instanceof NotFoundResponse) return "missing" as const;
                    throw error;
                }
            },
            async member(threadId: string, member: string, present: boolean, change: unknown) {
                if (!validMember(member)) throw new Error("Invalid thread member");
                return changeMember(membersOf(threadId, "/" + member), present ? "PUT" : "DELETE", parseMemberChange(change));
            },
            async leave(threadId: string, requestId: string) {
                return changeMember(membersOf(threadId, "/@me"), "DELETE", { requestId: identifier(requestId) });
            },
            async list(options?: unknown) {
                const query = parseForumListOptions(options ?? {});
                if (inText && query.tag !== undefined) throw new Error("Invalid forum query");
                if (query.archived === true && !inText && channel.canModerate !== true) throw new Error("Moderator permission required");
                const result = await read(asking(`${base}/forums/${channel.id}/threads${forumListQuery(query)}`),
                    parseForumList, "Forum request failed");
                if (result === "revoked") return result;
                const archived = query.archived === true;
                const visibility = query.visibility ?? "public";
                if (result.threads.some(({ thread: item }) =>
                    !fits(item) || item.archived !== archived || item.visibility !== visibility)) {
                    throw new Error("Invalid forum page");
                }
                return result;
            },
            // Hosts without pages answer the old route, which has no later replies
            // than the first 199. The caller can tell the two answers apart.
            async thread(threadId: string, cursor?: unknown) {
                if (!parseThreadId(threadId)) throw new Error("Invalid forum thread");
                const before = cursor === undefined ? undefined : parseForumThreadCursor(cursor);
                if (before !== undefined && !directory.forumPagination) throw new Error("Forum pages unavailable");
                const path = `${base}/threads/${threadId}`;
                try {
                    if (!directory.forumPagination) return bound(await read(asking(path), parseForumThreadDetail, "Forum request failed"), threadId);
                    return bound(await read(asking(path + "?limit=50" + (before === undefined ? "" : `&cursor=${cursor}`)),
                        doc => parseForumThreadPage(doc, before), "Forum request failed"), threadId);
                } catch (error) {
                    const cause = error instanceof Error ? error.cause : undefined;
                    // The thread is gone, or this member may no longer read it.
                    if (cause instanceof NotFoundResponse) return "missing" as const;
                    // The host signs its cursors, and stops accepting them once its key changes.
                    if (before !== undefined && cause instanceof BadRequestResponse) return "expired" as const;
                    throw error;
                }
            },
            post(input: unknown) {
                const body = parseForumPostBody(input);
                ready(channel.canPost);
                if (inText ? body.tags.length : body.invitable !== undefined) throw new Error("Invalid forum post");
                if (body.source === undefined ? news : !inText || !directory.messageThreads) throw new Error("Invalid thread source");
                if (body.autoArchive !== undefined && !closes) throw new Error("Invalid forum post");
                return write(asking(`${base}/forums/${channel.id}/threads`), "POST", body, doc =>
                    parseForumPostAck(doc, { ...body, channelId: channel.id, memberId: connection.member!.memberId })).catch(error => {
                    if (inText && error instanceof FullResponse) return "full" as const;
                    // Another thread of this message, or another start with this nonce.
                    if (body.source !== undefined && error instanceof NonceConflict) return "taken" as const;
                    if (body.source !== undefined && error instanceof NotFoundResponse) return "missing" as const;
                    throw error;
                });
            },
            reply(threadId: string, input: unknown) {
                if (!parseThreadId(threadId)) return Promise.reject(new Error("Invalid forum thread"));
                const body = parseForumReplyBody(input);
                ready(channel.canPost);
                return write(asking(`${base}/threads/${threadId}/messages`), "POST", body, doc =>
                    parseForumReplyAck(doc, { ...body, threadId, memberId: connection.member!.memberId }));
            },
            update(threadId: string, input: unknown) {
                if (!parseThreadId(threadId)) return Promise.reject(new Error("Invalid forum thread"));
                const body = parseForumUpdateBody(input);
                if (!inText && channel.canModerate !== true) throw new Error("Moderator permission required");
                ready(true);
                if ((inText ? body.pinned : body.invitable) !== undefined || body.autoArchive !== undefined && !closes) throw new Error("Invalid forum update");
                return write(asking(`${base}/threads/${threadId}`), "PATCH", body, doc => parseForumUpdateAck(doc, { ...body, threadId }));
            }
        };
    }

    function memberAttachment(address: string, origin: string, id: string) {
        const session = open(address);
        const { connection } = session;
        if (!connection.member) throw new Error("Membership required");
        const saved = cache.get(session.key);
        if (!saved || saved.data.origin !== origin || saved.data.id !== id) throw new Error("Unverified community");
        const directory = currentDirectory(session, saved.data);
        const host = new URL(directory.origin).hostname;
        const base = `/v1/communities/${id}`;
        const scoped = !!directory.messageAttachments;
        async function verify(attachment: Attachment) {
            await verifyAttachmentDigest(attachment.data, attachment.sha256);
            if (!currentDirectory(session, directory).channels.some(channel =>
                channel.id === attachment.channelId && channel.type !== "category" && canRead(channel))) {
                throw new Error("Invalid attachment channel");
            }
            return attachment;
        }
        return {
            async upload(channelId: string, input: unknown) {
                const channel = directory.channels.find(entry => entry.id === channelId);
                if (!connection.canSend || !channel || !canAttach(channel)) {
                    throw new Error("Attachment upload is not permitted");
                }
                const body = { channel: channelId, ...parseAttachmentUpload(input), ...scoped && { scoped: true as const } };
                const doc = await connection.request(host, `${base}/attachments`, ATTACHMENT_RESPONSE_LIMIT,
                    { method: "POST", body });
                const attachment = parseAttachmentResponse(doc, scoped);
                if (attachment.channelId !== channelId || attachment.filename !== body.filename ||
                    attachment.contentType !== body.contentType || attachment.data !== body.data) {
                    throw new Error("Invalid attachment acknowledgement");
                }
                return verify(attachment);
            },
            async get(attachment: string) {
                if (!validAttachmentId(attachment)) throw new Error("Invalid attachment identifier");
                const doc = await connection.request(host, `${base}/attachments/${attachment}`, ATTACHMENT_RESPONSE_LIMIT);
                const result = parseAttachmentResponse(doc, scoped);
                if (result.id !== attachment) throw new Error("Invalid attachment response");
                return verify(result);
            }
        };
    }

    return {
        liveTarget(address: string, origin: string, id: string, channelId: string) {
            const { key } = open(address);
            const entry = cache.get(key);
            if (!entry || Date.now() >= entry.expires || !entry.data.liveDelivery ||
                entry.data.origin !== origin || entry.data.id !== id ||
                !entry.data.channels.some(channel => channel.id === channelId && channel.type !== "forum" && !hasCalls(channel.type))) throw new Error("Unverified live channel");
            return { host: new URL(entry.data.origin).hostname, path: `/v1/channels/${channelId}/live` };
        },
        async discover(address: string) {
            return lookup(open(address), info => info);
        },
        async community(address: string) {
            const session = open(address);
            const data = await load(session);
            const { canSend, member } = session.connection;
            const directory = currentDirectory(session, data);
            return { ...structuredClone(directory), canSend, ...member && { memberId: member.memberId } };
        },
        async history(address: string, origin: string, id: string, channelId: string, cursor?: string, since?: string) {
            return (await messages(address, origin, id, channelId)).history(cursor, since);
        },
        async forumList(address: string, origin: string, id: string, channelId: string, options?: unknown) {
            return memberForum(address, origin, id, channelId).list(options);
        },
        async forumThread(address: string, origin: string, id: string, channelId: string, threadId: string, cursor?: unknown) {
            return memberForum(address, origin, id, channelId).thread(threadId, cursor);
        },
        async forumPost(address: string, origin: string, id: string, channelId: string, input: unknown) {
            return memberForum(address, origin, id, channelId).post(input);
        },
        async forumReply(address: string, origin: string, id: string, channelId: string, threadId: string, input: unknown) {
            return memberForum(address, origin, id, channelId).reply(threadId, input);
        },
        async forumUpdate(address: string, origin: string, id: string, channelId: string, threadId: string, input: unknown) {
            return memberForum(address, origin, id, channelId).update(threadId, input);
        },
        async threadMembers(address: string, origin: string, id: string, channelId: string, threadId: string) {
            return memberForum(address, origin, id, channelId).members(threadId);
        },
        async threadMembership(address: string, origin: string, id: string, channelId: string, threadId: string, member: string) {
            return memberForum(address, origin, id, channelId).membership(threadId, member);
        },
        async threadMember(address: string, origin: string, id: string, channelId: string, threadId: string, member: string, present: boolean, change: unknown) {
            return memberForum(address, origin, id, channelId).member(threadId, member, present, change);
        },
        async threadLeave(address: string, origin: string, id: string, channelId: string, threadId: string, requestId: string) {
            return memberForum(address, origin, id, channelId).leave(threadId, requestId);
        },
        async attachmentUpload(address: string, origin: string, id: string, channelId: string, input: unknown) {
            return memberAttachment(address, origin, id).upload(channelId, input);
        },
        async attachmentGet(address: string, origin: string, id: string, attachment: string) {
            return memberAttachment(address, origin, id).get(attachment);
        },
        async send(address: string, origin: string, id: string, channelId: string, content: string, nonce: string,
            replyTo?: string, replyDiscordId?: string, attachmentIds?: unknown, mentionAuthor?: boolean, stickerIds?: unknown) {
            const attachments = attachmentIds === undefined ? undefined : parseAttachmentIds(attachmentIds);
            const stickers = stickerIds === undefined ? undefined : parseStickerIds(stickerIds);
            const local = attachments || stickers ? {
                content: content === "" ? "" : messageContent(content), nonce: identifier(nonce), ...attachments && { attachments }, ...stickers && { stickers },
                ...replyTo !== undefined && { replyTo: identifier(replyTo) }
            } : parseSend(content, nonce, replyTo);
            const room = await messages(address, origin, id, channelId);
            if (attachments && (!room.memberAttachments || replyTo !== undefined && !room.memberActions || replyDiscordId !== undefined)) {
                throw new Error("Message attachments unavailable");
            }
            if (stickers && !room.memberStickers) throw new Error("Message stickers unavailable");
            if (room.memberActions && replyTo !== undefined) room.target(replyTo);
            if (room.wire && !replyTo && replyDiscordId !== undefined) throw new Error("Unexpected reply target");
            const body = room.wire ? {
                content, nonce, enforce_nonce: true as const,
                ...replyTo && { message_reference: { channel_id: room.wire, message_id: room.target(replyTo, replyDiscordId) } }
            } : room.memberMentions && replyTo !== undefined && mentionAuthor !== undefined ? { ...local, mentionAuthor: mentionAuthor === true } : local;
            const doc = await room.write({ method: "POST", body });
            const message = room.acknowledgement(doc);
            const received = message.attachments ?? [], shown = message.stickers ?? [];
            // A text that is only the names of the stickers counts as none.
            const same = message.content === content || !message.content && stickerNames(shown) === content;
            // Replaying a nonce after an edit returns the current version.
            if (received.length !== (attachments?.length ?? 0) || received.some((item, i) => item.id !== attachments?.[i]) ||
                shown.length !== (stickers?.length ?? 0) || shown.some((item, i) => item.id !== stickers?.[i]) ||
                message.replyTo !== replyTo || (!message.editedAt && !same) ||
                (room.wire && replyTo && (!record(doc) || !record(doc.message_reference) || doc.message_reference.message_id !== replyDiscordId))) {
                throw new Error("Unexpected message acknowledgement");
            }
            room.remember(message);
            return message;
        },
        async edit(address: string, origin: string, id: string, channelId: string, messageId: string, content: string, messageDiscordId?: string,
            nonce?: string) {
            const room = await messages(address, origin, id, channelId);
            // Only the host knows whether the message has files or stickers, which allow no text.
            const text = room.memberActions && content === "" ? "" : messageContent(content);
            const doc = await room.write({
                method: "PATCH", messageId: room.target(messageId, messageDiscordId),
                body: room.memberActions ? { content: text, nonce: identifier(nonce), ...room.memberStickers && { with: ["stickers"] } } : { content: text }
            });
            const message = room.acknowledgement(doc);
            if (room.memberActions && message.id === messageId && message.editedAt) {
                // A repeated edit returns the message as it is now, perhaps edited again.
                return message;
            }
            if (room.memberActions || message.id !== messageId || message.content !== content || (room.wire && message.discordId !== messageDiscordId)) {
                throw new Error("Unexpected edit acknowledgement");
            }
            return message;
        },
        async pins(address: string, origin: string, id: string, channelId: string, before?: string) {
            return (await messages(address, origin, id, channelId)).pins(before);
        },
        async pin(address: string, origin: string, id: string, channelId: string, messageId: string, pinned: boolean) {
            return (await messages(address, origin, id, channelId)).pin(messageId, pinned);
        },
        async pollCreate(address: string, origin: string, id: string, channelId: string, poll: unknown, nonce: string) {
            return (await messages(address, origin, id, channelId)).createPoll(poll, nonce);
        },
        async pollEnd(address: string, origin: string, id: string, channelId: string, messageId: string) {
            return (await messages(address, origin, id, channelId)).endPoll(messageId);
        },
        async pollVote(address: string, origin: string, id: string, channelId: string, messageId: string, answers: unknown) {
            return (await messages(address, origin, id, channelId)).vote(messageId, answers);
        },
        async react(address: string, origin: string, id: string, channelId: string, messageId: string, emoji: unknown, reacted: boolean) {
            return (await messages(address, origin, id, channelId)).react(messageId, emoji, reacted);
        },
        async reactors(address: string, origin: string, id: string, channelId: string, messageId: string, emoji: unknown, after?: string) {
            return (await messages(address, origin, id, channelId)).reactors(messageId, emoji, after);
        },
        async removeReactions(address: string, origin: string, id: string, channelId: string, messageId: string, nonce: string, emoji?: unknown, member?: unknown) {
            return (await messages(address, origin, id, channelId)).removeReactions(messageId, identifier(nonce), emoji, member);
        },
        async remove(address: string, origin: string, id: string, channelId: string, messageId: string, messageDiscordId?: string, nonce?: string) {
            const room = await messages(address, origin, id, channelId);
            const target = room.target(messageId, messageDiscordId);
            const doc = await room.write(room.memberActions ? { method: "DELETE", messageId: target, body: { nonce: identifier(nonce) } } :
                { method: "DELETE", messageId: target });
            if (room.wire || room.memberActions ? doc !== undefined : !record(doc) || doc.id !== messageId) throw new Error("Unexpected deletion acknowledgement");
            return { id: messageId };
        }
    };
}
