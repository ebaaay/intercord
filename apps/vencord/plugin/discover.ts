import { parseAddress, parseDiscovery, parseMetadata } from "./protocol";
import { parseSnapshotMetadata } from "./snapshot";
import { record } from "./validation";

type GetJson = (hostname: string, path: string) => Promise<unknown>;

export async function resolveCommunity(address: string, getJson: GetJson) {
    const { domain, slug } = parseAddress(address);
    const discovery = await getJson(domain, "/.well-known/communities");
    const { origin, communityId: id } = parseDiscovery(discovery, slug);
    const metadata = await getJson(new URL(origin).hostname, `/v1/communities/${id}`);
    const name = parseMetadata(metadata, id);
    const guildSnapshot = parseSnapshotMetadata(metadata);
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
    return {
        domain, origin, id, name, ...guildSnapshot && { guildSnapshot },
        ...messageActions && { messageActions }, ...liveDelivery && { liveDelivery }
    };
}
