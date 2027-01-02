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

// As it is saved and shown. Empty if it is no address. Look-alike letters show as "xn--".
export function canonicalAddress(input: string) {
    try {
        const { domain, slug } = parseAddress(input.trim());
        return slug ? `${domain}/${slug}` : domain;
    } catch {
        return "";
    }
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

// Which community names, descriptions and icon addresses may be saved or shown.
// The worker and the gateway apply the same rules, and the vectors in
// packages/protocol/community-text-vectors.json test all three.
export const MAX_NAME = 100;
export const MAX_DESCRIPTION = 160;

const refused = /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u;
// These show nothing and have no use in a name.
const hidden = /[\u{ad}\u{115f}\u{1160}\u{200b}\u{2060}-\u{206f}\u{3164}\u{feff}\u{ffa0}\u{fff0}-\u{fffb}\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}]/u;
// These need a visible character beside them, as in emoji and some scripts.
const beside = /\u{34f}|\u{200d}|[\p{Z}\u{17b4}\u{17b5}\u{180b}-\u{180f}\u{200c}\u{2800}]|[\u{fe00}-\u{fe0f}]/u;

export type TextProblem = "empty" | "spaces" | "long" | "characters";

export function visible(value: string) {
    return Array.from(value).some(char => !refused.test(char) && !hidden.test(char) && !beside.test(char));
}

// What stops a new value from being saved. The limit counts UTF-16 code units.
export function textProblem(value: string, max: number): TextProblem | undefined {
    if (refused.test(value) || hidden.test(value)) return "characters";
    if (!visible(value)) return "empty";
    if (value !== value.trim()) return "spaces";
    if (value.length > max) return "long";
    return undefined;
}

// Whether a value from a host can be shown. An operator may have written it, so
// this is less strict than textProblem.
export function showable(value: unknown, max: number): value is string {
    return typeof value === "string" && Array.from(value.trim()).length <= max && !refused.test(value) && visible(value);
}

export function parseMetadata(doc: unknown, id: string) {
    if (!record(doc) || doc.id !== id || typeof doc.name !== "string" || refused.test(doc.name)) {
        throw new Error("Invalid community metadata");
    }
    if (!showable(doc.name, MAX_NAME)) throw new Error("Invalid community name");
    return doc.name.trim();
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

export interface VoiceChatV2Capability {
    version: 2;
    transport: "sfu";
    encryption: "dtls-srtp";
    camera: true;
    screen: true;
}

/** Cameras and screens, beside the first version. Any other form means sound only. */
export function parseVoiceChatV2Capability(doc: unknown): VoiceChatV2Capability | undefined {
    if (!parseVoiceChatCapability(doc) || !record(doc)) return undefined;
    const capability = doc.voiceChatV2;
    if (!record(capability) || Object.keys(capability).length !== 5 ||
        capability.version !== 2 || capability.transport !== "sfu" ||
        capability.encryption !== "dtls-srtp" || capability.camera !== true || capability.screen !== true) return undefined;
    return { version: 2, transport: "sfu", encryption: "dtls-srtp", camera: true, screen: true };
}

/** Stages are beside voice calls, and their requests need the number that the host has on Discord's routes. */
export function parseStageChannels(doc: unknown): { version: 1; guildId: string; } | undefined {
    if (!record(doc) || !record(doc.stageChannels) || !record(doc.memberDiscordApi)) return undefined;
    const { guildId, version } = doc.memberDiscordApi;
    if (doc.stageChannels.version !== 1 || Object.keys(doc.stageChannels).length !== 1 || version !== 1 ||
        typeof guildId !== "string" || !/^[1-9][0-9]{0,19}$/.test(guildId)) return undefined;
    return { version: 1, guildId };
}

export interface MembershipCapability { version: 1; direct: boolean; }

export function parseMembership(doc: unknown): MembershipCapability | undefined {
    if (!record(doc) || !("membership" in doc)) return undefined;
    const capability = doc.membership;
    if (!record(capability) || capability.version !== 1 || typeof capability.direct !== "boolean" ||
        Object.keys(capability).length !== 2) throw new Error("Unsupported membership");
    return { version: 1, direct: capability.direct };
}

// The sign-in service whose proofs the host accepts. Hosts from before it was
// added omit it. A later form counts as unknown, so the person is told that
// they can't sign in here instead of that the community is broken.
export function parseSignIn(doc: unknown): { version: 1; issuer: string; } | undefined {
    if (!record(doc) || !("signIn" in doc)) return undefined;
    const service = doc.signIn;
    if (!record(service) || !Number.isSafeInteger(service.version)) throw new Error("Unsupported sign-in service");
    if (service.version !== 1) return undefined;
    if (Object.keys(service).length !== 2) throw new Error("Unsupported sign-in service");
    return { version: 1, issuer: httpsOrigin(service.issuer) };
}

export const iconHash = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{32}$/.test(value);

export function parseCommunityIcon(doc: unknown): { version: 1; hash: string | null; change: boolean; } | undefined {
    if (!record(doc) || !record(doc.communityIcon)) return;
    const { version, hash, change } = doc.communityIcon;
    if (version === 1 && (hash === null || iconHash(hash)) && typeof change === "boolean") return { version, hash, change };
}

export interface CommunityBranding { version: 1; description?: string; }

// The community works without a description. Refusing the document over it would
// sign every member out, so a bad one is left out. An operator may also name a
// picture address here. It is dropped: loading it would show who reads it.
export function parseBranding(doc: unknown): CommunityBranding | undefined {
    if (!record(doc) || !("branding" in doc)) return undefined;
    const { branding } = doc;
    if (!record(branding) || branding.version !== 1) return undefined;
    const { description } = branding;
    return {
        version: 1,
        ...showable(description, MAX_DESCRIPTION) && { description: description.trim() }
    };
}
