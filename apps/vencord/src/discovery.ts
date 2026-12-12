import type { DiscoveryV1 } from "@intercord/protocol";

// Pure selection after transport and schema validation. Never fetch a supplied URL here.
export function selectCommunity(doc: DiscoveryV1, slug = doc.default) {
    if (doc.version !== 1 || !/^[a-z0-9-]+$/.test(slug) ||
        !Object.hasOwn(doc.communities, slug)) {
        throw new Error("Unknown community or protocol version");
    }
    const url = new URL(doc.origin);
    if (url.protocol !== "https:" || url.origin !== doc.origin || url.port) {
        throw new Error("Expected a canonical HTTPS origin on port 443");
    }
    return { origin: url.origin, communityId: doc.communities[slug] };
}
