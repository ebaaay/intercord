import { constants, createPublicKey, verify } from "node:crypto";
import { types } from "node:util";

const assertionHeader = "cf-access-jwt-assertion";
const hour = 3600;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function exactFields(object, names) {
    return object && typeof object === "object" && !Array.isArray(object) &&
        Reflect.ownKeys(object).length === names.length && names.every(name => Object.hasOwn(object, name));
}

function tag(value) {
    return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function unixSecond(value) {
    return Number.isSafeInteger(value) && value > 0 && value < 10_000_000_000;
}

function bytes(encoded) {
    const raw = Buffer.from(encoded, "base64url");
    if (!raw.length || raw.toString("base64url") !== encoded) throw new Error("Invalid encoding");
    return raw;
}

function parseObject(encoded) {
    const text = decoder.decode(bytes(encoded));
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid object");

    // Count top-level fields in valid JSON before trusting JSON.parse's last
    // value for a duplicate name. Nested custom claims never inform the result.
    let depth = 0, fields = 0;
    for (const ch of text.replace(/"(?:[^"\\]|\\.)*"/g, "")) {
        if (ch === "{" || ch === "[") depth++;
        if (ch === "}" || ch === "]") depth--;
        if (ch === ":" && depth === 1) fields++;
        if (depth > 8) throw new Error("Too deeply nested");
    }
    if (fields !== Object.keys(value).length) throw new Error("Duplicate field");
    return Object.setPrototypeOf(value, null);
}

// Import a snapshot of the current and optionally previous public signing key.
// A request can select a kid, never an algorithm, key or discovery URL.
function keyring(keys) {
    if (!Array.isArray(keys) || !keys.length || keys.length > 2) throw new Error("Invalid key set");
    const ring = new Map();
    for (const key of keys) {
        if (!exactFields(key, ["kid", "kty", "alg", "use", "n", "e"])) throw new Error("Invalid key");
        const { kid, kty, alg, use, n, e } = key;
        if (!tag(kid) || ring.has(kid) || kty !== "RSA" || alg !== "RS256" || use !== "sig" ||
            e !== "AQAB" || typeof n !== "string" || n.length > 683) throw new Error("Invalid key");
        const modulus = bytes(n);
        if (![256, 384, 512].includes(modulus.length) || modulus[0] < 128 || modulus.at(-1) % 2 !== 1) {
            throw new Error("Invalid modulus");
        }
        ring.set(kid, createPublicKey({ key: { kty, n, e }, format: "jwk" }));
    }
    return ring;
}

function verifiedClaims(token, ring) {
    if (typeof token !== "string" || token.length > 8192) return;
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0].length > 512 || parts[2].length > 683) return;
    const [head, body, signature] = parts;
    const jose = parseObject(head);
    // RFC 7519 §5.1 and RFC 7515 §4.1.9: generic typ is optional; accept
    // only the two ASCII JWT media type spellings, never a different profile.
    // The signed application claims below, not this hint, establish intent.
    const shape = Object.hasOwn(jose, "typ")
        ? exactFields(jose, ["alg", "typ", "kid"]) && typeof jose.typ === "string" &&
            /^(?:application\/)?jwt$/i.test(jose.typ)
        : exactFields(jose, ["alg", "kid"]);
    if (!shape || jose.alg !== "RS256") return;
    const key = ring.get(jose.kid);
    if (!key) return;
    const pinned = { key, padding: constants.RSA_PKCS1_PADDING };
    if (verify("sha256", Buffer.from(head + "." + body), pinned, bytes(signature))) return parseObject(body);
}

function build(options) {
    if (!exactFields(options, ["issuer", "audience", "keys", "keysExpireAt", "nowSeconds"])) throw new Error("Invalid fields");
    const { issuer, audience, keys, keysExpireAt, nowSeconds } = options;
    if (typeof issuer !== "string" || !/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/.test(issuer) ||
        !tag(audience) || !unixSecond(keysExpireAt) || typeof nowSeconds !== "function") throw new Error("Invalid pins");
    const ring = keyring(keys);
    function readClock() {
        const value = nowSeconds();
        // A mistaken async clock is invalid, including a rejected promise.
        if (types.isPromise(value)) value.catch(() => {});
        return value;
    }
    let last = readClock();
    if (!unixSecond(last) || keysExpireAt <= last || keysExpireAt - last > hour) throw new Error("Invalid deadline");

    // The clock is absolute Unix seconds, not the canary's relative milliseconds.
    // An observed rollback, failure or expiry retires this snapshot permanently.
    function time() {
        if (last === Infinity) return;
        const previous = last;
        last = Infinity;
        const now = readClock();
        if (!unixSecond(now) || now < previous || now >= keysExpireAt) return;
        last = now;
        return now;
    }

    return function accepts(headersDistinct) {
        try {
            if (!Object.hasOwn(headersDistinct, assertionHeader) ||
                Object.keys(headersDistinct).some(name => name !== name.toLowerCase())) return false;
            const values = headersDistinct[assertionHeader];
            if (!Array.isArray(values) || values.length !== 1) return false;
            const claims = verifiedClaims(values[0], ring);
            if (!claims) return false;
            const { iss, aud, type, sub, iat, nbf, exp } = claims;
            const now = time();
            return now !== undefined && iss === issuer && Array.isArray(aud) && aud.length === 1 && aud[0] === audience &&
                type === "app" && !Object.hasOwn(claims, "common_name") && typeof sub === "string" && /^[!-~]{1,128}$/.test(sub) &&
                unixSecond(iat) && unixSecond(nbf) && unixSecond(exp) &&
                iat <= now && nbf <= now && now < exp && exp - iat <= hour;
        } catch {
            return false;
        }
    };
}

// Offline, unmounted Access application-token check. Only a boolean leaves
// the boundary. No network, cookie fallback or logs. See ../access-verifier.md.
export function createAccessVerifier(options) {
    try {
        return build(options);
    } catch {
        throw new Error("Invalid Access verifier configuration");
    }
}
