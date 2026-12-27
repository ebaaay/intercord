import { allowedAttachmentUpload, parseAttachmentIds, validAttachmentId } from "./attachment";
import { parseMemberHistoryPath } from "./chat";
import { parseMemberForumRequest } from "./forum";
import { allowedDirectoryPath } from "./memberDirectory";
import { noBody, requestTable, route } from "./membershipFeature";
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

export const chatRequests = requestTable(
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
    { method: "PATCH", allows: (communityId, path, body) => parseMemberForumRequest(communityId, "PATCH", path, body) === "forum-update" }
);
