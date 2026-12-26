// Shared by the renderer and native process. Keep this module independent of Vencord.
const slugPattern = /^[a-z0-9-]{1,64}$/;
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
const labelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function domainName(host: string) {
    // Reject URL syntax before using the platform's IDNA and IPv4 normalization.
    if (!host || /[\s\p{Cc}\\/:@%?#\[\]]/u.test(host)) throw new Error("Invalid domain");
    const domain = new URL(`https://${host}`).hostname;
    if (domain.length > 253 || !domain.includes(".") || /^\d+\.\d+\.\d+\.\d+$/.test(domain)
        || !domain.split(".").every(label => labelPattern.test(label))) {
        throw new Error("Expected a DNS domain");
    }
    return domain;
}

// A canonical HTTPS origin on port 443, with nothing after the name.
export function httpsOrigin(value: unknown) {
    if (typeof value !== "string" || !value.startsWith("https://") || value !== `https://${domainName(value.slice(8))}`) {
        throw new Error("Expected a canonical HTTPS origin on port 443");
    }
    return value;
}

export function parseAddress(address: string) {
    const [host, slug, ...rest] = address.split("/");
    if (rest.length || (slug !== undefined && !slugPattern.test(slug))) throw new Error("Invalid community slug");
    return { domain: domainName(host), slug };
}

function record(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseDiscovery(doc: unknown, slug?: string) {
    if (!record(doc) || doc.version !== 1 || typeof doc.origin !== "string" ||
        typeof doc.default !== "string" || !record(doc.communities)) {
        throw new Error("Invalid discovery document or unsupported version");
    }
    const { origin, communities } = doc;
    httpsOrigin(origin);
    for (const [key, id] of Object.entries(communities)) {
        if (!slugPattern.test(key) || typeof id !== "string" || !idPattern.test(id)) {
            throw new Error("Invalid community entry");
        }
    }
    const selected = slug === undefined ? doc.default : slug;
    if (typeof selected !== "string" || !Object.hasOwn(communities, doc.default) || !Object.hasOwn(communities, selected)) {
        throw new Error("Unknown community");
    }
    return { origin, communityId: communities[selected] as string };
}

export function parseMetadata(doc: unknown, id: string) {
    if (!record(doc) || doc.id !== id || typeof doc.name !== "string" ||
        /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(doc.name)) {
        throw new Error("Invalid community metadata");
    }
    const name = doc.name.trim();
    if (!name || Array.from(name).length > 100) throw new Error("Invalid community name");
    return name;
}

export interface VoiceChatCapability {
    version: 1;
    transport: "sfu";
    encryption: "dtls-srtp";
    audioOnly: true;
}

// Voice is optional, so a form this client does not know means no voice here.
// Failing instead would end the whole visit and the member's session.
export function parseVoiceChatCapability(doc: unknown): VoiceChatCapability | undefined {
    if (!record(doc) || !("voiceChat" in doc)) return undefined;
    const capability = doc.voiceChat;
    if (!record(capability) || Object.keys(capability).length !== 4 ||
        capability.version !== 1 || capability.transport !== "sfu" ||
        capability.encryption !== "dtls-srtp" || capability.audioOnly !== true) return undefined;
    return { version: 1, transport: "sfu", encryption: "dtls-srtp", audioOnly: true };
}

export interface MembershipCapability { version: 1; direct: boolean; issuer?: string; }

// `issuer` is the sign-in service the host accepts proofs from. Hosts from
// before it was added omit it, and no public sign-in starts without it.
export function parseMembership(doc: unknown): MembershipCapability | undefined {
    if (!record(doc) || !("membership" in doc)) return undefined;
    const capability = doc.membership;
    if (!record(capability) || capability.version !== 1 || typeof capability.direct !== "boolean" ||
        Object.keys(capability).some(key => !["version", "direct", "issuer"].includes(key))) {
        throw new Error("Unsupported membership");
    }
    return {
        version: 1, direct: capability.direct,
        ..."issuer" in capability && { issuer: httpsOrigin(capability.issuer) }
    };
}

export interface CommunityBranding { version: 1; description?: string; icon?: string; }

export function parseBranding(doc: unknown): CommunityBranding | undefined {
    if (!record(doc) || !("branding" in doc)) return undefined;
    const branding = doc.branding;
    if (!record(branding) || branding.version !== 1 || Object.keys(branding).some(key => !["version", "description", "icon"].includes(key)) ||
        ("description" in branding && (typeof branding.description !== "string" || /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(branding.description) || Array.from(branding.description.trim()).length > 160)) ||
        ("icon" in branding && branding.icon !== null && typeof branding.icon !== "string")) throw new Error("Invalid community branding");
    const description = typeof branding.description === "string" ? branding.description.trim() : undefined;
    if ("description" in branding && !description) throw new Error("Invalid community branding");
    let icon: string | undefined;
    if (typeof branding.icon === "string") {
        try { const url = new URL(branding.icon); if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error(); icon = url.toString(); }
        catch { throw new Error("Invalid community branding"); }
    }
    return { version: 1, ...description && { description }, ...icon && { icon } };
}
