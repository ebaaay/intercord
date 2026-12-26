import { parseAttachmentLimits } from "./attachment";
import { parseAddress, parseBranding, parseDiscovery, parseMetadata, parseVoiceChatCapability } from "./protocol";
import { parseSnapshotMetadata } from "./snapshot";
import { record } from "./validation";

type GetJson = (hostname: string, path: string) => Promise<unknown>;

export async function resolveCommunity(address: string, getJson: GetJson) {
    const { domain, slug } = parseAddress(address);
    const discovery = await getJson(domain, "/.well-known/communities");
    const { origin, communityId: id } = parseDiscovery(discovery, slug);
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
    let membership: { version: 1; direct: boolean; } | undefined;
    if (record(metadata) && "membership" in metadata) {
        const capability = metadata.membership;
        if (!record(capability) || capability.version !== 1 || typeof capability.direct !== "boolean" ||
            Object.keys(capability).length !== 2 || guildSnapshot || messageActions || liveDelivery) {
            throw new Error("Unsupported membership");
        }
        membership = { version: 1, direct: capability.direct };
    }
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
    let attachmentLimits: ReturnType<typeof parseAttachmentLimits> | undefined;
    if (record(metadata) && "attachmentLimits" in metadata) {
        if (!messageAttachments) throw new Error("Unsupported attachment limits");
        attachmentLimits = parseAttachmentLimits(metadata.attachmentLimits);
    }
    return {
        domain, origin, id, name, ...branding && { branding }, ...membership && { membership }, ...guildSnapshot && { guildSnapshot },
        ...messageActions && { messageActions }, ...liveDelivery && { liveDelivery },
        ...historyPagination && { historyPagination }, ...messageAttachments && { messageAttachments },
        ...memberMessageActions && { memberMessageActions }, ...voiceChat && { voiceChat },
        ...attachmentLimits && { attachmentLimits }
    };
}
