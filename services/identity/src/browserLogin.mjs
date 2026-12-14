import { randomBytes } from "node:crypto";
import { isIPv4 } from "node:net";
import { TLSSocket } from "node:tls";
import { types } from "node:util";

import { createAttemptRouter, createCanaryAttemptRouter } from "./attemptRouter.mjs";
import { callbackPath, createDiscordBroker } from "./discordBroker.mjs";

const authorize = "https://discord.com/api/oauth2/authorize";
const cookieName = "__Host-IntercordLogin";
const lifetime = 120_000;
const capacity = 64;
const outcomes = new Map([
    ["/complete", "Test complete. No account was signed in."],
    ["/failed", "Test not completed."],
    ["/cancelled", "Test cancelled."]
]);

function canonicalDomain(value) {
    return typeof value === "string" && value.length <= 253 && value.includes(".") &&
        !/^\d+\.\d+\.\d+\.\d+$/.test(value) &&
        value.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
        URL.canParse("https://" + value) && new URL("https://" + value).hostname === value;
}

function canonicalHost(origin) {
    if (typeof origin !== "string" || !origin.startsWith("https://")) return;
    const host = origin.slice(8);
    if (canonicalDomain(host)) return host;
}

function escapeHtml(value) {
    return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

// Give narrow screens wrapping opportunities without changing copied text,
// splitting a grapheme or allowing styles in the consent page's CSP.
const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
function reviewText(value) {
    // Complex scripts can render a single grapheme several letters wide.
    // Budget by code point, leaving any oversized grapheme intact.
    let html = "", used = 0;
    for (const { segment } of graphemes.segment(value)) {
        const length = Array.from(segment).length;
        if (used && used + length > 8) {
            html += "<wbr>";
            used = 0;
        }
        html += escapeHtml(segment);
        used += length;
    }
    return html;
}

const landing = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Intercord private sign-in check</title>
<main>
<h1>Intercord private sign-in check</h1>
<p>Opening this page does not authorize Discord or join a community.</p>
<p>Start the test in your private checker. You have two minutes from approval to finish.</p>
<a href="/pair">Pair the check</a>
</main></html>`;

function pairingPage(canary, stage) {
    const explanation = stage
        ? "Enter the one-use handle from your private checker, not a Cloudflare code or Discord password."
        : canary
            ? "Use only the one-use handle from your own Intercord app. Review the destination before continuing to Discord."
            : "This local simulation accepts a one-use test handle. You will review the destination before continuing.";
    return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pair a sign-in test</title>
<main>
<h1>Pair a sign-in test</h1>
<p>${explanation}</p>
<form method="post" action="/pair">
<label>Test handle <input name="handle" autocomplete="off" spellcheck="false" required maxlength="43"${stage ? ' minlength="43"' : ""}></label>
<button type="submit">Review</button>
</form>
</main></html>`;
}

