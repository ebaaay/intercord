// Test-only loopback peers. The production service never imports this module.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:https";
import { text } from "node:stream/consumers";

import { ephemeralTls } from "./ephemeralTls.mjs";
import { revocationPeer } from "./revocationPeer.mjs";

export const host = "signin.unregisteredzone";
export const issuer = "https://" + host;
export const callback = "/oauth/discord/callback";
export const discord = "https://discord.com";
export const scope = { origin: "https://host.unregisteredzone", community_id: "0194ad36-298f-7b7a-aee5-a860e50fef23" };
export const random = () => randomBytes(32).toString("base64url");
export const challenge = verifier => createHash("sha256").update(verifier).digest("base64url");
const hash = data => createHash("sha256").update(data).digest("hex");

export function materials() {
    const { ca, cert, key } = ephemeralTls(host);
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const signingSeed = Buffer.from(privateKey.export({ format: "jwk" }).d, "base64url");
    const config = {
        mode: "provider", issuer, origin: scope.origin, communityId: scope.community_id, name: "Retro & Friends",
        domain: "games.unregisteredzone", clientId: "111222333444555666", port: 0,
        tlsSha256: hash(new X509Certificate(cert).raw),
        publicKeySha256: hash(Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url"))
    };
    return { config, keys: { signingSeed, memberKey: randomBytes(32), sessionKey: randomBytes(32), cert, key }, ca, publicKey };
}

export async function local({ ca, port, socketPath, servername = host }, path, headers = {}, body = "", signal) {
    const req = request({
        host: "127.0.0.1", servername, port, socketPath, ca, path, method: body ? "POST" : "GET",
        headers: { host: servername, ...headers, "content-length": Buffer.byteLength(body) },
        signal: signal ?? AbortSignal.timeout(5000), agent: false
    });
    req.end(body);
    const [res] = await once(req, "response");
    return { status: res.statusCode, headers: res.headers, body: await text(res) };
}

export function browser(client) {
    const jar = new Map();
    const origin = "https://" + (client.servername ?? host);
    async function page(url, fields, extra = {}) {
        const headers = fields ? { origin, "content-type": "application/x-www-form-urlencoded" } : {};
        if (jar.size) headers.cookie = [...jar].map(([key, value]) => key + "=" + value).join("; ");
        const body = fields ? new URLSearchParams(fields).toString() : "";
        const res = await local(client, url, { ...headers, ...extra }, body);
        assert.ok(res.headers["cache-control"] === "no-store" && !res.headers["access-control-allow-origin"]);
        if (res.headers.location) assert.equal(res.headers["referrer-policy"], "no-referrer");
        for (const entry of res.headers["set-cookie"] ?? []) {
            assert.ok(entry.startsWith("__Host-") && entry.includes("Path=/; Secure; HttpOnly; SameSite="));
            const [key, value] = entry.split(";")[0].split("=");
            if (value) jar.set(key, value);
            else jar.delete(key);
        }
        return { ...res, location: res.headers.location, nonce: res.body.match(/name="nonce" value="([\w-]{43})"/)?.[1] };
    }
    return { page, jar };
}

// Start a sign-in in the app and return its one-time code.
export async function pairingCode(client, target = scope) {
    const body = JSON.stringify({ origin: target.origin, community_id: target.community_id, challenge: challenge(random()), intent: "join" });
    const result = await local(client, "/v1/native/attempts", { "content-type": "application/json" }, body);
    assert.equal(result.status, 200);
    return JSON.parse(result.body).pairing_handle;
}

// Open the page, enter the code and return the page before Discord. Opening it
// takes nothing: the service sets no cookie before it has seen a live code.
export async function enterCode(b, code) {
    const blank = await b.page("/pair");
    assert.ok(blank.status === 200 && blank.body.includes('name="handle"') && !blank.nonce && !blank.headers["set-cookie"]);
    const chosen = await b.page("/pair", { handle: code });
    assert.ok(chosen.status === 303 && chosen.location === "/pair");
    return b.page("/pair");
}

// A browser supplies a test account only to the simulated authorization server.
// The product transport has no configurable provider, fixture switch or user.
export async function provider(t, clientId, site = issuer, { received, bobId = "810000000000000002", usernames, extraPeople = [] } = {}) {
    const { ca, cert, key } = ephemeralTls("discord.com");
    const codes = new Map(), tokens = new Map(), challenges = new Set();
    // Every secret of an exchange, so that a caller can look for leaks.
    const secrets = new Set();
    const people = new Map([
        ["alice", { id: "810000000000000001", username: usernames?.alice ?? "alice" }],
        ["bob", { id: bobId, username: usernames?.bob ?? "bob" }],
        ...extraPeople
    ]);
    const stats = { authorize: 0, grant: 0, profile: 0, rejected: 0, aborted: 0 };
    const hold = Promise.withResolvers(), waiting = Promise.withResolvers();
    const control = { mode: "ok" };
    const revocation = revocationPeer(control, clientId);
    const service = createServer({ cert, key }, async (req, res) => {
        recordRequest(received, req);
        const fail = () => {
            stats.rejected++;
            res.writeHead(400);
            res.end();
        };
        function answer(data, status = 200) {
            res.writeHead(status, { "content-type": "application/json" });
            res.end(typeof data === "string" ? data : JSON.stringify(data));
        }
        const { headers, method, url } = req;
        if (headers.host !== "discord.com" || headers.cookie || headers.referer) return fail();
        if (method === "GET" && url.startsWith("/api/oauth2/authorize?")) {
            const query = new URL(url, discord).searchParams;
            const person = people.get(headers["x-fixture-user"]);
            if (!person || query.size !== 8 || query.get("client_id") !== clientId ||
                query.get("redirect_uri") !== site + callback || query.get("response_type") !== "code" ||
                query.get("scope") !== "identify" || query.get("prompt") !== "consent" ||
                query.get("code_challenge_method") !== "S256" || !/^[\w-]{43}$/.test(query.get("code_challenge")) ||
                challenges.has(query.get("code_challenge")) ||
                !/^[\w-]{43}$/.test(query.get("state"))) return fail();
            stats.authorize++;
            challenges.add(query.get("code_challenge"));
            secrets.add(query.get("state"));
            if (headers["x-fixture-decision"] === "cancel") {
                const q = new URLSearchParams({
                    error: "access_denied", error_description: "The resource owner or authorization server denied the request",
                    iss: discord, state: query.get("state")
                });
                res.writeHead(303, { location: site + callback + "?" + q });
                return res.end();
            }
            const code = random();
            secrets.add(code);
            codes.set(code, { person, digest: query.get("code_challenge") });
            const q = new URLSearchParams({ code, iss: discord, state: query.get("state") });
            res.writeHead(303, { location: site + callback + "?" + q });
            return res.end();
        }
        if (headers["x-fixture-user"] || !headers["user-agent"]?.startsWith("DiscordBot (")) return fail();
        if (method === "POST" && url === "/api/oauth2/token") {
            stats.grant++;
            const fields = new URLSearchParams(await text(req));
            const verifier = fields.get("code_verifier");
            if (verifier) secrets.add(verifier);
            const record = codes.get(fields.get("code"));
            codes.delete(fields.get("code"));
            if (!record || headers.authorization || headers["content-type"] !== "application/x-www-form-urlencoded" ||
                fields.size !== 5 || fields.get("grant_type") !== "authorization_code" || fields.get("client_id") !== clientId ||
                fields.get("redirect_uri") !== site + callback || challenge(verifier ?? "") !== record.digest) return fail();
            const token = random();
            tokens.set(token, record.person);
            const grant = { access_token: token, scope: "identify", token_type: "Bearer", expires_in: 300, refresh_token: random() };
            for (const secret of [token, grant.refresh_token]) secrets.add(secret);
            if (control.mode === "scope") grant.scope = "identify email";
            if (Object.hasOwn(control, "expiresIn")) grant.expires_in = control.expiresIn;
            await revocation.issue(grant);
            if (control.grant) return control.grant(grant, answer, res);
            if (control.mode === "duplicate") return answer('{"scope":"other",' + JSON.stringify(grant).slice(1));
            if (control.mode === "redirect") return answer(grant, 302);
            return answer(grant);
        }
        if (method === "GET" && url === "/api/v10/users/@me") {
            stats.profile++;
            const token = headers.authorization?.match(/^Bearer ([\w-]{43})$/)?.[1];
            const person = tokens.get(token);
            if (!person) return fail();
            tokens.delete(token);
            if (control.mode === "hold") {
                waiting.resolve();
                await hold.promise;
            }
            if (revocation.ended(token)) return fail();
            if (control.mode === "bot") return answer({ ...person, bot: true });
            if (control.mode === "oversized") return answer({ ...person, text: "x".repeat(65_536) });
            if (control.mode === "ambiguous") return answer('{"id":"101",' + JSON.stringify(person).slice(1));
            return answer(person);
        }
        if (method === "POST" && url === "/api/oauth2/token/revoke") return revocation.handle(req, res, fail);
        fail();
    });
    service.listen(0, "127.0.0.1");
    await once(service, "listening");
    const peer = { ca, port: service.address().port, servername: "discord.com" };
    t.after(async () => {
        hold.resolve();
        service.closeAllConnections();
        await service[Symbol.asyncDispose]();
    });
    t.mock.method(globalThis, "fetch", async (url, init) => {
        if (![discord + "/api/oauth2/token", discord + "/api/oauth2/token/revoke", discord + "/api/v10/users/@me"].includes(url) ||
            init.redirect !== "manual" || init.credentials !== "omit" || !init.signal) throw new Error("Unexpected network");
        const { pathname } = new URL(url);
        try {
            const result = await local(peer, pathname, init.headers, init.body?.toString(), init.signal);
            const stall = control.mode === "stall" && pathname === "/api/v10/users/@me";
            const body = stall ? new ReadableStream({
                start(controller) { controller.enqueue(Buffer.from(result.body)); },
                pull() { waiting.resolve(); },
                cancel() { stats.aborted++; }
            }) : result.body;
            return Object.defineProperty(new Response(body, { status: result.status, headers: result.headers }), "url", { value: url });
        } catch {
            if (init.signal.aborted) stats.aborted++;
            throw new Error("Test exchange stopped");
        }
    });
    async function authorize(location, actor, decision = "approve") {
        const url = new URL(location);
        assert.ok(url.origin + url.pathname === discord + "/api/oauth2/authorize");
        const result = await local(peer, url.pathname + url.search, { "x-fixture-user": actor, "x-fixture-decision": decision });
        assert.equal(result.status, 303);
        assert.ok(result.headers.location.startsWith(site + callback + "?"));
        return result.headers.location.slice(site.length);
    }
    return { authorize, stats, control, waiting, hold, secrets };
}

export function recordRequest(received, req) {
    if (!received) return;
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => received.push([req.method, req.url, req.rawHeaders, req.rawTrailers, Buffer.concat(chunks).toString()]));
}
