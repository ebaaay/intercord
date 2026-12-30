// Unmounted issuer for a short reviewed list of destinations. Keep it separate
// from the operator and private canary. The native exchange is one-use here;
// only the host can enforce one-use consumption of the signed proof's jti.
import { createHash, createHmac, createPrivateKey, createPublicKey, createSecretKey, randomBytes, sign, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { TLSSocket } from "node:tls";
import { types } from "node:util";

import { createNativeHandoff } from "./nativeHandoff.mjs";
import { disclosure, profileOf } from "./profile.mjs";

const lifetime = 120_000;
// Every destination has its own attempts, so a busy one cannot use up the
// others' share. Together the two limits bound the whole service.
export const destinationLimit = 16;
export const destinationCapacity = 64;
// Discord limits this service as a whole. One code must not use that up.
const exchangeLimit = 5;
const nativeStart = "/v1/native/attempts";
const nativeCancel = "/v1/native/cancel";
const nativeRedeem = "/v1/native/redeem";
const identityCookie = "__Host-IntercordIdentity";
const reviewCookie = "__Host-IntercordReview";
const cookieFlags = "; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=";
const token = () => randomBytes(32).toString("base64url");
const single = (headers, name) => headers[name]?.length === 1 ? headers[name][0] : undefined;
const opaque = value => typeof value === "string" && value.length === 43 &&
    Buffer.from(value, "base64url").toString("base64url") === value;
const snowflake = value => typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value) &&
    BigInt(value) < 1n << 64n;
const digest = value => createHash("sha256").update(value).digest();
const only = (value, names) => value && typeof value === "object" && !Array.isArray(value) &&
    Reflect.ownKeys(value).length === names.length && names.every(name => Object.hasOwn(value, name));

function domain(value) {
    return typeof value === "string" && value.length <= 253 && value.includes(".") && !isIP(value) &&
        value.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
        URL.canParse("https://" + value) && new URL("https://" + value).hostname === value;
}

function site(value) {
    return typeof value === "string" && value.startsWith("https://") && domain(value.slice(8));
}

function validLabel(name) {
    return typeof name === "string" && name.trim() && Array.from(name).length <= 100 &&
        !/[\p{Cc}\p{Bidi_Control}\p{Cs}\p{Zl}\p{Zp}]/u.test(name);
}

function label(value) {
    return "<bdi>" + value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") + "</bdi>";
}

function readCookie(headers, name) {
    const pairs = single(headers, "cookie")?.split(";").map(pair => pair.trim())
        .filter(pair => pair.split("=", 1)[0].trim() === name);
    if (!pairs?.length) return;
    if (pairs.length !== 1 || !pairs[0].startsWith(name + "=")) return null;
    const value = pairs[0].slice(name.length + 1);
    return opaque(value) ? value : null;
}

async function read(req, native) {
    const headers = req.headersDistinct;
    const length = single(headers, "content-length");
    const type = native ? "application/json" : "application/x-www-form-urlencoded";
    if (!/^[1-9]\d{0,3}$/.test(length ?? "") || Number(length) > 1024 ||
        single(headers, "content-type")?.toLowerCase().replace(/;\s*charset=utf-8$/, "") !== type) return;
    let body = "";
    for await (const chunk of req) {
        if (body.length + chunk.length > Number(length)) return;
        body += chunk.toString("latin1");
    }
    if (body.length !== Number(length) || !/^[ -~]+$/.test(body)) return;
    if (native) {
        const parsed = JSON.parse(body);
        // Canonical wire format: never accept duplicate or escaped field names.
        return JSON.stringify(parsed) === body ? parsed : undefined;
    }
    const form = new URLSearchParams(body);
    if (form.toString() === body && form.size === new Set(form.keys()).size) return Object.fromEntries(form);
}