function consentPage({ name, domain, origin, communityId }, nonce, canary, stage) {
    const intro = canary
        ? "This test opens Discord for real authorization. It does not join a community or start a host session."
        : "This local simulation does not sign you in or join a community.";
    const disclosure = canary
        ? "Discord’s identify permission shares your basic profile with the Intercord login service. " +
            (stage
                ? "The private checker on the test server receives your Discord ID and the destination above. " +
                    "It reports only pass or fail. No result goes to a desktop app or the community host."
                : "Only your Discord ID and the destination shown above go to the app that started this check, not to the operator.")
        : "The test requests Discord’s identify permission. Only the test user ID and destination go to the private test callback.";
    return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Review the sign-in test</title>
<main>
<h1>Review the sign-in test</h1>
<p>${intro}</p>
<dl>
<dt>Community</dt><dd><bdi>${reviewText(name)}</bdi></dd>
<dt>Discovery domain</dt><dd>${reviewText(domain)}</dd>
<dt>Operator</dt><dd>${reviewText(origin)}</dd>
<dt>Community ID</dt><dd>${reviewText(communityId)}</dd>
</dl>
<p>${disclosure}</p>
<form method="post" action="/consent">
<input type="hidden" name="nonce" value="${nonce}">
<button type="submit" name="action" value="approve">${canary ? "Continue to Discord" : "Continue test"}</button>
<button type="submit" name="action" value="cancel">Cancel</button>
</form>
</main></html>`;
}

function reply(res, status, body = "", headers = {}, formAction) {
    if (res.destroyed || res.headersSent) return;
    res.writeHead(status, {
        "Content-Type": (formAction ? "text/html" : "text/plain") + "; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": formAction ? "same-origin" : "no-referrer",
        "Content-Security-Policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action " +
            (formAction ?? "'none'"),
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        ...headers
    });
    res.end(body);
}

function single(headers, name) {
    const values = headers[name];
    return values?.length === 1 ? values[0] : undefined;
}

// Distinguish a new browser (undefined) from an ambiguous cookie (null).
function browserKey(headers) {
    if (!headers.cookie) return;
    const cookies = single(headers, "cookie");
    if (!cookies) return null;
    let key;
    for (const field of cookies.split(";")) {
        const pair = field.trim();
        if (pair.split("=", 1)[0].trim() !== cookieName) continue;
        if (key || !pair.startsWith(cookieName + "=")) return null;
        key = pair.slice(cookieName.length + 1);
        if (!/^[A-Za-z0-9_-]{43}$/.test(key)) return null;
    }
    return key;
}

async function readForm(req, site) {
    const headers = req.headersDistinct;
    const length = single(headers, "content-length");
    if (single(headers, "origin") !== site ||
        !/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(single(headers, "content-type") ?? "") ||
        !/^[1-9]\d{0,3}$/.test(length ?? "") || Number(length) > 1024) return;
    let body = "";
    for await (const chunk of req) {
        if (body.length + chunk.length > Number(length)) return;
        body += chunk.toString("latin1");
    }
    const form = new URLSearchParams(body);
    if (body.length === Number(length) && form.toString() === body) return form;
}

// Deliberately unbound. Only a loopback test owns a listener. The simulated
// registration, display fields and dependencies never come from the request.
export function createBrowserLogin(options = {}) {
    return createLogin(options, "direct");
}

// Only the test caller receives the native API. No HTTP route can start or redeem a native request.
export function createPairedBrowserLogin(options = {}) {
    return createLogin(options, "paired");
}

function requireCanaryOptions(options, extra = []) {
    const fields = ["mode", "clientId", "loginOrigin", "destination", "fetch", "now", ...extra];
    if (!options || typeof options !== "object" || Reflect.ownKeys(options).length !== fields.length ||
        !fields.every(key => Object.hasOwn(options, key))) throw new Error("Invalid canary configuration");
}

// The loopback canary remains separate from the private HTTPS transport.
export function createDiscordCanary(options) {
    requireCanaryOptions(options);
    return createLogin(options, "canary");
}

// Unmounted. Only the trusted setup callback receives the private capability.
// No UI, request header or route can supply a different guard or owner.
export function createPrivateDiscordCanary(options) {
    requireCanaryOptions(options, ["localAddress", "connectorAddresses", "verifyAccess", "bindNative"]);
    return createLogin(options, "private");
}

function privateAddress(value) {
    return typeof value === "string" && isIPv4(value) &&
        (value === "127.0.0.1" || /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(value));
}

function privateBoundary({ localAddress, connectorAddresses, verifyAccess, bindNative }, host) {
    if (!privateAddress(localAddress) || !Array.isArray(connectorAddresses) ||
        !connectorAddresses.length || connectorAddresses.length > 16 ||
        typeof verifyAccess !== "function" || types.isAsyncFunction(verifyAccess) ||
        typeof bindNative !== "function" || types.isAsyncFunction(bindNative)) throw new Error("Invalid private configuration");
    const peers = new Set(connectorAddresses);
    if (peers.size !== connectorAddresses.length || ![...peers].every(privateAddress)) throw new Error("Invalid connector pins");

    function admit({ socket, httpVersion, headersDistinct: headers }) {
        if (!(socket instanceof TLSSocket) || socket.encrypted !== true || socket.servername !== host ||
            !["TLSv1.2", "TLSv1.3"].includes(socket.getProtocol()) || httpVersion !== "1.1" ||
            (socket.alpnProtocol !== false && socket.alpnProtocol !== "http/1.1") ||
            socket.localAddress !== localAddress || !peers.has(socket.remoteAddress) || single(headers, "host") !== host) return false;
        // Never pass through forwarded identity, cookies or other headers.
        const field = "cf-access-jwt-assertion";
        const value = single(headers, field);
        if (!Object.hasOwn(headers, field) || !Array.isArray(headers[field]) || typeof value !== "string" ||
            !value || value.length > 8192 || /[,\s]/.test(value)) return false;
        const allowed = verifyAccess({ [field]: [value] });
        if (types.isPromise(allowed)) allowed.catch(() => {});
        if (typeof allowed !== "boolean") throw new Error("Unavailable verifier");
        return allowed;
    }
    return { admit, bindNative };
}

function privateRoute({ method, url }) {
    if (method === "POST") return url === "/pair" || url === "/consent";
    return method === "GET" && (url === "/" || url === "/pair" || outcomes.has(url) || url.startsWith(callbackPath + "?"));
}

function createLogin(options, kind) {
    const stage = kind === "private";
    const canary = kind === "canary" || stage;
    if (!canary && options.mode === undefined) return;
    const { mode, clientId, now } = options;
    const site = canary ? options.loginOrigin : options.env?.INTERCORD_OAUTH_ORIGIN;
    const host = canonicalHost(site);
    const { name, domain: discovery, origin, communityId } = options.destination ?? {};
    const label = typeof name === "string" ? name.trim() : "";
    const expectedMode = stage ? "private-discord-staging" : canary ? "discord-staging" : "fixture";
    if (mode !== expectedMode || !host || typeof now !== "function" || (stage && types.isAsyncFunction(now)) ||
        (!canary && options.redirectUri !== undefined) || (kind === "paired" && options.publish !== undefined) ||
        !label || Array.from(label).length > 100 || /[\p{Cc}\p{Bidi_Control}\p{Cs}\p{Zl}\p{Zp}]/u.test(name) ||
        !canonicalDomain(discovery) || !canonicalHost(origin) ||
        typeof communityId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(communityId)) {
        throw new Error("Invalid browser login configuration");
    }

    const boundary = stage ? privateBoundary(options, host) : undefined;
    const redirectUri = site + callbackPath;
    const destination = { name: label, domain: discovery, origin, communityId };
    const sessions = new Map();
    let router, broker;
    if (canary) {
        router = createCanaryAttemptRouter({
            mode: "discord-staging", clientId, loginOrigin: site, destination, fetch: options.fetch, now: clock
        });
    } else {
        const config = { clientId, clientSecret: options.clientSecret, redirectUri, mockFetch: options.mockFetch, now: clock };
        if (kind === "paired") router = createAttemptRouter({ ...config, mode, destination });
        else broker = createDiscordBroker({ ...config, publish: options.publish });
    }
    let disposed = false;
    let last = 0;

    // Give the original single-sink fixture the same private slot interface.
    function directSlot() {
        const browser = {};
        return {
            approve: async () => (await broker.begin(browser, destination))?.authorizationUrl,
            finish: query => broker.finish(browser, redirectUri + "?" + query),
            cancel: () => broker.cancel(browser)
        };
    }

    // A native retirement needs only to drop the cookie binding, never call back into the router.
    function detach(session) {
        if (sessions.get(session.key) !== session) return false;
        sessions.delete(session.key);
        clearTimeout(session.timer);
        return true;
    }

    function retire(session) {
        if (detach(session)) session.slot.cancel();
    }

    // Browser review cannot extend the router's earlier native deadline.
    // Sweep inside the broker's clock too, especially at its final publication fence.
    function clock() {
        let time;
        try {
            if (!disposed) time = now();
            if (stage && types.isPromise(time)) time.catch(() => {});
        } catch {
            // A failed shared clock retires every outstanding session.
        }
        if (!Number.isFinite(time) || time < last || time > Number.MAX_SAFE_INTEGER - lifetime) {
            router?.invalidate();
            for (const session of sessions.values()) retire(session);
            return NaN;
        }
        last = time;
        for (const session of sessions.values()) {
            if (time >= session.deadline) retire(session);
        }
        return time;
    }

    function dispose() {
        disposed = true;
        for (const session of sessions.values()) retire(session);
        router?.dispose();
    }

    // Both ingress guards are closed over these exact settings. Only the
    // selected guard escapes; dispatch itself is never returned or exported.
    async function loopback(req, res) {
        if (disposed) return reply(res, 503, "Test unavailable.");
        if (req.socket?.remoteAddress !== "127.0.0.1" || req.socket.localAddress !== "127.0.0.1" ||
            single(req.headersDistinct ?? {}, "host") !== host) return reply(res, 400, "Invalid request.");
        return dispatch(req, res);
    }

    async function secured(req, res) {
        if (disposed) return reply(res, 503, "Test unavailable.");
        try {
            if (!boundary.admit(req)) return reply(res, 403, "Access denied.");
        } catch {
            // A verifier malfunction (not an ordinary denial) stops all pending work.
            dispose();
            return reply(res, 503, "Test unavailable.");
        }
        if (!privateRoute(req) || req.headersDistinct.expect || req.headersDistinct.upgrade) {
            return reply(res, 400, "Invalid request.");
        }
        return dispatch(req, res);
    }

    async function dispatch(req, res) {
        const bad = () => reply(res, 400, "Invalid request.");
        const unavailable = () => reply(res, 503, "Test unavailable.");
        const redirect = location => disposed ? unavailable() : reply(res, 303, "", { Location: location });
        let claimed;
        res.once("close", () => {
            if (claimed && !res.writableFinished) retire(claimed);
        });
        try {
            if (disposed) return unavailable();
            const { method, url, headersDistinct: headers } = req;
            if (headers["transfer-encoding"] || headers["content-encoding"] ||
                (method === "GET" && headers["content-length"] && single(headers, "content-length") !== "0")) return bad();
            if (stage && method === "GET" && url === "/") {
                return reply(res, 200, landing, { "Referrer-Policy": "no-referrer" }, "'none'");
            }
            if (method === "GET" && outcomes.has(url)) {
                const complete = stage ? "Return to your private checker for the result." : "Return to Intercord to check the result.";
                return reply(res, 200, canary && url === "/complete" ? complete : outcomes.get(url));
            }
            const key = browserKey(headers);
            if (key === null) return bad();
            if (router && method === "GET" && url === "/pair") return reply(res, 200, pairingPage(canary, stage), {}, "'self'");
            let start = clock();
            if (!Number.isFinite(start)) return unavailable();
            const session = sessions.get(key);

            const pairing = router && method === "POST" && url === "/pair";
            if (pairing || (!router && method === "GET" && url === "/consent")) {
                let handle;
                if (router) {
                    const form = await readForm(req, site);
                    if (disposed) return unavailable();
                    handle = form?.get("handle");
                    start = clock();
                    if (form?.size !== 1 || !/^[\w-]{43}$/.test(handle) || !Number.isFinite(start) ||
                        sessions.get(key) !== session || res.destroyed) return bad();
                }
                if (!session && sessions.size >= capacity) return unavailable();
                const id = randomBytes(32).toString("base64url");
                if (sessions.has(id)) return unavailable();
                const nonce = randomBytes(32).toString("base64url");
                // Never replace a valid review for a stale or already consumed handle.
                const fresh = { key: id, nonce, deadline: start + lifetime };
                fresh.slot = router ? router.pair(handle, () => detach(fresh)) : directSlot();
                if (!fresh.slot) return bad();
                if (session) retire(session);
                claimed = fresh;
                sessions.set(id, fresh);
                fresh.timer = setTimeout(() => retire(fresh), lifetime).unref();
                return reply(res, 200, consentPage(destination, nonce, canary, stage), {
                    "Set-Cookie": cookieName + "=" + id + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=120"
                }, "'self' " + authorize);
            }
            if (!session) return bad();

            if (method === "POST" && url === "/consent" && session.nonce) {
                const form = await readForm(req, site);
                if (disposed) return unavailable();
                const action = form?.get("action");
                if (form?.size !== 2 || (action !== "approve" && action !== "cancel") ||
                    form.get("nonce") !== session.nonce || !Number.isFinite(clock()) ||
                    sessions.get(key) !== session || res.destroyed) return bad();
                // Claim after the complete bounded body, before the async digest.
                claimed = session;
                session.nonce = undefined;
                if (action === "cancel") {
                    retire(session);
                    return redirect("/cancelled");
                }
                const location = await session.slot.approve();
                if (!location?.startsWith(authorize + "?") || sessions.get(key) !== session) {
                    // The review can expire just before the broker reserves its slot.
                    session.slot.cancel();
                    retire(session);
                    return redirect("/failed");
                }
                session.state = new URL(location).searchParams.get("state");
                return redirect(location);
            }

            if (method !== "GET" || !session.state || !url.startsWith(callbackPath + "?") ||
                site.length + url.length > 8192 || url.includes("#")) return bad();
            const query = url.slice(callbackPath.length + 1);
            const states = new URLSearchParams(query).getAll("state");
            if (query.startsWith("?") || states.length !== 1 || states[0] !== session.state) return bad();

            // Only the matching browser and state may claim this callback.
            // Pass the original raw query to the broker for issuer/code checks.
            claimed = session;
            session.state = undefined;
            const accepted = await session.slot.finish(query);
            retire(session);
            return redirect(accepted ? "/complete" : "/failed");
        } catch {
            if (claimed) retire(claimed);
            return disposed ? unavailable() : bad();
        }
    }

    if (stage) {
        try {
            const result = boundary.bindNative(router.native);
            if (types.isPromise(result)) result.catch(() => {});
            if (result !== undefined) throw new Error("Invalid binding");
        } catch {
            dispose();
            throw new Error("Invalid private binding");
        }
        return Object.freeze({ handler: secured, dispose });
    }
    return router ? { native: router.native, handler: loopback, dispose } : { handler: loopback, dispose };
}
