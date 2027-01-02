import { ForbiddenResponse, FullResponse, InvalidResponse, NonceConflict, NotFoundResponse, TooLargeResponse, UnauthorizedResponse } from "./chat";
import {
    type ChannelPermissions, parseChannelPermissions, type Rule, type RuleChange, validRuleChanges, validRules
} from "./channelRules";
import { type ForumConfig, type ForumTag, parseForumConfig } from "./forum";
import { type FeatureSession, fields, noBody, requestTable, type RequestRule, validRequestId } from "./membershipFeature";
import { textProblem } from "./protocol";
import { RateLimitedResponse } from "./rateLimit";
import { record } from "./validation";

export const channelTypes = ["text", "announcement", "voice", "stage", "forum", "category"] as const;
export type ChannelType = typeof channelTypes[number];

export const MAX_CHANNEL_NAME = 100;
export const MAX_TOPIC = 1024;
export const MAX_GUIDELINES = 2000;
export const MAX_TAGS = 20;
export const MAX_TAG_NAME = 40;
export const MAX_SLOWMODE = 21_600;

// One channel exactly as the host stores it.
export interface StoredChannel {
    id: string;
    name: string;
    type: ChannelType;
    parent: string | null;
    topic: string | null;
    slowmode: number;
    forum: ForumConfig | null;
    // Whether it follows the permissions of its category.
    synced: boolean;
}

export interface NewChannel {
    name: string;
    type: ChannelType;
    parent: string | null;
    forum?: ForumConfig;
    // Hidden from everyone but its maker, the owner and administrators.
    private?: true;
}

type Edit<T> = { from: T; to: T; };
export interface ChannelChanges {
    name?: Edit<string>;
    type?: Edit<ChannelType>;
    topic?: Edit<string | null>;
    slowmode?: Edit<number>;
    guidelines?: Edit<string>;
    tags?: Edit<ForumTag[]>;
}

// A category or null, and the channel above or null for the first place.
export interface Place { parent: string | null; after: string | null; }

export type ChannelAction =
    | { action: "create"; channel: NewChannel; }
    | { action: "update"; id: string; changes: ChannelChanges; }
    | { action: "move"; id: string; from: Place; to: Place; }
    | { action: "delete"; id: string; name: string; }
    | { action: "permissions"; id: string; changes: RuleChange[]; }
    // Back to the category's permissions. `from` has every rule that gets lost.
    | { action: "sync"; id: string; from: Rule[]; };

export type ChannelResult =
    | { state: "saved"; channel: string; }
    | { state: "limited"; seconds: number; }
    // "missing" is also the answer for a channel that this member may not see.
    | { state: "conflict" | "missing" | "denied" | "full" | "invalid" | "unauthorized" | "indeterminate"; };

const validId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const optionalId = (value: unknown): value is string | null => value === null || validId(value);

const prefix = "/channel-settings", permissionPrefix = "/channel-permissions";
function rule(method: RequestRule["method"], suffix: string, validBody: (body: unknown) => boolean, prefixed = prefix): RequestRule {
    return {
        method,
        allows(communityId, path, body) {
            const base = "/v1/communities/" + communityId + prefixed + "/";
            return path.startsWith(base) && path.endsWith(suffix) && validId(path.slice(base.length, path.length - suffix.length)) &&
                validBody(body);
        }
    };
}

export const channelEditorRequests = requestTable(
    rule("GET", "", noBody),
    {
        method: "POST",
        allows: (communityId, path, body) => path === "/v1/communities/" + communityId + prefix &&
            [[], ["forum"], ["private"], ["forum", "private"]].some(more => fields("name", "type", "parent", ...more, "request_id")(body))
    },
    rule("PATCH", "", fields("changes", "request_id")),
    rule("POST", "/move", fields("from", "to", "request_id")),
    rule("POST", "/delete", fields("name", "request_id")),
    rule("GET", "", noBody, permissionPrefix),
    rule("PATCH", "", fields("changes", "request_id"), permissionPrefix),
    rule("POST", "/sync", fields("from", "request_id"), permissionPrefix)
);

function parseStored(doc: unknown, id: string): StoredChannel {
    if (!record(doc) || Object.keys(doc).length !== 8 || doc.id !== id || typeof doc.name !== "string" || doc.name.length > 1024 ||
        !channelTypes.includes(doc.type as ChannelType) || !optionalId(doc.parent) ||
        doc.topic !== null && (typeof doc.topic !== "string" || doc.topic.length > 4096) ||
        typeof doc.slowmode !== "number" || !Number.isSafeInteger(doc.slowmode) || doc.slowmode < 0 || doc.slowmode > MAX_SLOWMODE ||
        typeof doc.synced !== "boolean" || (doc.type === "forum") !== (doc.forum !== null)) throw new Error("Invalid channel settings");
    if (doc.forum !== null) parseForumConfig(doc.forum);
    return {
        id, name: doc.name, type: doc.type as ChannelType, parent: doc.parent, topic: doc.topic as string | null,
        // The parser trims. An edit must name the stored text exactly.
        slowmode: doc.slowmode, forum: doc.forum as ForumConfig | null, synced: doc.synced
    };
}

export function validForum(forum: unknown): forum is ForumConfig {
    try {
        const { guidelines, tags } = parseForumConfig(forum);
        return !textProblem(guidelines, MAX_GUIDELINES) && tags.every(tag => !textProblem(tag.name, MAX_TAG_NAME));
    } catch {
        return false;
    }
}

