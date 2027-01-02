import { attachmentRequests, chatRequests, forumRequests } from "./membershipChat";
import { autoModRequests } from "./membershipAutoMod";
import { auditRequests } from "./membershipAudit";
import { channelEditorRequests } from "./membershipChannelEditor";
import { channelRequests } from "./membershipChannels";
import type { MemberRequest, RequestRule } from "./membershipFeature";
import { expressionRequests } from "./membershipExpressions";
import { iconRequests } from "./membershipIcon";
import { inviteRequests } from "./membershipInvites";
import { moderationRequests } from "./membershipModeration";
import { onboardingRequests } from "./membershipOnboarding";
import { ownershipRequests } from "./membershipOwnership";
import { readStateRequests } from "./membershipReadState";
import { roleRequests } from "./membershipRoles";
import { searchRequests } from "./membershipSearch";
import { settingsRequests } from "./membershipSettings";
import { stageRequests } from "./membershipStage";

// Every request that can carry a member's bearer, by feature. The core adds
// only sign-out, leave, session renewal and the live socket. A feature can send its own row only.
export const memberRequests = Object.freeze({
    attachments: attachmentRequests,
    audit: auditRequests,
    autoMod: autoModRequests,
    channelEditor: channelEditorRequests,
    channels: channelRequests,
    chat: chatRequests,
    expressions: expressionRequests,
    forum: forumRequests,
    icon: iconRequests,
    invites: inviteRequests,
    moderation: moderationRequests,
    onboarding: onboardingRequests,
    ownership: ownershipRequests,
    readState: readStateRequests,
    roles: roleRequests,
    search: searchRequests,
    settings: settingsRequests,
    stage: stageRequests
} satisfies Record<string, readonly RequestRule[]>);

// The rows open to the general chat client (chat.ts). The others can be sent
// only by their own feature file, so adding a feature does not widen this.
const chatClientRequests = [...memberRequests.chat, ...memberRequests.attachments, ...memberRequests.forum];

export function allowedRequest(rules: readonly RequestRule[], communityId: string, method: MemberRequest["method"], path: string, body?: unknown) {
    if (typeof communityId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(communityId) || typeof path !== "string") return false;
    return rules.some(rule => rule.method === method && rule.allows(communityId, path, body));
}

export function allowedMemberRequest(communityId: string, method: MemberRequest["method"], path: string, body?: unknown) {
    return allowedRequest(chatClientRequests, communityId, method, path, body);
}

// The live catalog socket, with the resume cursor live.ts adds. The renderer
// names the community, so the path must be checked before the bearer is used.
export function allowedLivePath(communityId: string, path: string) {
    const live = "/v1/communities/" + communityId + "/channels/live";
    return typeof path === "string" && path.startsWith(live) &&
        /^(?:\?epoch=[A-Za-z0-9_-]{1,128}&seq=(?:0|[1-9][0-9]{0,15}))?$/.test(path.slice(live.length));
}