const pairing = '<h1>Pair your Intercord app</h1><p>Only enter a code from your own device. You have two minutes from starting sign-in.</p>' +
    '<form method="post" action="/pair"><label>One-time code <input name="handle" autocomplete="off" ' +
    'spellcheck="false" required minlength="43" maxlength="43"></label><button>Continue</button></form>';

function html(content) {
    return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
        "<title>Intercord ID</title><main>" + content + "</main></html>";
}

// Trusted startup only. The session resolver must authenticate a server-owned
// __Host-IntercordIdentity session on each form, returning {subject,
// displayName, signal, profile?} or nothing. Abort that signal on logout, expiry or an
// account change. Use fresh independent secrets and a UTC millisecond clock.
// Neither the operator, the native request nor a form can choose an identity.
// With several destinations it must also return the one from `destinations`
// that the session was opened for. Such a session can approve no other.
const issuerOptions = ["issuer", "signingSeed", "memberKey", "verifySession", "now"];
const optionalOptions = ["destination", "destinations", "proofFormat"];

// Copy the reviewed list. One origin may serve several communities, and hosts
// may reuse a community ID, so only the pair is unique. A discovery domain
// names one operator. An error names the entry and field, but no value.
function readDestinations(options, issuer) {
    const listed = Object.hasOwn(options, "destinations") ? options.destinations : [options.destination];
    if (!Array.isArray(listed) || !listed.length || listed.length > destinationLimit) return;
    const pairs = new Set(), operators = new Map(), result = [];
    for (const entry of listed) {
        const { name, domain: discovery, origin, communityId } = entry ?? {};
        const pair = origin + "/" + communityId;
        const field = !site(origin) || origin === issuer ? "origin"
            : !domain(discovery) || (operators.get(discovery) ?? origin) !== origin ? "domain"
                : typeof communityId !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(communityId) ||
                    pairs.has(pair) ? "communityId"
                    : validLabel(name) ? undefined : "name";
        if (field) {
            throw Object.assign(new Error("Invalid issuer configuration"), { destination: { field, entry: result.length + 1 } });
        }
        pairs.add(pair);
        operators.set(discovery, origin);
        result.push(Object.freeze({ name, domain: discovery, origin, communityId }));
    }
    return Object.freeze(result);
}

