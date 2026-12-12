import { parseAddress, parseDiscovery, parseMetadata } from "./protocol.ts";

type GetJson = (hostname: string, path: string) => Promise<unknown>;

export async function resolveCommunity(address: string, getJson: GetJson) {
    const { domain, slug } = parseAddress(address);
    const discovery = await getJson(domain, "/.well-known/communities");
    const { origin, communityId: id } = parseDiscovery(discovery, slug);
    const metadata = await getJson(new URL(origin).hostname, `/v1/communities/${id}`);
    return { domain, origin, id, name: parseMetadata(metadata, id) };
}
