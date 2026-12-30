import { type Profile, profileOf } from "./memberProfile";
import { record } from "./validation";

export type WireFormat = "icp1-unbound" | "icp1-bound" | "icp2";
export type ParsedProof = { format: WireFormat; discordId?: string; };

// `issuer` is the pinned sign-in service, if the route has one.
type Destination = { origin: string; id: string; issuer?: string; };

const maxProof = 2048;
const maxOffer = 1029;
const maxLifetime = 120_000;
const unboundClaims = ["iss", "aud", "community_id", "sub", "jti", "iat", "exp", "intent"];
const boundClaims = ["iss", "aud", "community_id", "discord_id", "sub", "jti", "iat", "exp", "intent"];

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

function sameKeys(actual: string[], expected: string[]): boolean {
    return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

// Proof signatures are verified by the gateway. The client still enforces the
// exact prefix, claim order and canonical encoding before forwarding a proof.
// `icp1` has two exact layouts: eight claims is pre-#165 unbound and nine
// claims is the #165-era bound format. Only the latter and `icp2` carry a
// canonical Discord ID.
export function parseProof(value: unknown, memberId: string, destination: Destination): ParsedProof {
    if (typeof value !== "string" || value.length > maxProof) throw new Error("Invalid proof");
    const parts = value.split(".");
    if (parts.length !== 3) throw new Error("Invalid proof");
    const [prefix, payload, signature] = parts;
    if (prefix !== "icp1" && prefix !== "icp2") throw new Error("Invalid proof version");
    decode(signature, 64);
    const claims = json(decode(payload));
    if (!record(claims)) throw new Error("Invalid proof claims");
    const actual = Object.keys(claims);
    let format: WireFormat;
    if (prefix === "icp1") {
        if (sameKeys(actual, unboundClaims)) format = "icp1-unbound";
        else if (sameKeys(actual, boundClaims)) format = "icp1-bound";
        else throw new Error("Invalid proof claims");
    } else {
        if (!sameKeys(actual, boundClaims)) throw new Error("Invalid proof claims");
        format = "icp2";
    }
    if (!memberId.startsWith("m_")) throw new Error("Invalid proof target");
    opaque(memberId.slice(2), 32);
    const issuer = httpsOrigin(claims.iss);
    if (destination.issuer !== undefined && issuer !== destination.issuer) throw new Error("Invalid proof issuer");
    if (claims.aud !== destination.origin || claims.community_id !== destination.id || claims.sub !== memberId) {
        throw new Error("Invalid proof target");
    }
    const id = format === "icp1-unbound" ? undefined : discordId(claims.discord_id);
    token(claims.jti);
    lifetime(claims.iat, claims.exp);
    if (claims.intent !== "join") throw new Error("Invalid proof intent");
    return id === undefined ? { format } : { format, discordId: id };
}

const profileClaims = ["iss", "aud", "community_id", "discord_id", "sub", "jti", "username", "global_name", "avatar"];

// The sign-in service's second statement, beside a proof that `parseProof` has
// accepted. The gateway verifies its signature. Here it must be about the same
// person and proof. Anything else is not sent on, and the sign-in goes on.
export function parseStatement(value: unknown, proof: string): Profile | undefined {
    try {
        if (typeof value !== "string" || value.length > maxProof) return;
        const [prefix, payload, signature, ...rest] = value.split(".");
        if (prefix !== "ipr1" || rest.length) return;
        decode(signature, 64);
        const claims = json(decode(payload));
        const proven = json(decode(proof.split(".")[1]));
        if (!record(claims) || !record(proven) || !sameKeys(Object.keys(claims), profileClaims) ||
            profileClaims.slice(0, 6).some(key => claims[key] !== proven[key])) return;
        const profile = profileOf(claims);
        // A value that does not fit would make the gateway drop all of it.
        if (profileClaims.slice(6).some(key => claims[key] !== null && !Object.hasOwn(profile, key))) return;
        return profile;
    } catch {
        return;
    }
}

// Offer MACs are verified by the gateway. The client still enforces the exact
// proof-selected format, array layout, canonical encoding and offer lifetime
// so a malformed, downgraded or cross-version offer cannot reach the join
// route. `ica1` is five elements for unbound legacy and six for #165-era bound;
// `ica2` is six elements for canonical `icp2`.
export function parseOffer(value: unknown, memberId: string, revision: number, expectedFormat: WireFormat,
    expectedDiscordId?: string): WireFormat {
    if (typeof value !== "string" || value.length > maxOffer) throw new Error("Invalid offer");
    const parts = value.split(".");
    if (parts.length !== 3) throw new Error("Invalid offer");
    const [prefix, payload, mac] = parts;
    if (prefix !== "ica1" && prefix !== "ica2") throw new Error("Invalid offer version");
    decode(mac, 32);
    const fields = json(decode(payload));
    if (!Array.isArray(fields)) throw new Error("Invalid offer fields");
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("Invalid offer revision");
    if (!memberId.startsWith("m_")) throw new Error("Invalid offer target");
    opaque(memberId.slice(2), 32);
    let format: WireFormat;
    if (prefix === "ica1") {
        if (fields.length === 5) format = "icp1-unbound";
        else if (fields.length === 6) format = "icp1-bound";
        else throw new Error("Invalid offer fields");
    } else {
        if (fields.length !== 6) throw new Error("Invalid offer fields");
        format = "icp2";
    }
    if (format !== expectedFormat) throw new Error("Invalid offer version");
    if (format === "icp1-unbound") {
        if (expectedDiscordId !== undefined) throw new Error("Invalid offer fields");
        const [member, jti, issued, expires, offeredRevision] = fields;
        if (member !== memberId || offeredRevision !== revision) throw new Error("Invalid offer target");
        token(jti);
        lifetime(issued, expires);
    } else {
        const [member, id, jti, issued, expires, offeredRevision] = fields;
        if (member !== memberId || offeredRevision !== revision) throw new Error("Invalid offer target");
        if (expectedDiscordId === undefined || discordId(id) !== discordId(expectedDiscordId)) {
            throw new Error("Invalid offer identity");
        }
        token(jti);
        lifetime(issued, expires);
    }
    return format;
}