export function createIntercordIssuer(options) {
    const { issuer, signingSeed, memberKey, verifySession, now } = options ?? {};
    // `icp1` is the PR-165-era expanded proof carrying `discord_id` under the
    // original domain, for rollback while dual-read gateways remain deployed.
    // It is never the pre-PR-165 eight-claim unbound format.
    const proofFormat = Object.hasOwn(options ?? {}, "proofFormat") ? options.proofFormat : "icp2";
    const validOptions = options && typeof options === "object" && !Array.isArray(options) &&
        Reflect.ownKeys(options).every(key => typeof key === "string" && [...issuerOptions, ...optionalOptions].includes(key)) &&
        issuerOptions.every(key => Object.hasOwn(options, key)) &&
        Object.hasOwn(options, "destination") !== Object.hasOwn(options, "destinations") &&
        ["icp1", "icp2"].includes(proofFormat);
    const destinations = validOptions && site(issuer) ? readDestinations(options, issuer) : undefined;
    if (!destinations ||
        ![signingSeed, memberKey].every(k => Buffer.isBuffer(k) && k.length === 32 && k.some(Boolean)) ||
        timingSafeEqual(signingSeed, memberKey) || [verifySession, now].some(f => typeof f !== "function" || types.isAsyncFunction(f))) {
        throw new Error("Invalid issuer configuration");
    }
    const aliasKey = createSecretKey(memberKey);
    // RFC 8410 Ed25519 PKCS#8 prefix followed by the 32-byte private seed.
    const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), signingSeed]);
    const signingKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    der.fill(0);
    const publicKey = Buffer.from(createPublicKey(signingKey).export({ format: "jwk" }).x, "base64url");
    const owners = new Map(), handles = new Map(), reviews = new Map();
    const handoffs = new Map(destinations.map(destination => [destination, createNativeHandoff({ now: clock })]));
    let last = 0, disposed = false;

    function retire(a) {
        if (owners.get(a.request.requestId) !== a) return;
        owners.delete(a.request.requestId);
        handles.delete(a.handle);
        reviews.delete(a.review);
        clearTimeout(a.timer);
        a.signal?.removeEventListener("abort", a.cancel);
        a.request.cancel();
    }

    function dispose() {
        disposed = true;
        for (const attempt of owners.values()) retire(attempt);
        for (const handoff of handoffs.values()) handoff.dispose();
    }

    function clock() {
        let ms;
        try {
            if (!disposed) ms = now();
            if (types.isPromise(ms)) ms.catch(() => {});
        } catch {
            // An unavailable clock invalidates every outstanding attempt.
        }
        if (!Number.isSafeInteger(ms) || ms <= 0 || ms < last || ms > Number.MAX_SAFE_INTEGER - lifetime) {
            dispose();
            return NaN;
        }
        last = ms;
        for (const a of owners.values()) {
            if (a.deadline <= ms || a.until <= performance.now() || a.signal?.aborted) retire(a);
        }
        return ms;
    }

    function issue(a, result, iat, exp) {
        if (!snowflake(result.subject)) throw new Error("Invalid identity");
        const { origin, communityId } = a.destination;
        // Scope the pseudonym independently of the rotating signing key.
        const scoped = JSON.stringify(["ic-member-v1", issuer, origin, communityId, result.subject]);
        const sub = "m_" + createHmac("sha256", aliasKey).update(scoped).digest("base64url");
        const claims = {
            iss: issuer, aud: origin, community_id: communityId, discord_id: result.subject,
            sub, jti: token(), iat, exp, intent: a.intent
        };
        const answer = { member_id: sub, origin, community_id: communityId, proof: signed(proofFormat, claims) };
        if (!a.profile) return answer;
        // A second statement, so that the proof stays as every gateway and client
        // knows it. It counts only together with the proof that has this `jti`.
        const { username, global_name, avatar } = a.profile;
        const statement = {
            iss: issuer, aud: origin, community_id: communityId, discord_id: result.subject,
            sub, jti: claims.jti, username, global_name, avatar
        };
        return { ...answer, profile: signed("ipr1", statement) };
    }

    // The prefix is signed too, so one kind of statement never passes as another.
    function signed(prefix, claims) {
        const input = prefix + "." + Buffer.from(JSON.stringify(claims)).toString("base64url");
        return input + "." + sign(null, Buffer.from(input), signingKey).toString("base64url");
    }

    // `asked` is whether the app can carry a profile. Apps from before cannot.
    async function native(path, fields, ms, send, deny, asked) {
        if (path === nativeStart) {
            if (!only(fields, ["origin", "community_id", "intent", "challenge"]) ||
                !["join", "resume"].includes(fields.intent) || !opaque(fields.challenge)) return deny();
            const destination = destinations.find(d => d.origin === fields.origin && d.communityId === fields.community_id);
            if (!destination) return deny();
            if ([...owners.values()].filter(a => a.destination === destination).length >= destinationCapacity) return deny(503);
            const owner = {};
            const request = handoffs.get(destination).begin(owner, destination, fields.challenge);
            if (!request) return deny(503);
            const handle = token();
            if (owners.has(request.requestId) || handles.has(handle) || handle === request.requestId) {
                request.cancel();
                return deny(503);
            }
            const a = {
                owner, destination, request, handle, asked, challenge: fields.challenge, intent: fields.intent, exchanges: 0,
                deadline: ms + lifetime, until: performance.now() + lifetime
            };
            a.cancel = () => retire(a);
            a.timer = setTimeout(a.cancel, lifetime).unref();
            owners.set(request.requestId, a);
            handles.set(handle, a);
            return send({ request_id: request.requestId, pairing_handle: handle });
        }

        if (!only(fields, ["request_id", "verifier"]) || !opaque(fields.request_id) || !opaque(fields.verifier)) return deny();
        const a = owners.get(fields.request_id);
        if (!a) return deny();
        if (!timingSafeEqual(digest(fields.verifier), Buffer.from(a.challenge, "base64url"))) {
            if (path === nativeRedeem && a.phase === "ready") retire(a);
            return deny();
        }
        if (path === nativeCancel) {
            retire(a);
            return send({ state: "cancelled" });
        }
        if (a.phase === "redeeming") return deny();
        if (a.phase !== "ready") return send({ state: "pending" });
        a.phase = "redeeming";
        try {
            const result = await handoffs.get(a.destination).redeem(a.owner, fields.request_id, fields.verifier);
            const iat = clock();
            if (!result || owners.get(fields.request_id) !== a || result.destination.origin !== a.destination.origin ||
                result.destination.communityId !== a.destination.communityId) return deny();
            // A slow or frozen wall clock must not extend the native approval.
            const remaining = Math.floor(a.until - performance.now());
            const exp = Math.min(a.deadline, iat + Math.min(60_000, remaining));
            return exp > iat ? send(issue(a, result, iat, exp)) : deny();
        } finally {
            retire(a);
        }
    }

    function browser(path, fields, headers, send, deny) {
        const credential = readCookie(headers, identityCookie);
        if (!credential) return deny();
        const session = verifySession(credential);
        if (types.isPromise(session)) session.catch(() => {});
        if (!session || !(session.signal instanceof AbortSignal) || session.signal.aborted || !validLabel(session.displayName) ||
            !snowflake(session.subject) || session.displayName.includes(session.subject) || !Number.isFinite(clock())) return deny();
        const approved = session.destination ?? (destinations.length === 1 ? destinations[0] : undefined);
        if (!handoffs.has(approved)) return deny();
        const reviewKey = readCookie(headers, reviewCookie);
        if (reviewKey === null) return deny();
        const previous = reviews.get(reviewKey);
        if (path === "/pair") {
            if (!only(fields, ["handle"]) || !opaque(fields.handle)) return deny();
            const a = handles.get(fields.handle);
            // Refuse before claiming, so a crossed code stays usable where it belongs.
            if (!a || a.destination !== approved) return deny();
            const { name, domain: discovery, origin, communityId } = approved;
            const review = token(), nonce = token();
            if (reviews.has(review)) return deny(503);
            if (previous) retire(previous);
            handles.delete(a.handle);
            a.handle = undefined;
            a.review = review;
            a.nonce = nonce;
            a.signal = session.signal;
            a.binding = digest(credential);
            a.subject = session.subject;
            // What this page shows is what gets signed, also if the session changes.
            const profile = a.asked && session.profile ? profileOf(session.profile) : undefined;
            const shared = profile ? disclosure(profile, label) : "";
            a.profile = shared ? profile : undefined;
            session.signal.addEventListener("abort", a.cancel, { once: true });
            reviews.set(review, a);
            const intent = a.intent === "join"
                ? "Approving here doesn't join you yet. The last step is in the Discord app: press Join there, unless you're already a member."
                : "Resume an existing membership only.";
            return send(html("<h1>Sign in to " + label(name) + "?</h1><p>Account: " + label(session.displayName) + "</p>" +
                "<p>Discovery domain: " + discovery + "</p>" +
                "<p>Operator: " + origin + "</p><p>Community: " + communityId + "</p><p>" + intent + "</p>" +
                "<p>The operator receives a community-specific membership ID and can read ordinary messages. " +
                "Your Discord user ID is the canonical public identity bound to that membership; " +
                "your Discord credentials are not shared. Cancel if you did not start this request.</p>" + shared +
                '<form method="post" action="/consent"><input type="hidden" name="nonce" value="' + nonce + '">' +
                '<button name="action" value="approve">Approve sign-in</button><button name="action" value="cancel">Cancel</button></form>'),
            reviewCookie + "=" + review + cookieFlags + "120");
        }

        const a = previous;
        if (!only(fields, ["nonce", "action"]) || !["approve", "cancel"].includes(fields.action) ||
            !a || a.destination !== approved || fields.nonce !== a.nonce || a.signal !== session.signal || a.subject !== session.subject ||
            !timingSafeEqual(a.binding, digest(credential))) return deny();
        reviews.delete(a.review);
        const clear = reviewCookie + "=" + cookieFlags + "0";
        if (fields.action === "cancel") {
            retire(a);
            return send(html("<h1>Sign-in cancelled</h1>"), clear);
        }
        try {
            a.request.publish(approved, a.subject);
            a.subject = undefined;
            a.phase = "ready";
            return send(html("<h1>Last step: go back to Discord</h1><p>Open the Discord app and press Join there. " +
                "If you're already a member, there's nothing to press.</p>"), clear);
        } catch {
            retire(a);
            return deny();
        }
    }

    async function handler(req, res) {
        const { socket, url, method, headersDistinct: headers } = req;
        const isNative = [nativeStart, nativeCancel, nativeRedeem].includes(url);
        function respond(status, body, cookie) {
            if (res.destroyed || res.headersSent) return;
            const json = typeof body !== "string";
            res.writeHead(status, {
                "Content-Type": (json ? "application/json" : "text/html") + "; charset=utf-8",
                "Cache-Control": "no-store", "Referrer-Policy": json ? "no-referrer" : "same-origin",
                "Content-Security-Policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
                "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
                ...(cookie ? { "Set-Cookie": cookie } : {})
            });
            res.end(json ? JSON.stringify(body) : body);
        }
        const send = (body, cookie) => respond(200, body, cookie);
        const deny = (status = 403) => respond(status, isNative ? { state: "denied" } : html("Sign-in unavailable."));
        try {
            if (!(socket instanceof TLSSocket) || !socket.encrypted || !["TLSv1.2", "TLSv1.3"].includes(socket.getProtocol()) ||
                socket.servername !== issuer.slice(8) || single(headers, "host") !== socket.servername || req.httpVersion !== "1.1" ||
                headers.authorization || headers["content-encoding"] || headers["transfer-encoding"] || headers.upgrade || headers.expect) return deny();
            if (disposed) return deny(503);
            if (method === "GET" && url === "/pair") return send(html(pairing));
            if (method !== "POST" || (!isNative && url !== "/pair" && url !== "/consent")) return deny(400);
            if (isNative ? headers.origin || headers.cookie || Object.keys(headers).some(k => k.startsWith("sec-fetch-"))
                : single(headers, "origin") !== issuer) return deny();
            const fields = await read(req, isNative);
            if (!fields || res.destroyed) return deny(400);
            const ms = clock();
            if (!Number.isFinite(ms)) return deny(503);
            if (isNative) return await native(url, fields, ms, send, deny, single(headers, "intercord-profile") === "1");
            return browser(url, fields, headers, send, deny);
        } catch {
            return deny(400);
        }
    }

    // The destination of a live, unclaimed pairing code. Does not claim it.
    function locate(handle) {
        return Number.isFinite(clock()) ? handles.get(handle)?.destination : undefined;
    }

    // Whether the app behind a live, unclaimed pairing code asked for a profile.
    function asks(handle) {
        return !!locate(handle) && handles.get(handle).asked;
    }

    // Count one Discord exchange against a live, unclaimed pairing code.
    function spend(handle) {
        if (!locate(handle)) return false;
        const a = handles.get(handle);
        if (a.exchanges >= exchangeLimit) return false;
        a.exchanges++;
        return true;
    }

    return Object.freeze({ handler, publicKey, dispose, destinations, locate, asks, spend });
}
