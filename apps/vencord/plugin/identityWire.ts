import { record } from "./validation";

export type WireVersion = 1 | 2;
export type ParsedProof = { version: WireVersion; discordId?: string; };

type Destination = { origin: string; id: string; };

const maxProof = 2048;
const maxOffer = 1029;
const maxLifetime = 120_000;

function decode(value: unknown, size?: number): Buffer {
    if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid opaque value");
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value || size !== undefined && bytes.length !== size) {
        throw new Error("Invalid opaque value");
    }
    return bytes;
}

function json(bytes: Buffer): unknown {
    let text: string;
    try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
        throw new Error("Invalid UTF-8");
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new Error("Invalid JSON");
    }
    if (JSON.stringify(parsed) !== text) throw new Error("Non-canonical JSON");
    return parsed;
}

function token(value: unknown): string {
    if (typeof value !== "string") throw new Error("Invalid token");
    decode(value, 32);
    return value;
}

export function opaque(value: unknown, size: number): string {
    if (typeof value !== "string") throw new Error("Invalid opaque value");
    decode(value, size);
    return value;
}

function discordId(value: unknown): string {
    if (typeof value !== "string" || !/^[1-9][0-9]{0,19}$/.test(value) || BigInt(value) >= 1n << 64n) {
        throw new Error("Invalid Discord ID");
    }
    return value;
}

function httpsOrigin(value: unknown): string {
    if (typeof value !== "string" || value.length > 260 || !value.startsWith("https://")) {
        throw new Error("Invalid issuer");
    }
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw new Error("Invalid issuer");
    }
    if (url.protocol !== "https:" || url.origin !== value || url.pathname !== "/" ||
        url.search || url.hash || url.username || url.password) {
        throw new Error("Invalid issuer");
    }
    return value;
}

function validTime(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function lifetime(issued: unknown, expires: unknown) {
    if (!validTime(issued) || !validTime(expires) || expires <= issued || expires - issued > maxLifetime) {
        throw new Error("Invalid lifetime");
    }
}

// Proof signatures are verified by the gateway. The client still enforces the
// exact versioned shape and canonical encoding before forwarding a proof.
export function parseProof(value: unknown, memberId: string, destination: Destination): ParsedProof {
    if (typeof value !== "string" || value.length > maxProof) throw new Error("Invalid proof");
    const parts = value.split(".");
    if (parts.length !== 3) throw new Error("Invalid proof");
    const [prefix, payload, signature] = parts;
    const version = prefix === "icp1" ? 1 : prefix === "icp2" ? 2 : undefined;
    if (!version) throw new Error("Invalid proof version");
    decode(signature, 64);
    const claims = json(decode(payload));
    if (!record(claims)) throw new Error("Invalid proof claims");
    const keys = version === 1
        ? ["iss", "aud", "community_id", "sub", "jti", "iat", "exp", "intent"]
        : ["iss", "aud", "community_id", "discord_id", "sub", "jti", "iat", "exp", "intent"];
    const actual = Object.keys(claims);
    if (actual.length !== keys.length || actual.some((key, index) => key !== keys[index])) {
        throw new Error("Invalid proof claims");
    }
    if (!memberId.startsWith("m_")) throw new Error("Invalid proof target");
    opaque(memberId.slice(2), 32);
    httpsOrigin(claims.iss);
    if (claims.aud !== destination.origin || claims.community_id !== destination.id || claims.sub !== memberId) {
        throw new Error("Invalid proof target");
    }
    const id = version === 2 ? discordId(claims.discord_id) : undefined;
    token(claims.jti);
    lifetime(claims.iat, claims.exp);
    if (claims.intent !== "join") throw new Error("Invalid proof intent");
    return id === undefined ? { version } : { version, discordId: id };
}

// Offer MACs are verified by the gateway. The client enforces the selected
// proof version, exact array layout, canonical encoding and offer lifetime so
// a malformed or downgraded offer cannot reach the join route.
export function parseOffer(value: unknown, memberId: string, revision: number, expectedVersion: WireVersion,
    expectedDiscordId?: string): WireVersion {
    if (typeof value !== "string" || value.length > maxOffer) throw new Error("Invalid offer");
    const parts = value.split(".");
    if (parts.length !== 3) throw new Error("Invalid offer");
    const [prefix, payload, mac] = parts;
    const version = prefix === "ica1" ? 1 : prefix === "ica2" ? 2 : undefined;
    if (!version || version !== expectedVersion) throw new Error("Invalid offer version");
    decode(mac, 32);
    const fields = json(decode(payload));
    if (!Array.isArray(fields)) throw new Error("Invalid offer fields");
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("Invalid offer revision");
    if (!memberId.startsWith("m_")) throw new Error("Invalid offer target");
    opaque(memberId.slice(2), 32);
    if (version === 1) {
        if (expectedDiscordId !== undefined || fields.length !== 5) throw new Error("Invalid offer fields");
        const [member, jti, issued, expires, offeredRevision] = fields;
        if (member !== memberId || offeredRevision !== revision) throw new Error("Invalid offer target");
        token(jti);
        lifetime(issued, expires);
    } else {
        if (fields.length !== 6) throw new Error("Invalid offer fields");
        const [member, id, jti, issued, expires, offeredRevision] = fields;
        if (member !== memberId || offeredRevision !== revision) throw new Error("Invalid offer target");
        if (expectedDiscordId === undefined || discordId(id) !== discordId(expectedDiscordId)) {
            throw new Error("Invalid offer identity");
        }
        token(jti);
        lifetime(issued, expires);
    }
    return version;
}
