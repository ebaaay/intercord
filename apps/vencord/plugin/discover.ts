import { parseAttachmentLimits } from "./attachment";
import { parseAddress, parseBranding, parseCommunityIcon, parseDiscovery, parseMembership, parseMetadata, parseSignIn, parseStageChannels, parseVoiceChatCapability, parseVoiceChatV2Capability } from "./protocol";
import { parseSnapshotMetadata } from "./snapshot";
import { parseExpressions } from "./expressions";
import { parseOnboardingCapability } from "./onboarding";
import { record } from "./validation";

type GetJson = (hostname: string, path: string) => Promise<unknown>;

export async function resolveCommunity(address: string, getJson: GetJson) {
    const { domain, slug } = parseAddress(address);
    const discovery = await getJson(domain, "/.well-known/communities");
    const { origin, communityId: id } = parseDiscovery(discovery, slug);
    // Every entry in this validated document shares its operator origin.
    const communities = record(discovery) && discovery.communities;
    const slugs = record(communities)
        ? Object.keys(communities).filter(key => communities[key] === id)
        : [];
    const aliases = slugs.map(key => domain + "/" + key);
    if (record(discovery) && typeof discovery.default === "string" && slugs.includes(discovery.default)) aliases.push(domain);
    const metadata = await getJson(new URL(origin).hostname, `/v1/communities/${id}`);
    const name = parseMetadata(metadata, id);
    const branding = parseBranding(metadata);
    const communityIcon = parseCommunityIcon(metadata);
    const guildSnapshot = parseSnapshotMetadata(metadata);
    const voiceChat = parseVoiceChatCapability(metadata);
    const voiceChatV2 = parseVoiceChatV2Capability(metadata);
    const stageChannels = voiceChat && parseStageChannels(metadata);
    let messageActions: { version: 1; } | undefined;
    if (record(metadata) && "messageActions" in metadata) {
        if (!record(metadata.messageActions) || metadata.messageActions.version !== 1) {
            throw new Error("Unsupported message actions");
        }
        messageActions = { version: 1 };
    }
    let liveDelivery: { version: 1; publicStream?: 1; } | undefined;
    if (record(metadata) && "liveDelivery" in metadata) {
        if (!record(metadata.liveDelivery) || metadata.liveDelivery.version !== 1) throw new Error("Unsupported live delivery");
        liveDelivery = { version: 1, ...metadata.liveDelivery.publicStream === 1 && { publicStream: 1 } };
    }
    const membership = parseMembership(metadata);
    if (membership && (guildSnapshot || messageActions || liveDelivery)) throw new Error("Unsupported membership");
    const signIn = membership && parseSignIn(metadata);
    let historyPagination: { version: 1; } | undefined;
    if (record(metadata) && "historyPagination" in metadata) {
        const capability = metadata.historyPagination;
        if (!record(capability) || capability.version !== 1 || Object.keys(capability).length !== 1 || !membership) {
            throw new Error("Unsupported history pagination");
        }
        historyPagination = { version: 1 };
    }
    let messageAttachments: { version: 1; } | undefined;
    if (record(metadata) && "messageAttachments" in metadata) {
        const capability = metadata.messageAttachments;
        if (!record(capability) || capability.version !== 1 || Object.keys(capability).length !== 1 || !historyPagination) {
            throw new Error("Unsupported message attachments");
        }
        messageAttachments = { version: 1 };
    }
    let memberMessageActions: { version: 1; } | undefined;
    if (record(metadata) && "memberMessageActions" in metadata) {
        const capability = metadata.memberMessageActions;
        if (!record(capability) || capability.version !== 1 || Object.keys(capability).length !== 1 || !historyPagination) {
            throw new Error("Unsupported member message actions");
        }
        memberMessageActions = { version: 1 };
    }
    // An unknown version hides reactions. The rest still works.
    let memberMessageReactions: { version: 1; } | undefined;
    if (memberMessageActions && record(metadata) && record(metadata.memberMessageReactions) &&
        metadata.memberMessageReactions.version === 1 && Object.keys(metadata.memberMessageReactions).length === 1) {
        memberMessageReactions = { version: 1 };
    }
    const autoModeration = record(metadata) && record(metadata.autoModeration) && metadata.autoModeration.version === 1 &&
        Object.keys(metadata.autoModeration).length === 1 && membership ? { version: 1 as const } : undefined;
    let auditLog: { version: 1; } | undefined;
    if (record(metadata) && record(metadata.auditLog) && metadata.auditLog.version === 1 && Object.keys(metadata.auditLog).length === 1 && membership) {
        auditLog = { version: 1 };
    }
    // A version this client does not know means the older directory, which the
    // host still has. Failing instead would sign every member out. Departed
    // authors come only with history pages, so both are needed.
    let memberDirectory: { version: 1; } | undefined;
    if (record(metadata) && record(metadata.memberDirectory) && metadata.memberDirectory.version === 1 &&
        Object.keys(metadata.memberDirectory).length === 1 && historyPagination) {
        memberDirectory = { version: 1 };
    }
    let attachmentLimits: ReturnType<typeof parseAttachmentLimits> | undefined;
    if (record(metadata) && "attachmentLimits" in metadata) {
        if (!messageAttachments) throw new Error("Unsupported attachment limits");
        attachmentLimits = parseAttachmentLimits(metadata.attachmentLimits);
    }
    let forumPagination: { version: 1; } | undefined;
    if (record(metadata) && "forumPagination" in metadata) {
        const capability = metadata.forumPagination;
        if (!record(capability) || capability.version !== 1 || Object.keys(capability).length !== 1 || !membership) {
            throw new Error("Unsupported forum pagination");
        }
        forumPagination = { version: 1 };
    }
    // Private threads bring public ones in text channels with them, and both need pages.
    const capable = (name: string) => record(metadata) && record(metadata[name]) && metadata[name].version === 1 && Object.keys(metadata[name]).length === 1;
    const privateThreads = !!memberDirectory && !!forumPagination && capable("privateThreads");
    // An unknown version hides the invite screens. The rest still works.
    let invites: { version: 1; } | undefined;
    if (record(metadata) && record(metadata.invites) && metadata.invites.version === 1 &&
        Object.keys(metadata.invites).length === 1 && membership) {
        invites = { version: 1 };
    }
    let readState: { version: 1; } | undefined;
    if (record(metadata) && record(metadata.readState) && metadata.readState.version === 1 &&
        Object.keys(metadata.readState).length === 1 && membership) {
        readState = { version: 1 };
    }
    let unreadNotices: { version: 1; } | undefined;
    if (readState && record(metadata) && record(metadata.unreadNotices) && metadata.unreadNotices.version === 1 &&
        Object.keys(metadata.unreadNotices).length === 1) {
        unreadNotices = { version: 1 };
    }
    // Whoever reads which messages mention them can also be told how many are unread.
    const memberMentions = !!memberMessageActions && !!memberDirectory && record(metadata) && record(metadata.memberMentions) &&
        metadata.memberMentions.version === 1 && Object.keys(metadata.memberMentions).length === 1;
    const memberMentionCounts = memberMentions && !!readState && record(metadata.memberMentionCounts) &&
        metadata.memberMentionCounts.version === 1 && Object.keys(metadata.memberMentionCounts).length === 1;
    // Emoji are drawn in place of their text, as names are.
    const expressions = memberMentions ? parseExpressions(metadata) : undefined;
    // Its channels are those of the member directory.
    const onboarding = memberDirectory ? parseOnboardingCapability(metadata) : undefined;
    // A message only names its stickers. Their list says the rest.
    const memberMessageStickers = !!expressions?.stickers && capable("memberMessageStickers");
    let memberTyping: { version: 1; } | undefined;
    if (record(metadata) && record(metadata.memberTyping) && metadata.memberTyping.version === 1 &&
        Object.keys(metadata.memberTyping).length === 1 && membership) {
        memberTyping = { version: 1 };
    }
    return {
        domain, origin, id, name, ...branding && { branding }, ...membership && { membership }, ...signIn && { signIn }, ...guildSnapshot && { guildSnapshot },
        ...communityIcon && { communityIcon },
        ...aliases.length > 1 && { aliases },
        ...messageActions && { messageActions }, ...liveDelivery && { liveDelivery },
        ...historyPagination && { historyPagination }, ...messageAttachments && { messageAttachments },
        ...memberMessageActions && { memberMessageActions }, ...forumPagination && { forumPagination },
        ...memberMessageActions && record(metadata) && record(metadata.memberPins) && metadata.memberPins.version === 1 &&
            Object.keys(metadata.memberPins).length === 1 && { memberPins: { version: 1 as const } },
        ...memberMessageActions && record(metadata) && record(metadata.memberPolls) && metadata.memberPolls.version === 1 &&
            Object.keys(metadata.memberPolls).length === 1 && { memberPolls: { version: 1 as const } },
        ...memberMessageActions && capable("linkPreviews") && { linkPreviews: { version: 1 as const } },
        ...privateThreads && { privateThreads: { version: 1 as const } },
        ...privateThreads && memberMessageActions && capable("messageThreads") && { messageThreads: { version: 1 as const } },
        ...privateThreads && capable("threadRights") && { threadRights: { version: 1 as const } },
        ...privateThreads && capable("threadAutoArchive") && { threadAutoArchive: { version: 1 as const } },
        ...privateThreads && capable("privateThreadNotices") && { privateThreadNotices: { version: 1 as const } },
        // Names come only with the member directory.
        ...memberMentions && { memberMentions: { version: 1 as const } }, ...memberMentionCounts && { memberMentionCounts: { version: 1 as const } },
        ...memberMessageReactions && { memberMessageReactions }, ...expressions && { expressions }, ...onboarding && { onboarding },
        ...memberMessageStickers && { memberMessageStickers: { version: 1 as const } },
        ...invites && { invites },
        ...membership && record(metadata) && record(metadata.memberSearch) && metadata.memberSearch.version === 1 &&
            Object.keys(metadata.memberSearch).length === 1 && { memberSearch: { version: 1 as const } },
        ...readState && { readState }, ...unreadNotices && { unreadNotices }, ...memberTyping && { memberTyping },
        ...autoModeration && { autoModeration }, ...auditLog && { auditLog }, ...memberDirectory && { memberDirectory }, ...voiceChat && { voiceChat }, ...voiceChatV2 && { voiceChatV2 }, ...memberDirectory && stageChannels && { stageChannels },
        ...memberDirectory && record(metadata) && record(metadata.memberRoles) && metadata.memberRoles.version === 1 && Object.keys(metadata.memberRoles).length === 1 && { memberRoles: { version: 1 as const } },
        ...attachmentLimits && { attachmentLimits }
    };
}
