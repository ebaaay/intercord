import * as oauth from "oauth4webapi";

import { profileOf } from "./profile.mjs";

// https://discord.com/.well-known/oauth-authorization-server
// Same S256/identify exchange as discordBroker, not the staging or fixture
// constructor. Only the ID service gets the profile. The access token stays here.
const provider = Object.freeze({
    issuer: "https://discord.com",
    authorization_endpoint: "https://discord.com/api/oauth2/authorize",
    token_endpoint: "https://discord.com/api/oauth2/token",
    revocation_endpoint: "https://discord.com/api/oauth2/token/revoke",
    authorization_response_iss_parameter_supported: true
});
const me = "https://discord.com/api/v10/users/@me";
export const callbackPath = "/oauth/discord/callback";
export const authorize = provider.authorization_endpoint;
const limit = 65_536;
const denied = () => { throw new Error("Authorization unavailable"); };

function uniqueObject(bytes) {
    const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const object = JSON.parse(source);
    if (!object || typeof object !== "object" || Array.isArray(object)) denied();
    // Check for repeated fields before relying on JSON.parse's last value.
    let depth = 0, fields = 0;
    for (const ch of source.replace(/"(?:[^"\\]|\\.)*"/g, "")) {
        if (ch === "{" || ch === "[") depth++;
        if (ch === "}" || ch === "]") depth--;
        if (ch === ":" && depth === 1) fields++;
        if (depth > 8) denied();
    }
    if (fields !== Object.keys(object).length) denied();
    return object;
}

// Find a token to revoke even in a grant that fails the checks below. Either
// token is enough: Discord revokes both, whichever one it is sent.
function issuedToken(bytes) {
    try {
        const grant = JSON.parse(new TextDecoder().decode(bytes));
        const hint = ["access_token", "refresh_token"].find(name =>
            typeof grant[name] === "string" && /^[!-~]{1,4096}$/.test(grant[name]));
        return hint && { value: grant[hint], hint };
    } catch {
        return undefined;
    }
}

// No redirect, cookie, caller-selected endpoint, token refresh or client secret.
// Keep the timeout active through the body, including a compressed response.
async function exchange(url, init, { signal, clientId, redirectUri, slot, timeout = 10_000 }) {
    const { method, body } = init;
    const granting = url === provider.token_endpoint, revoking = url === provider.revocation_endpoint;
    const headers = {
        accept: "application/json",
        "user-agent": "DiscordBot (https://github.com/ebaaay/intercord, 1.0) Intercord-ID"
    };
    if (init.redirect !== "manual") denied();
    if (granting && method === "POST") {
        if (init.headers.authorization || !(body instanceof URLSearchParams) || body.size !== 5 ||
            body.get("grant_type") !== "authorization_code" || body.get("client_id") !== clientId ||
            !body.get("code") || body.get("redirect_uri") !== redirectUri ||
            !/^[\w-]{43}$/.test(body.get("code_verifier") ?? "")) denied();
        headers["content-type"] = "application/x-www-form-urlencoded";
    } else if (revoking && method === "POST") {
        if (init.headers.authorization || !(body instanceof URLSearchParams) || body.size !== 3 ||
            body.get("client_id") !== clientId || !body.get("token") || !body.get("token_type_hint")) denied();
        headers["content-type"] = "application/x-www-form-urlencoded";
    } else if (url === me && method === "GET" && body === undefined && init.headers.authorization?.startsWith("Bearer ")) {
        headers.authorization = init.headers.authorization;
    } else denied();

    signal.throwIfAborted();
    const cut = new AbortController();
    const guard = AbortSignal.any([cut.signal, AbortSignal.timeout(timeout)]);
    const ended = Promise.withResolvers(), left = Promise.withResolvers();
    let reader;
    function end() {
        ended.reject(new Error("Authorization stopped"));
        reader?.cancel().catch(() => {});
    }
    guard.addEventListener("abort", end, { once: true });
    async function receive() {
        if (granting) slot.asked = true;
        const response = await fetch(url, { method, headers, body, signal: guard, redirect: "manual", credentials: "omit" });
        reader = response.body?.getReader();
        if (guard.aborted) denied();
        const { status } = response;
        if (response.redirected || response.url !== url) denied();
        // Only the status of a revocation matters (RFC 7009, section 2.2).
        if (revoking) {
            const wait = response.headers.get("retry-after");
            return new Response(null, { status, headers: wait ? { "retry-after": wait } : {} });
        }
        // Discord refused the code, so this exchange issued no token.
        if (granting && status >= 400 && status < 500) slot.refused = true;
        if (status !== 200 || response.headers.has("www-authenticate")) denied();
        const length = response.headers.get("content-length");
        if (!reader || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json" ||
            (length !== null && (!/^\d{1,6}$/.test(length) || Number(length) > limit))) denied();
        const bytes = new Uint8Array(limit);
        let size = 0;
        for (;;) {
            guard.throwIfAborted();
            const { done, value } = await reader.read();
            guard.throwIfAborted();
            if (done) {
                const data = bytes.subarray(0, size);
                if (granting) slot.token = issuedToken(data);
                const object = uniqueObject(data);
                // oauth4webapi normalizes non-numeric lifetimes with parseFloat.
                // Check the original JSON type before handing it to the library.
                if (granting && (!Object.hasOwn(object, "expires_in") ||
                    !Number.isSafeInteger(object.expires_in) || object.expires_in <= 0)) denied();
                return Response.json(object);
            }
            if (!(value instanceof Uint8Array) || !value.length || value.length > limit - size) denied();
            bytes.set(value, size);
            size += value.length;
        }
    }
    const received = receive().finally(() => {
        guard.removeEventListener("abort", end);
        reader?.cancel().catch(() => {});
    });
    // Waiting for a stalled reader must not keep the callback open after
    // a timeout or cancellation, even if the transport ignores cancellation.
    const outcome = Promise.race([ended.promise, received]);
    // A cancelled sign-in stops waiting at once. Discord may already have
    // issued a token, so its revoker decides how long to wait for the answer.
    function leave() {
        if (granting) slot.late = { outcome, cancel: () => cut.abort() };
        else cut.abort();
        left.reject(new Error("Authorization stopped"));
    }
    signal.addEventListener("abort", leave, { once: true });
    try {
        return await Promise.race([left.promise, outcome]);
    } finally {
        signal.removeEventListener("abort", leave);
    }
}