const sampleTags = [{ id: "tag", name: "Tag", required: false, restricted: false }];
const slowmode = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_SLOWMODE;
const convertible = (value: unknown) => value === "text" || value === "announcement";
const wanted: Record<keyof ChannelChanges, (to: unknown) => boolean> = {
    name: to => typeof to === "string" && !textProblem(to, MAX_CHANNEL_NAME),
    type: convertible,
    topic: to => to === null || typeof to === "string" && !textProblem(to, MAX_TOPIC),
    slowmode,
    guidelines: to => validForum({ guidelines: to, tags: sampleTags }),
    tags: to => validForum({ guidelines: "Guidelines", tags: to })
};

function validPlace(value: unknown): value is Place {
    return record(value) && Object.keys(value).length === 2 && optionalId(value.parent) && optionalId(value.after);
}

// The request for an action, or undefined if the host would refuse it. The
// action comes from the renderer, so its shape is not known here.
export function channelRequest(action: unknown): { method: "POST" | "PATCH"; path: string; body: Record<string, unknown>; } | undefined {
    if (!record(action)) return undefined;
    if (action.action === "create") {
        const { channel } = action;
        if (!record(channel) || !Object.keys(channel).every(key => ["name", "type", "parent", "forum", "private"].includes(key)) ||
            !wanted.name(channel.name) || !channelTypes.includes(channel.type as ChannelType) || !optionalId(channel.parent) ||
            channel.type === "category" && channel.parent !== null || channel.private !== undefined && channel.private !== true ||
            (channel.type === "forum") !== (channel.forum !== undefined) || channel.type === "forum" && !validForum(channel.forum)) return undefined;
        const { name, type, parent, forum } = channel;
        return { method: "POST", path: prefix, body: { name, type, parent, ...forum !== undefined && { forum }, ...channel.private && { private: true } } };
    }
    if (!validId(action.id)) return undefined;
    const path = prefix + "/" + action.id;
    if (action.action === "update") {
        const { changes } = action;
        if (!record(changes) || !Object.keys(changes).length || !Object.entries(changes).every(([key, edit]) =>
            Object.hasOwn(wanted, key) && record(edit) && Object.keys(edit).length === 2 && edit.from !== undefined &&
            wanted[key as keyof ChannelChanges](edit.to))) return undefined;
        return { method: "PATCH", path, body: { changes } };
    }
    if (action.action === "move") {
        if (!validPlace(action.from) || !validPlace(action.to) || action.to.after === action.id) return undefined;
        return { method: "POST", path: path + "/move", body: { from: action.from, to: action.to } };
    }
    if (action.action === "delete") {
        if (action.id === "general" || typeof action.name !== "string") return undefined;
        return { method: "POST", path: path + "/delete", body: { name: action.name } };
    }
    const permissions = permissionPrefix + "/" + action.id;
    if (action.action === "permissions") {
        return validRuleChanges(action.changes) ? { method: "PATCH", path: permissions, body: { changes: action.changes } } : undefined;
    }
    if (action.action === "sync") {
        return validRules(action.from) ? { method: "POST", path: permissions + "/sync", body: { from: action.from } } : undefined;
    }
    return undefined;
}

export function createChannelEditor({ base, status, stop, currentMember, send }: FeatureSession) {
    // Undefined means that the channel is gone, or that this member may not
    // manage it.
    async function read<T>(memberId: string, from: string, id: unknown, parse: (doc: unknown, id: string) => T): Promise<T | undefined> {
        if (!currentMember(memberId)) throw new Error("No member session");
        if (!validId(id)) throw new Error("Invalid channel");
        const response = send({ path: base + from + "/" + id, method: "GET", limit: 256 * 1024 });
        if (!response) {
            stop("expired");
            throw new Error("No member session");
        }
        try {
            const found = parse(await response, id);
            if (status().state !== "active") throw new Error("No member session");
            return found;
        } catch (error) {
            if (error instanceof ForbiddenResponse || error instanceof NotFoundResponse) return undefined;
            if (error instanceof UnauthorizedResponse) stop("disconnected");
            throw error;
        }
    }

    const readChannel = (memberId: string, id: unknown): Promise<StoredChannel | undefined> => read(memberId, prefix, id, parseStored);
    const readChannelPermissions = (memberId: string, id: unknown): Promise<ChannelPermissions | undefined> =>
        read(memberId, permissionPrefix, id, parseChannelPermissions);

    // After "indeterminate", the same action with the same request ID is safe to
    // send again: the host answers for the first attempt if it was done.
    async function changeChannel(memberId: string, action: unknown, requestId: unknown): Promise<ChannelResult> {
        if (!currentMember(memberId)) return { state: "unauthorized" };
        const request = channelRequest(action);
        if (!request || !validRequestId(requestId)) return { state: "invalid" };
        try {
            const response = send({
                method: request.method, path: base + request.path, limit: 16 * 1024, body: { ...request.body, request_id: requestId }
            });
            if (!response) {
                stop("expired");
                return { state: "unauthorized" };
            }
            const result = await response;
            if (!record(result) || Object.keys(result).length !== 2 || typeof result.retry !== "boolean" || !validId(result.channel)) {
                return { state: "indeterminate" };
            }
            return { state: "saved", channel: result.channel };
        } catch (error) {
            if (error instanceof UnauthorizedResponse) {
                stop("disconnected");
                return { state: "unauthorized" };
            }
            if (error instanceof ForbiddenResponse) return { state: "denied" };
            if (error instanceof NotFoundResponse) return { state: "missing" };
            if (error instanceof NonceConflict) return { state: "conflict" };
            if (error instanceof RateLimitedResponse) return { state: "limited", seconds: Math.ceil(error.limited.retryAfterMs / 1000) };
            if (error instanceof FullResponse) return { state: "full" };
            if (error instanceof InvalidResponse || error instanceof TooLargeResponse) return { state: "invalid" };
            return { state: "indeterminate" };
        }
    }

    return { readChannel, readChannelPermissions, changeChannel };
}
