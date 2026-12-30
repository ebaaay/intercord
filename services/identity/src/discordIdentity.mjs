import { createHash, createHmac, createSecretKey, randomBytes, timingSafeEqual } from "node:crypto";
import { TLSSocket } from "node:tls";

import { authorize, callbackPath, finishGrant, prepareGrant } from "./discordGrant.mjs";
import { createRevoker } from "./discordRevocation.mjs";
import { createIntercordIssuer, destinationCapacity } from "./intercordIssuer.mjs";

const browserCookie = "__Host-IntercordBegin";
const identityCookie = "__Host-IntercordIdentity";
const reviewCookie = "__Host-IntercordReview";
const lifetime = 120_000;
// How many browsers may use one pairing code before they are signed in. Another
// one replaces the oldest, so a code never takes room from other codes.
export const browsersPerCode = 8;
const nonce = () => randomBytes(32).toString("base64url");
const hash = value => createHash("sha256").update(value).digest("hex");
const single = (headers, name) => headers[name]?.length === 1 ? headers[name][0] : undefined;
const escape = text => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const set = (key, value = "") => key + "=" + value + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" + (value ? 120 : 0);
const clear = [set(browserCookie), set(identityCookie), set(reviewCookie)];

function cookies(headers) {
    if (!headers.cookie) return {};
    const raw = single(headers, "cookie");
    if (!raw) return;
    const values = {};
    for (const field of raw.split(";")) {
        const pair = field.trim(), key = pair.split("=", 1)[0].trim();
        if (![browserCookie, identityCookie, reviewCookie].includes(key)) continue;
        const value = pair.slice(key.length + 1);
        if (values[key] || !pair.startsWith(key + "=") || !/^[\w-]{43}$/.test(value)) return;
        values[key] = value;
    }
    return values;
}

function form(path, csrf, action) {
    return '<form method="post" action="' + path + '"><input type="hidden" name="nonce" value="' +
        csrf + '"><button type="submit">' + action + "</button></form>";
}

// Read a same-origin form with one 43-character field, or return nothing.
async function submitted(req, issuer, name) {
    const h = req.headersDistinct;
    const size = name.length + 44;
    if (single(h, "origin") !== issuer || single(h, "content-length") !== String(size) ||
        !/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(single(h, "content-type") ?? "")) return;
    let body = "";
    for await (const bytes of req) {
        body += bytes.toString("latin1");
        if (body.length > size) return;
    }
    const value = body.slice(name.length + 1);
    if (body === name + "=" + value && /^[\w-]{43}$/.test(value)) return value;
}

const codeField = '<label>One-time code <input name="handle" autocomplete="off" ' +
    'spellcheck="false" required minlength="43" maxlength="43"></label>';
const codeAdvice = "<p>Only enter the one-time code from your own device. It expires two minutes after you start sign-in.</p>";
// Someone else may have used this browser first. Say so wherever the person
// would otherwise continue with a code they did not type.
const codeEntered = action => "<p>A code was already entered in this browser. If you did not enter it, " + action + ".</p>";
// The first page, also with a single destination. It needs no code yet, so the
// service keeps nothing for it. Never list the communities here.
const enterCode = "<h1>Sign in with Intercord ID</h1>" + codeAdvice +
    '<form method="post" action="/pair">' + codeField + "<button>Continue</button></form>";

