import { allowedAttachmentUpload, parseAttachmentIds, validAttachmentId } from "./attachment";
import { parseMemberHistoryCursor, parseMemberHistoryPath } from "./chat";
import { parseMemberForumRequest } from "./forum";
import { allowedDirectoryPath } from "./memberDirectory";
import { parseStickerIds } from "./expressions";
import { type MemberRequest, noBody, requestTable, type RequestRule, route, validRequestId } from "./membershipFeature";
import { allowedPinRequest } from "./membershipPins";
import { allowedPollRequest } from "./membershipPolls";
import { reactionTarget, reactorsTarget, removalTarget } from "./membershipReactions";
import { allowedThreadRequest } from "./membershipThreads";
import { record } from "./validation";

// The directory, history, messages, attachments and forums are built by chat.ts.
// These tables only decide which of its requests may carry the bearer.
function historyPath(path: string) {
    try {
        parseMemberHistoryPath(path);
        return true;
    } catch {
        return false;
    }
}

function messageBody(body: unknown) {
    if (!record(body) || "replyTo" in body) return false;
    if (!("attachments" in body)) return true;
    try {
        parseAttachmentIds(body.attachments);
        return Object.keys(body).length === 3 && typeof body.content === "string" &&
            typeof body.nonce === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(body.nonce);
    } catch {
        return false;
    }
}

// Messages with replies, edits and deletions, below /v1/communities/{id}.
function messageRoute(method: MemberRequest["method"], rest: RegExp, valid: (body: unknown, query?: string) => boolean): RequestRule {
    return {
        method,
        allows(communityId, path, body) {
            const channels = "/v1/communities/" + communityId + "/channels/";
            const match = path.startsWith(channels) ? /^[A-Za-z0-9_-]{1,128}\/messages(.*)$/s.exec(path.slice(channels.length)) : null;
            const found = match && rest.exec(match[1]);
            return !!found && valid(body, found[1]);
        }
    };
}

function pageQuery(body: unknown, query?: string) {
    if (body !== undefined) return false;
    const extras = /^(?:(.+)&)?with=([a-z,]+)$/.exec(query ?? "");
    if (extras) {
        // Each once and in the order in which chat.ts names them.
        const asked = extras[2].split(",");
        if (["reactions", "pins", "mentions", "polls", "stickers", "threads", "embeds"].filter(name => asked.includes(name)).join(",") !== extras[2]) return false;
        query = extras[1];
    }
    if (query === undefined) return true;
    const [first, second, ...more] = query.split("&");
    const since = (part: string | undefined) => part !== undefined && /^since=[0-9a-f.]{1,64}$/.test(part);
    if (more.length || second !== undefined && (!since(second) || since(first))) return false;
    if (since(first)) return true;
    if (!first.startsWith("cursor=")) return false;
    try {
        parseMemberHistoryCursor(first.slice("cursor=".length));
        return true;
    } catch {
        return false;
    }
}

const messageId = /^msg-[1-9][0-9]{0,18}$/;

function writeBody(required: string[], optional: string[] = []) {
    return (body: unknown) => {
        if (!record(body) || !validRequestId(body.nonce) || !required.every(name => Object.hasOwn(body, name)) ||
            !Object.keys(body).every(name => required.includes(name) || optional.includes(name)) ||
            "content" in body && typeof body.content !== "string" ||
            "replyTo" in body && !(typeof body.replyTo === "string" && messageId.test(body.replyTo)) ||
            "with" in body && !(Array.isArray(body.with) && body.with.length === 1 && body.with[0] === "stickers") ||
            "mentionAuthor" in body && !(typeof body.mentionAuthor === "boolean" && "replyTo" in body)) return false;
        try {
            if ("attachments" in body) parseAttachmentIds(body.attachments);
            if ("stickers" in body) parseStickerIds(body.stickers);
            return true;
        } catch {
            return false;
        }
    };
}

function ownReaction(body: unknown, rest = "") {
    return body === undefined && reactionTarget(rest);
}

export const chatRequests = requestTable(
    messageRoute("GET", /^(?:\?(.+))?$/, pageQuery),
    messageRoute("POST", /^$/, writeBody(["content", "nonce"], ["attachments", "stickers", "replyTo", "mentionAuthor"])),
    messageRoute("PATCH", /^\/msg-[1-9][0-9]{0,18}$/, writeBody(["content", "nonce"], ["with"])),
    messageRoute("DELETE", /^\/msg-[1-9][0-9]{0,18}$/, writeBody(["nonce"])),
    messageRoute("PUT", /^(\/.+\/@me)$/s, ownReaction),
    messageRoute("DELETE", /^(\/.+\/@me)$/s, ownReaction),
    messageRoute("GET", /^(\/.+)$/s, (body, rest = "") => body === undefined && reactorsTarget(rest)),
    messageRoute("DELETE", /^(\/.+\/reactions(?:\/.+)?)$/s, (body, rest = "") => writeBody(["nonce"])(body) && removalTarget(rest)),
    ...(["GET", "PUT", "DELETE"] as const).map(method => ({
        method, allows: (id: string, path: string, body: unknown) => allowedPinRequest(id, method, path, body)
    })),
    ...(["PUT", "POST"] as const).map(method => ({ method, allows: (id: string, path: string, body: unknown) => allowedPollRequest(id, method, path, body) })),
    route("GET", "/channels", noBody),
    { method: "GET", allows: (communityId, path, body) => body === undefined && allowedDirectoryPath(communityId, path) },
    { method: "GET", allows: (_communityId, path, body) => body === undefined && historyPath(path) },
    {
        method: "POST",
        allows: (_communityId, path, body) => /^\/v1\/channels\/[A-Za-z0-9_-]{1,128}\/messages$/.test(path) && messageBody(body)
    }
);

export const attachmentRequests = requestTable(
    route("POST", "/attachments", allowedAttachmentUpload),
    {
        method: "GET",
        allows(communityId, path, body) {
            const attachments = "/v1/communities/" + communityId + "/attachments/";
            return path.startsWith(attachments) && body === undefined && validAttachmentId(path.slice(attachments.length));
        }
    }
);

export const forumRequests = requestTable(
    {
        method: "GET",
        allows(communityId, path, body) {
            const forum = parseMemberForumRequest(communityId, "GET", path, body);
            return forum === "forum-list" || forum === "forum-thread";
        }
    },
    {
        method: "POST",
        allows(communityId, path, body) {
            const forum = parseMemberForumRequest(communityId, "POST", path, body);
            return forum === "forum-post" || forum === "forum-reply";
        }
    },
    { method: "PATCH", allows: (communityId, path, body) => parseMemberForumRequest(communityId, "PATCH", path, body) === "forum-update" },
    ...(["GET", "PUT", "DELETE"] as const).map(method => ({
        method, allows: (id: string, path: string, body: unknown) => allowedThreadRequest(id, method, path, body)
    }))
);
