import { parseAttachmentLimits } from "./attachment";
import { parseAddress, parseBranding, parseDiscovery, parseMembership, parseMetadata, parseSignIn, parseVoiceChatCapability } from "./protocol";
import { parseSnapshotMetadata } from "./snapshot";
import { record } from "./validation";

type GetJson = (hostname: string, path: string) => Promise<unknown>;

function versionOne(capability: unknown): { version: 1; } | undefined {
    return record(capability) && capability.version === 1 && Object.keys(capability).length === 1 ? { version: 1 } : undefined;
}

export async function resolveCommunity(address: string, getJson: GetJson) {
    const { domain, slug } = parseAddress(address);
    const discovery = await getJson(domain, "/.well-known/communities");
    const { origin, communityId: id } = parseDiscovery(discovery, slug);
    const communities = record(discovery) && record(discovery.communities) ? discovery.communities : undefined;
    const aliases = communities
        ? Object.keys(communities).filter(key => communities[key] === id).map(key => domain + "/" + key)
        : [];
    if (record(discovery) && typeof discovery.default === "string" && aliases.includes(domain + "/" + discovery.default)) aliases.push(domain);
    const metadata = await getJson(new URL(origin).hostname, `/v1/communities/${id}`);
    const name = parseMetadata(metadata, id);
    const branding = parseBranding(metadata);
    const guildSnapshot = parseSnapshotMetadata(metadata);
    const voiceChat = parseVoiceChatCapability(metadata);
    let messageActions: { version: 1; } | undefined;
    if (record(metadata) && "messageActions" in metadata) {
        if (!record(metadata.messageActions) || metadata.messageActions.version !== 1) {
            throw new Error("Unsupported message actions");
        }
        messageActions = { version: 1 };
    }
    let liveDelivery: { version: 1; } | undefined;
    if (record(metadata) && "liveDelivery" in metadata) {
        if (!record(metadata.liveDelivery) || metadata.liveDelivery.version !== 1) throw new Error("Unsupported live delivery");
        liveDelivery = { version: 1 };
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
    // A version that this client does not know means no read state from the host.
    // Failing instead would sign every member out.
    const readState = membership && record(metadata) ? versionOne(metadata.readState) : undefined;
    let invites: { version: 1; } | undefined;
    if (record(metadata) && record(metadata.invites) && metadata.invites.version === 1 &&
        Object.keys(metadata.invites).length === 1 && membership) invites = { version: 1 };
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
    return {
        domain, origin, id, name, ...aliases.length > 1 && { aliases }, ...branding && { branding }, ...membership && { membership }, ...signIn && { signIn }, ...guildSnapshot && { guildSnapshot },
        ...messageActions && { messageActions }, ...liveDelivery && { liveDelivery },
        ...memberMessageActions && { memberMessageActions },
        ...historyPagination && { historyPagination }, ...messageAttachments && { messageAttachments },
        ...forumPagination && { forumPagination },
        ...invites && { invites },
        ...memberDirectory && { memberDirectory }, ...voiceChat && { voiceChat },
        ...readState && { readState },
        ...attachmentLimits && { attachmentLimits }
    };
}