// Discord's metadata lists `none` for this endpoint, so a client without a
// secret identifies itself with client_id only. Any answer is returned.
export function revokeToken(clientId, { value, hint }, signal) {
    return oauth.revocationRequest(provider, { client_id: clientId }, oauth.None(), value, {
        signal, additionalParameters: { token_type_hint: hint },
        [oauth.customFetch]: (url, init) => exchange(url, init, { signal, clientId, timeout: 4000 })
    });
}

export async function prepareGrant(clientId, issuer) {
    const verifier = oauth.generateRandomCodeVerifier();
    const state = oauth.generateRandomState();
    const url = new URL(authorize);
    url.search = new URLSearchParams({
        client_id: clientId, redirect_uri: issuer + callbackPath, response_type: "code",
        scope: "identify", prompt: "consent", state, code_challenge_method: "S256",
        code_challenge: await oauth.calculatePKCECodeChallenge(verifier)
    });
    return { state, verifier, location: url.href };
}

// The browser owner consumes the attempt before this function may await.
export function finishGrant(attempt, query) {
    return attempt.revoker.run(slot => readIdentity(attempt, query, slot));
}

async function readIdentity({ clientId, issuer, state, verifier, signal, now, asked }, query, slot) {
    const client = { client_id: clientId };
    const redirectUri = issuer + callbackPath;
    const params = oauth.validateAuthResponse(provider, client, query, state);
    if (params.size !== 3 || params.get("iss") !== provider.issuer || !/^[!-~]{1,2048}$/.test(params.get("code") ?? "")) denied();
    const options = {
        signal,
        [oauth.customFetch]: (url, init) => exchange(url, init, { signal, clientId, redirectUri, slot })
    };
    const start = now();
    const response = await oauth.authorizationCodeGrantRequest(provider, client, oauth.None(), params, redirectUri, verifier, options);
    const grant = await oauth.processAuthorizationCodeResponse(provider, client, response);
    if (grant.scope !== "identify" || grant.token_type !== "bearer" || "id_token" in grant || "error" in grant ||
        !Number.isSafeInteger(grant.expires_in) || grant.expires_in <= 0 || grant.access_token.length > 4096 ||
        !/^[A-Za-z0-9._~+/-]+=*$/.test(grant.access_token)) denied();
    const deadline = start + Math.min(120, grant.expires_in) * 1000;
    if (now() >= deadline) denied();
    signal.throwIfAborted();
    const result = await oauth.protectedResourceRequest(
        grant.access_token, "GET", new URL(me), { accept: "application/json" }, undefined, options
    );
    const person = await result.json();
    signal.throwIfAborted();
    if (now() >= deadline || typeof person.id !== "string" || !/^[1-9]\d{0,19}$/.test(person.id) ||
        BigInt(person.id) >= 1n << 64n || ![undefined, false].includes(person.bot) ||
        ![undefined, false].includes(person.system) || "error" in person) denied();
    // The ID alone decides who signs in. A user name that the pages cannot show
    // is left out, also from the profile.
    const username = typeof person.username === "string" && person.username.trim() && person.username.length <= 99 &&
        !/[\p{Cc}\p{Bidi_Control}\p{Cs}\p{Zl}\p{Zp}]/u.test(person.username) && !person.username.includes(person.id)
        ? person.username : undefined;
    const displayName = username === undefined ? "a Discord account whose user name can't be shown" : "@" + username;
    // Kept only for an app that asked for it.
    const profile = asked ? profileOf({ ...person, username }) : undefined;
    return { subject: person.id, displayName, profile, deadline };
}
