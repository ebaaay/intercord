import { randomBytes } from "node:crypto";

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

function consentPage({ name, domain, origin, communityId }, nonce) {
    return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Review the sign-in test</title>
<main>
<h1>Review the sign-in test</h1>
<p>This local simulation does not sign you in or join a community.</p>
<dl>
<dt>Community</dt><dd><bdi>${escapeHtml(name)}</bdi></dd>
<dt>Discovery domain</dt><dd>${escapeHtml(domain)}</dd>
<dt>Operator</dt><dd>${escapeHtml(origin)}</dd>
<dt>Community ID</dt><dd>${escapeHtml(communityId)}</dd>
</dl>
<p>The test requests Discord’s identify permission. Only the test user ID and destination go to the private test callback.</p>
<form method="post" action="/consent">
<input type="hidden" name="nonce" value="${nonce}">
<button type="submit" name="action" value="approve">Continue test</button>
<button type="submit" name="action" value="cancel">Cancel</button>
</form>
</main></html>`;
}

function reply(res, status, body = "", headers = {}) {
    if (res.destroyed || res.headersSent) return;
    const form = !!headers["Set-Cookie"];
    res.writeHead(status, {
        "Content-Type": (form ? "text/html" : "text/plain") + "; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": form ? "same-origin" : "no-referrer",
        "Content-Security-Policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action " +
            (form ? "'self' " + authorize : "'none'"),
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
    const action = form.get("action");
    if (body.length !== Number(length) || form.size !== 2 || form.toString() !== body ||
        (action !== "approve" && action !== "cancel")) return;
    return { action, nonce: form.get("nonce") };
}

// Deliberately unbound. Only a loopback test owns a listener. The simulated
// registration, display fields and dependencies never come from the request.
export function createBrowserLogin(options = {}) {
    if (options.mode === undefined) return;
    const { mode, clientId, clientSecret, mockFetch, now, publish } = options;
    const site = options.env?.INTERCORD_OAUTH_ORIGIN;
    const host = canonicalHost(site);
    const { name, domain: discovery, origin, communityId } = options.destination ?? {};
    const label = typeof name === "string" ? name.trim() : "";
    if (mode !== "fixture" || !host || options.redirectUri !== undefined || typeof now !== "function" ||
        !label || Array.from(label).length > 100 || /[\p{Cc}\p{Bidi_Control}\p{Cs}\p{Zl}\p{Zp}]/u.test(name) ||
        !canonicalDomain(discovery) || !canonicalHost(origin) ||
        typeof communityId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(communityId)) {
        throw new Error("Invalid browser login configuration");
    }

    const redirectUri = site + callbackPath;
    const destination = { name: label, domain: discovery, origin, communityId };
    const sessions = new Map();
    const broker = createDiscordBroker({ clientId, clientSecret, redirectUri, mockFetch, now: clock, publish });
    let disposed = false;
    let last = 0;

    function retire(session) {
        if (sessions.get(session.key) !== session) return;
        sessions.delete(session.key);
        clearTimeout(session.timer);
        broker.cancel(session.browser);
    }

    // The deadline starts at the consent GET, not the later approval. Sweep
    // inside the broker's clock too, especially at its final publication fence.
    function clock() {
        let time;
        try {
            if (!disposed) time = now();
        } catch {
            // A failed shared clock retires every outstanding session.
        }
        if (!Number.isFinite(time) || time < last || time > Number.MAX_SAFE_INTEGER - lifetime) {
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
            if (method === "GET" && outcomes.has(url)) return reply(res, 200, outcomes.get(url));
            const key = browserKey(headers);
            if (key === null) return bad();
            const start = clock();
            if (!Number.isFinite(start)) return unavailable();
            const session = sessions.get(key);

            if (method === "GET" && url === "/consent") {
                if (session) retire(session);
                if (sessions.size >= capacity) return unavailable();
                const id = randomBytes(32).toString("base64url");
                const nonce = randomBytes(32).toString("base64url");
                const fresh = { key: id, browser: {}, nonce, deadline: start + lifetime };
                claimed = fresh;
                sessions.set(id, fresh);
                fresh.timer = setTimeout(() => retire(fresh), lifetime).unref();
                return reply(res, 200, consentPage(destination, nonce), {
                    "Set-Cookie": cookieName + "=" + id + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=120"
                });
            }
            if (!session) return bad();

            if (method === "POST" && url === "/consent" && session.nonce) {
                const form = await readForm(req, site);
                if (disposed) return unavailable();
                if (!form || form.nonce !== session.nonce || !Number.isFinite(clock()) ||
                    sessions.get(key) !== session || res.destroyed) return bad();
                // Claim after the complete bounded body, before the async digest.
                claimed = session;
                session.nonce = undefined;
                if (form.action === "cancel") {
                    retire(session);
                    return redirect("/cancelled");
                }
                const prompt = await broker.begin(session.browser, destination);
                if (!prompt || sessions.get(key) !== session || !prompt.authorizationUrl.startsWith(authorize + "?")) {
                    // The form can expire in begin's clock check just before
                    // the broker reserves its slot. Retire that prompt too.
                    prompt?.cancel();
                    retire(session);
                    return redirect("/failed");
                }
                session.state = new URL(prompt.authorizationUrl).searchParams.get("state");
                return redirect(prompt.authorizationUrl);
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
            const accepted = await broker.finish(session.browser, redirectUri + "?" + query);
            retire(session);
            return redirect(accepted ? "/complete" : "/failed");
        } catch {
            if (claimed) retire(claimed);
            return disposed ? unavailable() : bad();
        }
    }

    return { handler, dispose };
}