// This adapter owns the authenticated browser session only. The issuer still
// requires a separate native verifier, pairing handle and destination consent.
// Every session starts with a live pairing code, which names its destination, so
// a visitor without one takes no room that others need. Pass either one
// `destination` or a list of `destinations`.
export function createDiscordIdentity({ issuer, destination, destinations, clientId, signingSeed, memberKey, sessionKey, clock, proofFormat = "icp2", unixSocket = false }) {
    // A Unix socket has no addresses. Any other connection without them is broken.
    const peer = unixSocket ? undefined : "127.0.0.1";
    const key = createSecretKey(sessionKey);
    const sessions = new Map();
    const revoker = createRevoker(clientId);
    let closed = false;

    function revoke(entry) {
        if (!entry || sessions.get(entry.index) !== entry) return;
        sessions.delete(entry.index);
        clearTimeout(entry.timer);
        entry.verifier = undefined;
        entry.controller.abort();
    }

    function dispose() {
        if (closed) return;
        closed = true;
        for (const entry of sessions.values()) revoke(entry);
        core.dispose();
        revoker.close();
    }

    function now() {
        if (!closed) {
            const time = clock();
            if (Number.isSafeInteger(time)) {
                for (const entry of sessions.values()) if (time >= entry.deadline) revoke(entry);
                return time;
            }
        }
        dispose();
        throw new Error("Identity unavailable");
    }

    // Signed opaque capability. Keep neither the cookie nor provider tokens in
    // the session table. A valid MAC without a live local record is useless.
    function mac(entry) {
        return createHmac("sha256", key).update(JSON.stringify([
            "ic-browser-v1", issuer, clientId, entry.destination.origin, entry.destination.communityId,
            entry.id, entry.deadline, entry.person?.subject, entry.person?.displayName
        ])).digest("base64url");
    }

    // `handle` is the pairing code this browser entered before signing in. Only
    // people who are signed in count towards the capacity. The others are bounded
    // by their codes, of which each destination has as many at most.
    function mint(destination, person, handle) {
        const start = now();
        const deadline = person?.deadline ?? start + lifetime;
        if (start >= deadline) return;
        const held = [...sessions.values()].filter(entry => entry.destination === destination && Boolean(entry.person) === Boolean(person));
        if (person) {
            if (held.length >= destinationCapacity) return;
        } else {
            // A code that is used, cancelled or expired cannot sign in any more.
            for (const entry of held) if (entry.phase !== "exchanging" && !core.locate(entry.handle)) revoke(entry);
            const same = held.filter(entry => entry.handle === handle && sessions.has(entry.index));
            if (same.length >= browsersPerCode) revoke(same[0]);
        }
        const entry = { id: nonce(), csrf: nonce(), controller: new AbortController(), destination, deadline, person, handle };
        const value = mac(entry);
        entry.index = hash(value);
        if (sessions.has(entry.index)) return;
        entry.timer = setTimeout(() => revoke(entry), deadline - start).unref();
        sessions.set(entry.index, entry);
        return { entry, value };
    }

    function lookup(value, authenticated) {
        if (!value) return;
        now();
        const entry = sessions.get(hash(value));
        if (entry && Boolean(entry.person) === authenticated &&
            timingSafeEqual(Buffer.from(value), Buffer.from(mac(entry)))) return entry;
    }

    const core = createIntercordIssuer({
        issuer, signingSeed, memberKey, proofFormat, now,
        ...(destination === undefined ? {} : { destination }),
        ...(destinations === undefined ? {} : { destinations }),
        verifySession(value) {
            const entry = lookup(value, true);
            if (entry) return { ...entry.person, destination: entry.destination, signal: entry.controller.signal };
        }
    });
    const sole = core.destinations.length === 1 ? core.destinations[0] : undefined;

    function review(entry) {
        const { name, domain, origin, communityId } = entry.destination;
        const requested = "<p>Requested community: <bdi>" + escape(name) + "</bdi>.</p>" +
            "<p>Discovery domain: " + domain + "</p><p>Operator: " + origin + "</p><p>Community: " + communityId + "</p>";
        if (entry.person) {
            // This browser already supplied the code. It is usable until reviewed.
            const known = entry.handle && core.locate(entry.handle) === entry.destination;
            return "<h1>Pair your Intercord app</h1><p>Signed in as <bdi>" + escape(entry.person.displayName) + "</bdi>.</p>" +
                requested + (known ? codeEntered("sign out of Intercord ID") : codeAdvice) + '<form method="post" action="/pair">' +
                (known ? '<input type="hidden" name="handle" value="' + entry.handle + '">' : codeField) +
                "<button>Continue</button></form>" +
                (sole ? "" : "<p>This sign-in is only for this community. To join another one, sign out first.</p>") +
                form("/sign-out", entry.csrf, "Sign out of Intercord ID");
        }
        if (entry.phase) return "<h1>Waiting for Discord</h1>" + form("/sign-out", entry.csrf, "Cancel sign-in");
        return "<h1>Sign in with Intercord ID</h1>" + requested + codeEntered("cancel") +
            "<p>Discord shares your basic profile with Intercord ID. Your Discord user ID is the canonical public identity; " +
            "this community binds it to a community-local membership key, and we show your username here so you can check the account. " +
            "Signing in does not join you or share your Discord credentials.</p>" +
            form("/sign-in", entry.csrf, "Continue to Discord") + form("/sign-out", entry.csrf, "Cancel");
    }

    async function handler(req, res) {
        const { method, url, headersDistinct: headers } = req;
        const callback = method === "GET" && url.startsWith(callbackPath + "?");
        function reply(status, content = "", credentials, location) {
            if (res.destroyed || res.headersSent) return;
            res.writeHead(status, {
                "Cache-Control": "no-store", "Content-Type": "text/html; charset=utf-8",
                "Referrer-Policy": location || callback ? "no-referrer" : "same-origin",
                "Content-Security-Policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' " + authorize,
                "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
                ...(credentials ? { "Set-Cookie": credentials } : {}),
                ...(location ? { Location: location } : {})
            });
            res.end(content && '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" ' +
                'content="width=device-width, initial-scale=1"><title>Intercord ID</title><main>' + content + "</main></html>");
        }
        const redirect = (location, credentials) => reply(303, "", credentials, location);
        const reject = () => callback ? redirect("/failed") : reply(403, "Sign-in unavailable.");
        let claimed;
        try {
            const socket = req.socket;
            if (!(socket instanceof TLSSocket) || !socket.encrypted || socket.getProtocol() !== "TLSv1.3" ||
                (socket.alpnProtocol !== false && socket.alpnProtocol !== "http/1.1") || req.httpVersion !== "1.1" ||
                socket.localAddress !== peer || socket.remoteAddress !== peer ||
                socket.servername !== issuer.slice(8) || single(headers, "host") !== socket.servername ||
                headers.authorization || headers.expect || headers.upgrade || headers["transfer-encoding"] ||
                headers["content-encoding"]) return reply(403, "Sign-in unavailable.");
            now();
            const pairing = method === "POST" && url === "/pair";
            if (method === "POST" &&
                ["/v1/native/attempts", "/v1/native/cancel", "/v1/native/redeem", "/consent"].includes(url)) {
                return await core.handler(req, res);
            }
            const values = cookies(headers);
            if (!values) return reject();
            const active = lookup(values[identityCookie], true);
            const login = lookup(values[browserCookie], false);
            if (pairing) {
                if (active) return await core.handler(req, res);
                // Only a live code chooses the destination. Entering another
                // one abandons this browser's previous sign-in.
                const handle = await submitted(req, issuer, "handle");
                const chosen = handle && !res.destroyed ? core.locate(handle) : undefined;
                if (!chosen) return reject();
                revoke(login);
                const fresh = mint(chosen, undefined, handle);
                if (!fresh) return reply(503, "Sign-in unavailable.");
                return redirect("/pair", [set(browserCookie, fresh.value)]);
            }
            if (method === "GET" && url === "/failed") {
                return reply(200, '<h1>Sign-in not completed</h1><p>If this keeps happening, start again in the app.</p><a href="/pair">Return to Intercord ID</a>');
            }
            if (method === "GET" && (url === "/pair" || url === "/")) {
                return reply(200, active || login ? review(active ?? login) : enterCode);
            }
            if (method === "POST" && url === "/sign-out") {
                const entry = active ?? login;
                if (!entry || await submitted(req, issuer, "nonce") !== entry.csrf ||
                    sessions.get(entry.index) !== entry || res.destroyed) return reject();
                revoke(active);
                revoke(login);
                return redirect("/pair", clear);
            }
            if (!login || active) return reject();
            if (method === "POST" && url === "/sign-in") {
                if (login.phase || await submitted(req, issuer, "nonce") !== login.csrf ||
                    login.phase || sessions.get(login.index) !== login || res.destroyed) return reject();
                claimed = login;
                login.phase = "starting";
                login.csrf = nonce();
                const grant = await prepareGrant(clientId, issuer);
                if (lookup(values[browserCookie], false) !== login || res.destroyed) {
                    revoke(login);
                    return reject();
                }
                login.phase = "redirected";
                login.state = grant.state;
                login.verifier = grant.verifier;
                return redirect(grant.location);
            }
            if (!callback || login.phase !== "redirected" || url.length + issuer.length > 8192 || url.includes("#")) return reject();
            const query = new URLSearchParams(url.slice(callbackPath.length + 1));
            if (query.getAll("state").length !== 1 || query.get("state") !== login.state) return reject();

            // Claim before the first await. A denial or cancelled exchange is
            // spent too; a crossed callback cannot claim another browser's state.
            claimed = login;
            login.phase = "exchanging";
            const { state, verifier } = login;
            login.state = login.verifier = undefined;
            res.once("close", () => { if (!res.writableFinished) revoke(login); });
            // No request to Discord for a code that is spent, expired or cancelled.
            if (!core.spend(login.handle)) throw new Error("Pairing code unavailable");
            const asked = core.asks(login.handle);
            const person = await finishGrant({ clientId, issuer, state, verifier, signal: login.controller.signal, now, revoker, asked }, query);
            if (lookup(values[browserCookie], false) !== login || res.destroyed) {
                revoke(login);
                return reject();
            }
            revoke(login);
            const fresh = mint(login.destination, person, login.handle);
            if (!fresh) return reject();
            return redirect("/pair", [set(browserCookie), set(identityCookie, fresh.value)]);
        } catch {
            revoke(claimed);
            return reject();
        }
    }

    return Object.freeze({ handler, publicKey: core.publicKey, dispose, revocations: revoker.counts, settled: revoker.settled });
}
