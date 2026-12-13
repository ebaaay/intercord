import { randomBytes } from "node:crypto";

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

function pairingPage(canary) {
    const explanation = canary
        ? "Use only the one-use handle from your own Intercord app. Review the destination before continuing to Discord."
        : "This local simulation accepts a one-use test handle. You will review the destination before continuing.";
    return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pair a sign-in test</title>
<main>
<h1>Pair a sign-in test</h1>
<p>${explanation}</p>
<form method="post" action="/pair">
<label>Test handle <input name="handle" autocomplete="off" spellcheck="false" required maxlength="43"></label>
<button type="submit">Review</button>
</form>
</main></html>`;
}

function consentPage({ name, domain, origin, communityId }, nonce, canary) {
    const intro = canary
        ? "This test opens Discord for real authorization. It does not join a community or start a host session."
        : "This local simulation does not sign you in or join a community.";
    const disclosure = canary
        ? "Discord’s identify permission shares your basic profile with the Intercord login service. " +
            "Only your Discord ID and the destination shown above go to the app that started this check, not to the operator."
        : "The test requests Discord’s identify permission. Only the test user ID and destination go to the private test callback.";
    return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Review the sign-in test</title>
<main>
<h1>Review the sign-in test</h1>
<p>${intro}</p>
<dl>
<dt>Community</dt><dd><bdi>${escapeHtml(name)}</bdi></dd>
<dt>Discovery domain</dt><dd>${escapeHtml(domain)}</dd>
<dt>Operator</dt><dd>${escapeHtml(origin)}</dd>
<dt>Community ID</dt><dd>${escapeHtml(communityId)}</dd>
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

// An unmounted, paired-only canary. Never mount the native API or accept a
// caller-supplied sink. Neither fixture constructor can select this branch.
export function createDiscordCanary(options) {
    const fields = ["mode", "clientId", "loginOrigin", "destination", "fetch", "now"];
    if (!options || typeof options !== "object" || Reflect.ownKeys(options).length !== fields.length ||
        !fields.every(key => Object.hasOwn(options, key))) throw new Error("Invalid canary configuration");
    return createLogin(options, "canary");
}

function createLogin(options, kind) {
    const canary = kind === "canary";
    if (!canary && options.mode === undefined) return;
    const { mode, clientId, now } = options;
    const site = canary ? options.loginOrigin : options.env?.INTERCORD_OAUTH_ORIGIN;
    const host = canonicalHost(site);
    const { name, domain: discovery, origin, communityId } = options.destination ?? {};
    const label = typeof name === "string" ? name.trim() : "";
    if (mode !== (canary ? "discord-staging" : "fixture") || !host || typeof now !== "function" ||
        (!canary && options.redirectUri !== undefined) || (kind === "paired" && options.publish !== undefined) ||
        !label || Array.from(label).length > 100 || /[\p{Cc}\p{Bidi_Control}\p{Cs}\p{Zl}\p{Zp}]/u.test(name) ||
        !canonicalDomain(discovery) || !canonicalHost(origin) ||
        typeof communityId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(communityId)) {
        throw new Error("Invalid browser login configuration");
    }

    const redirectUri = site + callbackPath;
    const destination = { name: label, domain: discovery, origin, communityId };
    const sessions = new Map();
    let router, broker;
    if (canary) {
        router = createCanaryAttemptRouter({ mode, clientId, loginOrigin: site, destination, fetch: options.fetch, now: clock });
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

    async function handler(req, res) {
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
            if (req.socket.remoteAddress !== "127.0.0.1" || req.socket.localAddress !== "127.0.0.1" ||
                single(headers, "host") !== host || headers["transfer-encoding"] || headers["content-encoding"] ||
                (method === "GET" && headers["content-length"] && single(headers, "content-length") !== "0")) return bad();
            if (method === "GET" && outcomes.has(url)) {
                const message = canary && url === "/complete" ? "Return to Intercord to check the result." : outcomes.get(url);
                return reply(res, 200, message);
            }
            const key = browserKey(headers);
            if (key === null) return bad();
            if (router && method === "GET" && url === "/pair") return reply(res, 200, pairingPage(canary), {}, "'self'");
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
                return reply(res, 200, consentPage(destination, nonce, canary), {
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

    return router ? { native: router.native, handler, dispose } : { handler, dispose };
}
