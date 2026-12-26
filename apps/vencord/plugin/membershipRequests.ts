import { attachmentRequests, chatRequests, forumRequests } from "./membershipChat";
import { channelRequests } from "./membershipChannels";
import type { MemberRequest, RequestRule } from "./membershipFeature";
import { moderationRequests } from "./membershipModeration";
import { ownershipRequests } from "./membershipOwnership";
import { voiceRequests } from "./membershipVoice";

// Every request that can carry a member's bearer, by feature. The core adds
// only sign-out, leave and the live socket. A feature can send its own row only.
export const memberRequests = {
    attachments: attachmentRequests,
    channels: channelRequests,
    chat: chatRequests,
    forum: forumRequests,
    moderation: moderationRequests,
    ownership: ownershipRequests,
    voice: voiceRequests
} satisfies Record<string, RequestRule[]>;

// The rows open to the general chat client (chat.ts). The others can be sent
// only by their own feature file, so adding a feature does not widen this.
const chatClientRequests = [
    ...memberRequests.chat, ...memberRequests.attachments, ...memberRequests.forum, ...memberRequests.voice
];

export function allowedRequest(rules: RequestRule[], communityId: string, method: MemberRequest["method"], path: string, body?: unknown) {
    if (typeof communityId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(communityId) || typeof path !== "string") return false;
    return rules.some(rule => rule.method === method && rule.allows(communityId, path, body));
}

export function allowedMemberRequest(communityId: string, method: MemberRequest["method"], path: string, body?: unknown) {
    return allowedRequest(chatClientRequests, communityId, method, path, body);
}
