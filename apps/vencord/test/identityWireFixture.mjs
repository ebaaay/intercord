import { createHash } from "node:crypto";

const base64url = bytes => Buffer.from(bytes).toString("base64url");

export function defaultDiscordId(member) {
    const value = BigInt("0x" + createHash("sha256").update(member).digest("hex").slice(0, 16)) + 1n;
    return value.toString();
}

export function encodeProof(prefix, claims, signature = Buffer.alloc(64, 0x5a)) {
    const payload = base64url(Buffer.from(JSON.stringify(claims)));
    return { prefix, payload, signature: base64url(signature), proof: prefix + "." + payload + "." + base64url(signature) };
}

export function makeProof({ member, version = 2, discordId = defaultDiscordId(member), jti = base64url(Buffer.alloc(32, 1)),
    issued = Date.now() - 1000, expires = issued + 60_000, intent = "join" } = {}) {
    const entries = [
        ["iss", "https://id.intercord.test"],
        ["aud", "https://intercord.test"],
        ["community_id", "retro"],
        ...version === 2 ? [["discord_id", discordId]] : [],
        ["sub", member],
        ["jti", jti],
        ["iat", issued],
        ["exp", expires],
        ["intent", intent]
    ];
    const claims = Object.fromEntries(entries);
    return { ...encodeProof("icp" + version, claims), claims, version, jti, issued, expires, discordId };
}

export function encodeOffer(prefix, fields, mac = Buffer.alloc(32, 0x5a)) {
    const payload = base64url(Buffer.from(JSON.stringify(fields)));
    return { prefix, payload, mac: base64url(mac), offer: prefix + "." + payload + "." + base64url(mac) };
}

export function makeOffer({ member, version = 2, discordId = defaultDiscordId(member), jti = base64url(Buffer.alloc(32, 1)),
    issued = Date.now() - 1000, expires = issued + 60_000, revision = 0 } = {}) {
    const fields = version === 1
        ? [member, jti, issued, expires, revision]
        : [member, discordId, jti, issued, expires, revision];
    return { ...encodeOffer("ica" + version, fields), fields, version, revision };
}
