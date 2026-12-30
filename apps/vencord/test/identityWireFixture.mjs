import { createHash } from "node:crypto";

const base64url = bytes => Buffer.from(bytes).toString("base64url");

const formats = Object.freeze({
    "icp1-unbound": Object.freeze({ proofPrefix: "icp1", offerPrefix: "ica1", bound: false }),
    "icp1-bound": Object.freeze({ proofPrefix: "icp1", offerPrefix: "ica1", bound: true }),
    "icp2": Object.freeze({ proofPrefix: "icp2", offerPrefix: "ica2", bound: true })
});

export const wireFormats = Object.freeze(Object.keys(formats));

export function formatSpec(format = "icp2") {
    const spec = formats[format];
    if (!spec) throw new Error("Unknown wire format " + format);
    return spec;
}

export function defaultDiscordId(member) {
    const value = BigInt("0x" + createHash("sha256").update(member).digest("hex").slice(0, 16)) + 1n;
    return value.toString();
}

export function encodeProof(prefix, claims, signature = Buffer.alloc(64, 0x5a)) {
    const payload = base64url(Buffer.from(JSON.stringify(claims)));
    return { prefix, payload, signature: base64url(signature), proof: prefix + "." + payload + "." + base64url(signature) };
}

export function makeProof({ member, format = "icp2", discordId = defaultDiscordId(member), jti = base64url(Buffer.alloc(32, 1)),
    issued = Date.now() - 1000, expires = issued + 60_000, intent = "join" } = {}) {
    const { proofPrefix, bound } = formatSpec(format);
    const entries = [
        ["iss", "https://id.intercord.test"],
        ["aud", "https://intercord.test"],
        ["community_id", "retro"],
        ...bound ? [["discord_id", discordId]] : [],
        ["sub", member],
        ["jti", jti],
        ["iat", issued],
        ["exp", expires],
        ["intent", intent]
    ];
    const claims = Object.fromEntries(entries);
    return { ...encodeProof(proofPrefix, claims), claims, format, jti, issued, expires, discordId: bound ? discordId : undefined };
}

export function encodeOffer(prefix, fields, mac = Buffer.alloc(32, 0x5a)) {
    const payload = base64url(Buffer.from(JSON.stringify(fields)));
    return { prefix, payload, mac: base64url(mac), offer: prefix + "." + payload + "." + base64url(mac) };
}

export function makeOffer({ member, format = "icp2", discordId = defaultDiscordId(member), jti = base64url(Buffer.alloc(32, 1)),
    issued = Date.now() - 1000, expires = issued + 60_000, revision = 0 } = {}) {
    const { offerPrefix, bound } = formatSpec(format);
    const fields = bound
        ? [member, discordId, jti, issued, expires, revision]
        : [member, jti, issued, expires, revision];
    return { ...encodeOffer(offerPrefix, fields), fields, format, revision, discordId: bound ? discordId : undefined };
}

// The sign-in service's profile statement about the person of these proof claims.
export function makeStatement(claims, fields = {}) {
    const { iss, aud, community_id, discord_id, sub, jti } = claims;
    return encodeProof("ipr1", {
        iss, aud, community_id, discord_id, sub, jti,
        username: "ann.smith", global_name: "Ann", avatar: "0123456789abcdef0123456789abcdef", ...fields
    }).proof;
}
