import { isIP } from "node:net";
import { types } from "node:util";
import * as oauth from "oauth4webapi";

// Pinned from https://discord.com/.well-known/oauth-authorization-server.
// Discord is the provider, not an issuer of Intercord membership assertions.
const provider = Object.freeze({
    issuer: "https://discord.com",
    authorization_endpoint: "https://discord.com/api/oauth2/authorize",
    token_endpoint: "https://discord.com/api/oauth2/token",
    authorization_response_iss_parameter_supported: true
});
const userEndpoint = "https://discord.com/api/v10/users/@me";
export const callbackPath = "/oauth/discord/callback";
const lifetimeMs = 120_000;
const capacity = 64;

function canonicalOrigin(value) {
    if (typeof value !== "string" || !URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value && !url.port &&
        url.hostname.length <= 253 && url.hostname.includes(".") && !isIP(url.hostname) &&
        url.hostname.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

function snowflake(value) {
    return typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) < 1n << 64n;
}

// Unmounted fixture. The trusted caller supplies synthetic configuration, a
// mock transport and a synchronous, private sink. The opaque session object
// belongs to the caller, never to callback parameters or an operator.
export function createDiscordBroker({ clientId, clientSecret, redirectUri, mockFetch, now, publish }) {
    if (!snowflake(clientId) || typeof clientSecret !== "string" || !/^[!-~]{1,256}$/.test(clientSecret) ||
        typeof redirectUri !== "string" || !redirectUri.endsWith(callbackPath) ||
        !canonicalOrigin(redirectUri.slice(0, -callbackPath.length)) ||
        typeof mockFetch !== "function" || mockFetch === globalThis.fetch || typeof now !== "function" ||
        typeof publish !== "function" || types.isAsyncFunction(publish)) {
        throw new Error("Invalid broker configuration");
    }
    const client = { client_id: clientId };
    const authenticate = oauth.ClientSecretBasic(clientSecret);
    const attempts = new Map();
    let last = 0;

    function retire(browser, attempt) {
        if (attempts.get(browser) !== attempt) return;
        attempts.delete(browser);
        attempt.verifier = undefined;
        clearTimeout(attempt.timer);
        attempt.controller.abort();
    }

    // Bound both outstanding prompts and exchanges. Expiry is exclusive;
    // timers also release abandoned entries when there is no later request.
    function tick() {
        let time;
        try {
            time = now();
        } catch {
            // A failed shared clock invalidates all outstanding work.
        }
        if (!Number.isFinite(time) || time < last || time > Number.MAX_SAFE_INTEGER - lifetimeMs) {
            for (const [browser, attempt] of attempts) retire(browser, attempt);
            return;
        }
        last = time;
        for (const [browser, attempt] of attempts) {
            if (time >= attempt.deadline) retire(browser, attempt);
        }
        return time;
    }

    function live(browser, attempt) {
        return attempts.get(browser) === attempt && tick() !== undefined && attempts.get(browser) === attempt;
    }

    function cancel(browser) {
        const attempt = attempts.get(browser);
        if (attempt) retire(browser, attempt);
    }

    async function begin(browser, approved) {
        if (!browser || typeof browser !== "object" || Array.isArray(browser)) return;
        cancel(browser);
        let attempt;
        try {
            const start = tick();
            if (start === undefined || attempts.size >= capacity) return;
            const { origin, communityId } = approved;
            if (!canonicalOrigin(origin) || typeof communityId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(communityId)) return;
            attempt = {
                destination: Object.freeze({ origin, communityId }),
                state: oauth.generateRandomState(),
                verifier: oauth.generateRandomCodeVerifier(),
                deadline: start + lifetimeMs,
                controller: new AbortController()
            };
            // Reserve the slot before the asynchronous S256 digest.
            attempts.set(browser, attempt);
            attempt.timer = setTimeout(() => retire(browser, attempt), lifetimeMs).unref();
            const challenge = await oauth.calculatePKCECodeChallenge(attempt.verifier);
            if (!live(browser, attempt)) return;
            const url = new URL(provider.authorization_endpoint);
            url.search = new URLSearchParams({
                client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope: "identify",
                prompt: "consent", state: attempt.state, code_challenge_method: "S256", code_challenge: challenge
            });
            attempt.ready = true;
            return { authorizationUrl: url.href, cancel: () => retire(browser, attempt) };
        } catch {
            if (attempt) retire(browser, attempt);
        }
    }

    // No ambient fetch fallback, redirects, or caller-supplied endpoints.
    function transport(browser, attempt) {
        return {
            signal: attempt.controller.signal,
            [oauth.customFetch]: async (url, init) => {
                const allowed = (url === provider.token_endpoint && init.method === "POST") ||
                    (url === userEndpoint && init.method === "GET");
                if (!allowed || init.redirect !== "manual" || !live(browser, attempt)) throw new Error("Denied");
                const response = await mockFetch(url, init);
                if (!live(browser, attempt) || !(response instanceof Response) || response.status !== 200 ||
                    response.redirected || (response.url && response.url !== url) ||
                    response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
                    throw new Error("Denied");
                }
                return response;
            }
        };
    }

    async function finish(browser, callbackUrl) {
        const attempt = attempts.get(browser);
        if (!attempt?.ready || typeof callbackUrl !== "string" || callbackUrl.length > 8192 ||
            !callbackUrl.startsWith(redirectUri + "?") || callbackUrl.includes("#")) return false;
        const query = new URLSearchParams(callbackUrl.slice(redirectUri.length + 1));
        if (query.getAll("state").length !== 1 || query.get("state") !== attempt.state) return false;

        // Consume before any await, including on provider denial or failure.
        // Keep the slot occupied until completion so cancellation still wins.
        attempt.ready = false;
        const verifier = attempt.verifier;
        attempt.verifier = undefined;
        try {
            const start = tick();
            if (start === undefined || attempts.get(browser) !== attempt) return false;
            const params = oauth.validateAuthResponse(provider, client, query, attempt.state);
            if (params.size !== 3 || !/^[!-~]{1,2048}$/.test(params.get("code") ?? "")) return false;
            const options = transport(browser, attempt);
            const response = await oauth.authorizationCodeGrantRequest(
                provider, client, authenticate, params, redirectUri, verifier, options
            );
            if (!live(browser, attempt)) return false;
            const token = await oauth.processAuthorizationCodeResponse(provider, client, response);
            if (token.scope !== "identify" || token.token_type !== "bearer" || "id_token" in token || "error" in token ||
                !Number.isSafeInteger(token.expires_in) || token.expires_in <= 0 ||
                token.access_token.length > 4096 || !/^[A-Za-z0-9._~+/-]+=*$/.test(token.access_token)) return false;
            attempt.deadline = Math.min(attempt.deadline, start + token.expires_in * 1000);
            const profile = await oauth.protectedResourceRequest(
                token.access_token, "GET", new URL(userEndpoint), { accept: "application/json" }, undefined, options
            );
            const person = await profile.json();
            if (!snowflake(person?.id) || person.bot || person.system || !live(browser, attempt)) return false;
            // Last check and publication stay in this turn. No profile, token,
            // OAuth error, or private publication result leaves this boundary.
            const result = publish(attempt.destination, person.id);
            // A sync wrapper can accidentally return a promise. Deny without
            // surfacing its private failure as an unhandled rejection.
            if (types.isPromise(result)) result.catch(() => {});
            return result === undefined;
        } catch {
            return false;
        } finally {
            retire(browser, attempt);
        }
    }

    return { begin, finish, cancel };
}
