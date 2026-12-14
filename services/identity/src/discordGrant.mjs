import * as oauth from "oauth4webapi";

// https://discord.com/.well-known/oauth-authorization-server
// Same S256/identify exchange as discordBroker, not the staging or fixture
// constructor. Only the ID service gets the name for its account review.
const provider = Object.freeze({
    issuer: "https://discord.com",
    authorization_endpoint: "https://discord.com/api/oauth2/authorize",
    token_endpoint: "https://discord.com/api/oauth2/token",
    authorization_response_iss_parameter_supported: true
});
const profile = "https://discord.com/api/v10/users/@me";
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

// No redirect, cookie, caller-selected endpoint, token refresh or client secret.
// Keep the timeout active through the body, including a compressed response.
async function exchange(url, init, signal, clientId, redirectUri) {
    const { method, body } = init;
    const headers = {
        accept: "application/json",
        "user-agent": "DiscordBot (https://github.com/ebaaay/intercord, 1.0) Intercord-ID"
    };
    if (init.redirect !== "manual") denied();
    if (url === provider.token_endpoint && method === "POST") {
        if (init.headers.authorization || !(body instanceof URLSearchParams) || body.size !== 5 ||
            body.get("grant_type") !== "authorization_code" || body.get("client_id") !== clientId ||
            !body.get("code") || body.get("redirect_uri") !== redirectUri ||
            !/^[\w-]{43}$/.test(body.get("code_verifier") ?? "")) denied();
        headers["content-type"] = "application/x-www-form-urlencoded";
    } else if (url === profile && method === "GET" && body === undefined && init.headers.authorization?.startsWith("Bearer ")) {
        headers.authorization = init.headers.authorization;
    } else denied();

    const guard = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    guard.throwIfAborted();
    const stopped = Promise.withResolvers();
    const stop = () => stopped.reject(new Error("Authorization stopped"));
    guard.addEventListener("abort", stop, { once: true });
    let reader;
    async function receive() {
        const response = await fetch(url, { method, headers, body, signal: guard, redirect: "manual", credentials: "omit" });
        reader = response.body?.getReader();
        if (guard.aborted) {
            reader?.cancel().catch(() => {});
            denied();
        }
        const length = response.headers.get("content-length");
        if (!reader || response.redirected || response.url !== url || response.status !== 200 ||
            response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json" ||
            response.headers.has("www-authenticate") ||
            (length !== null && (!/^\d{1,6}$/.test(length) || Number(length) > limit))) denied();
        const bytes = new Uint8Array(limit);
        let size = 0;
        for (;;) {
            guard.throwIfAborted();
            const { done, value } = await reader.read();
            guard.throwIfAborted();
            if (done) {
                const object = uniqueObject(bytes.subarray(0, size));
                // oauth4webapi normalizes non-numeric lifetimes with parseFloat.
                // Check the original JSON type before handing it to the library.
                if (url === provider.token_endpoint && (!Object.hasOwn(object, "expires_in") ||
                    !Number.isSafeInteger(object.expires_in) || object.expires_in <= 0)) denied();
                return Response.json(object);
            }
            if (!(value instanceof Uint8Array) || !value.length || value.length > limit - size) denied();
            bytes.set(value, size);
            size += value.length;
        }
    }
    try {
        // Waiting for a stalled reader must not keep the callback open after
        // a timeout or revocation, even if the transport ignores cancellation.
        return await Promise.race([stopped.promise, receive()]);
    } finally {
        guard.removeEventListener("abort", stop);
        reader?.cancel().catch(() => {});
    }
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
export async function finishGrant({ clientId, issuer, state, verifier, signal, now }, query) {
    const client = { client_id: clientId };
    const redirectUri = issuer + callbackPath;
    const params = oauth.validateAuthResponse(provider, client, query, state);
    if (params.size !== 3 || params.get("iss") !== provider.issuer || !/^[!-~]{1,2048}$/.test(params.get("code") ?? "")) denied();
    const options = {
        signal,
        [oauth.customFetch]: (url, init) => exchange(url, init, signal, clientId, redirectUri)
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
        grant.access_token, "GET", new URL(profile), { accept: "application/json" }, undefined, options
    );
    const person = await result.json();
    signal.throwIfAborted();
    if (now() >= deadline || typeof person.id !== "string" || !/^[1-9]\d{0,19}$/.test(person.id) ||
        BigInt(person.id) >= 1n << 64n || ![undefined, false].includes(person.bot) ||
        ![undefined, false].includes(person.system) || "error" in person ||
        typeof person.username !== "string" || !person.username.trim() || person.username.length > 99 ||
        /[\p{Cc}\p{Bidi_Control}\p{Cs}\p{Zl}\p{Zp}]/u.test(person.username) || person.username.includes(person.id)) denied();
    return { subject: person.id, displayName: "@" + person.username, deadline };
}
