import assert from "node:assert/strict";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { once } from "node:events";
import { request } from "node:https";
import { connect } from "node:net";
import { test } from "node:test";

import { startIdentity } from "../src/startIdentity.mjs";
import { browser, challenge, discord, enterCode, host, issuer, local, materials, pairingCode, provider, random, scope } from "./productPeer.mjs";

const beginCookie = "__Host-IntercordBegin";
const identityCookie = "__Host-IntercordIdentity";
const aliceId = "810000000000000001";
const bobId = "810000000000000002";
const noLeaks = source => assert.ok(!/81000000000000000|access_token|refresh_token|code_verifier|request_id|pairing_handle|icp1\.|icp2\./.test(source));

function canonicalBytes(value, size) {
    assert.equal(typeof value, "string");
    const bytes = Buffer.from(value, "base64url");
    assert.ok(bytes.length === size && bytes.toString("base64url") === value);
    return bytes;
}

function checkRedemption(body, publicKey, intent, expectedDiscordId, proofFormat = "icp2") {
    assert.ok(proofFormat === "icp1" || proofFormat === "icp2");
    const result = JSON.parse(body);
    assert.deepEqual(Object.keys(result).sort(), ["community_id", "member_id", "origin", "proof"]);
    assert.ok(JSON.stringify(result) === body && !/81000000000000000|@alice|@bob/.test(body));
    const { member_id, origin, community_id, proof } = result;
    assert.ok(origin === scope.origin && community_id === scope.community_id);
    assert.ok(typeof member_id === "string" && member_id.startsWith("m_"));
    canonicalBytes(member_id.slice(2), 32);
    assert.equal(typeof proof, "string");
    const parts = proof.split(".");
    const [prefix, payload, signature] = parts;
    const other = proofFormat === "icp2" ? "icp1" : "icp2";
    assert.ok(parts.length === 3 && prefix === proofFormat);
    assert.ok(verify(null, Buffer.from(prefix + "." + payload), publicKey, canonicalBytes(signature, 64)));
    assert.ok(!verify(null, Buffer.from(other + "." + payload), publicKey, canonicalBytes(signature, 64)));

    const claims = JSON.parse(Buffer.from(payload, "base64url"));
    assert.deepEqual(Object.keys(claims), ["iss", "aud", "community_id", "discord_id", "sub", "jti", "iat", "exp", "intent"]);
    const json = JSON.stringify(claims);
    assert.ok(Buffer.from(json).toString("base64url") === payload);
    assert.ok(!/access_token|refresh_token|code_verifier|request_id|pairing_handle|@alice|@bob/.test(json));
    assert.ok(!/81000000000000000/.test(JSON.stringify({ ...claims, discord_id: undefined })));
    assert.ok(claims.iss === issuer && claims.aud === origin && claims.community_id === community_id &&
        claims.sub === member_id && claims.intent === intent);
    assert.ok(typeof claims.discord_id === "string" && /^[1-9][0-9]{0,19}$/.test(claims.discord_id) &&
        BigInt(claims.discord_id) < 1n << 64n);
    if (expectedDiscordId !== undefined) assert.equal(claims.discord_id, expectedDiscordId);
    // A short username can occur by chance inside any opaque identifier.
    canonicalBytes(claims.jti, 32);
    assert.ok(Number.isSafeInteger(claims.iat) && Number.isSafeInteger(claims.exp) &&
        claims.iat > 0 && claims.exp > claims.iat && claims.exp - claims.iat <= 60_000);
    return claims;
}

test("redemption allows incidental names in opaque IDs but accepts only the canonical Discord ID claim", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const opaque = word => ("Q_" + word).padEnd(43, "A");
    const member_id = "m_" + opaque("alice");
    function check(overrides = {}, extra = {}) {
        const claims = {
            iss: issuer, aud: scope.origin, community_id: scope.community_id,
            discord_id: aliceId, sub: member_id,
            jti: opaque("bob"), iat: 1700000000000, exp: 1700000060000, intent: "join", ...overrides
        };
        const input = "icp2." + Buffer.from(JSON.stringify(claims)).toString("base64url");
        const proof = input + "." + sign(null, Buffer.from(input), privateKey).toString("base64url");
        checkRedemption(JSON.stringify({ ...scope, member_id, proof, ...extra }), publicKey, "join");
    }
    check();
    check({ discord_id: "1" });
    check({ discord_id: "18446744073709551615" });
    const other = "m_" + opaque("bob");
    check({ sub: other, jti: opaque("alice") }, { member_id: other });
    for (const leak of [
        { username: "alice" }, { access_token: opaque("secret") }, { aud: "bob" }, { sub: "alice" },
        { jti: "bob" }, { jti: opaque("810000000000000001") }, { jti: opaque("access_token") },
        { jti: opaque("bob").slice(0, -1) + "B" }, { iat: "1700000000000" },
        { discord_id: undefined }, { discord_id: null }, { discord_id: 810_000_000_000_000 },
        { discord_id: "" }, { discord_id: "0" }, { discord_id: "0810000000000000001" },
        { discord_id: "-810000000000000001" }, { discord_id: "+810000000000000001" },
        { discord_id: " 810000000000000001" }, { discord_id: "810000000000000001 " },
        { discord_id: "81000000000000000a" }, { discord_id: "100000000000000000000" },
        { discord_id: "18446744073709551616" }
    ]) assert.throws(() => check(leak), assert.AssertionError);
    assert.throws(() => check({}, { username: "bob" }), assert.AssertionError);
    assert.throws(() => check({ sub: "m_alice" }, { member_id: "m_alice" }), assert.AssertionError);
});

async function setup(t, options = {}) {
    const { ca, config, keys, publicKey } = materials();
    if (options.proofFormat !== undefined) config.proofFormat = options.proofFormat;
    const proofFormat = options.proofFormat ?? "icp2";
    const peer = await provider(t, config.clientId);
    const app = await startIdentity(config, keys);
    t.after(app.close);
    for (const input of Object.values(keys)) input.fill(0);

    const client = { ca, port: app.port };
    const json = (route, obj) => local(client, "/v1/native/" + route, { "content-type": "application/json" }, JSON.stringify(obj));

    async function begin(intent = "join") {
        const verifier = random();
        const result = await json("attempts", { ...scope, challenge: challenge(verifier), intent });
        assert.equal(result.status, 200);
        const { request_id, pairing_handle: handle } = JSON.parse(result.body);
        const redeem = () => json("redeem", { request_id, verifier });
        async function finish(expectedDiscordId) {
            const response = await redeem();
            assert.equal(response.status, 200);
            assert.ok(!response.headers["set-cookie"]);
            const claims = checkRedemption(response.body, publicKey, intent, expectedDiscordId, proofFormat);
            assert.ok(![request_id, handle, verifier].includes(claims.jti));
            assert.equal((await redeem()).status, 403);
            return claims;
        }
        return { handle, redeem, finish, fields: { request_id, verifier } };
    }

    async function prompt(actor) {
        const b = browser(client);
        const first = await enterCode(b, await pairingCode(client));
        assert.ok(first.status === 200 && first.nonce && first.body.includes('action="/sign-in"') &&
            !first.body.includes('name="handle"') && first.body.includes("Retro &amp; Friends"));
        const redirect = await b.page("/sign-in", { nonce: first.nonce });
        assert.ok(redirect.status === 303 && redirect.body === "");
        noLeaks(redirect.location);
        const path = await peer.authorize(redirect.location, actor);
        return { ...b, path, nonce: first.nonce };
    }

    async function login(actor) {
        const b = await prompt(actor);
        const old = b.jar.get(beginCookie);
        const result = await b.page(b.path);
        assert.ok(result.status === 303 && result.location === "/pair" && !result.body &&
            !b.jar.has(beginCookie) && b.jar.get(identityCookie) && b.jar.get(identityCookie) !== old);
        noLeaks(JSON.stringify(result.headers));
        const posted = await b.page("/pair");
        assert.ok(posted.nonce && posted.body.includes("@" + actor) && posted.body.includes('name="handle"'));
        noLeaks(posted.body);
        return { ...b, signOut: () => b.page("/sign-out", { nonce: posted.nonce }) };
    }

    async function pair(b, a, actor) {
        const review = await b.page("/pair", { handle: a.handle });
        assert.ok(review.status === 200 && review.nonce && review.body.includes("@" + actor) &&
            review.body.includes(scope.origin) && review.body.includes(scope.community_id) && !review.body.includes(a.handle));
        noLeaks(review.body);
        assert.ok(JSON.parse((await a.redeem()).body).state === "pending");
        return (action = "approve") => b.page("/consent", { nonce: review.nonce, action });
    }

    return { app, client, peer, begin, prompt, login, pair };
}

test("product TLS sign-in: separate browser accounts, consent, one-use signed proof and stable pseudonyms", async t => {
    const { peer, begin, login, pair } = await setup(t);
    const [one, two] = await Promise.all([begin(), begin("resume")]);
    const [alice, bob] = await Promise.all([login("alice"), login("bob")]);
    const approve = await pair(alice, one, "alice");
    const resume = await pair(bob, two, "bob");
    for (const confirm of [approve, resume]) {
        const result = await confirm();
        assert.ok(result.status === 200 && result.body.includes("go back to Discord") && result.body.includes("press Join"));
        noLeaks(result.body);
        assert.equal((await confirm()).status, 403);
    }
    const a = await one.finish(aliceId), b = await two.finish(bobId);
    assert.ok(a.sub !== b.sub && a.jti !== b.jti);
    assert.ok(a.discord_id === aliceId && b.discord_id === bobId);
    const prior = alice.jar.get(identityCookie);
    assert.ok((await alice.signOut()).location === "/pair" && alice.jar.size === 0);
    const again = await login("alice");
    assert.ok(again.jar.get(identityCookie) !== prior);
    const next = await begin("resume");
    await (await pair(again, next, "alice"))();
    const c = await next.finish(aliceId);
    assert.ok(c.sub === a.sub && c.discord_id === a.discord_id && c.jti !== a.jti);
    assert.deepEqual(peer.stats, { authorize: 3, grant: 3, profile: 3, rejected: 0, aborted: 0 });
});

test("icp1 rollback mode keeps PR-165-era bound claims under the original signature domain", async t => {
    const { begin, login, pair } = await setup(t, { proofFormat: "icp1" });
    const alice = await login("alice");
    const attempt = await begin("join");
    await (await pair(alice, attempt, "alice"))();
    const claims = await attempt.finish(aliceId);
    assert.equal(claims.discord_id, aliceId);
});

test("browser start, logout and pairing require a signed live session and same-origin intent", async t => {
    const { client, peer, begin } = await setup(t);
    const b = browser(client);
    const a = await begin();
    for (const [fields, extra] of [
        [{ handle: random() }], [{ handle: a.handle, nonce: random() }], [{ handle: a.handle }, { origin: scope.origin }],
        [{ handle: a.handle }, { origin: "null" }], [{ handle: a.handle }, { "content-type": "text/plain" }]
    ]) assert.ok((await b.page("/pair", fields, extra)).status === 403 && !b.jar.size);
    const first = await enterCode(b, a.handle);
    assert.equal((await b.page("/sign-in", { nonce: first.nonce }, { origin: scope.origin })).status, 403);
    assert.equal((await b.page("/sign-in", { nonce: random() })).status, 403);
    assert.equal((await b.page("/sign-in", { nonce: first.nonce, actor: "alice" })).status, 403);
    assert.equal((await b.page("/sign-in", { nonce: first.nonce }, { cookie: beginCookie + "=" + random() })).status, 403);
    assert.equal((await b.page("/pair", null, { host: "other.unregisteredzone" })).status, 403);
    assert.equal((await b.page("/sign-in", { nonce: first.nonce })).status, 303);
    assert.equal((await b.page("/sign-in", { nonce: first.nonce })).status, 403);
    const pending = await b.page("/pair");
    assert.ok(pending.nonce && pending.nonce !== first.nonce);
    assert.equal((await b.page("/sign-out", { nonce: first.nonce })).status, 403);
    assert.equal((await b.page("/sign-out", { nonce: pending.nonce })).status, 303);
    assert.equal(peer.stats.grant, 0);
});

test("a callback is single-claim, issuer-pinned, browser-bound and never reflects the authorization result", async t => {
    const { peer, prompt } = await setup(t);
    const [a, b] = await Promise.all([prompt("alice"), prompt("bob")]);
    const failure = res => assert.ok(res.location === "/failed" && res.body === "");
    failure(await b.page(a.path));
    failure(await a.page(a.path + "&state=" + random()));
    assert.equal(peer.stats.grant, 0);
    const oldCookie = beginCookie + "=" + a.jar.get(beginCookie);
    const concurrent = await Promise.all([a.page(a.path), a.page(a.path)]);
    assert.ok(concurrent.some(r => r.location === "/pair") && concurrent.some(r => r.location === "/failed"));
    failure(await a.page(a.path, null, { cookie: oldCookie }));
    failure(await b.page(b.path.replace(encodeURIComponent(discord), encodeURIComponent(scope.origin))));
    failure(await b.page(b.path));
    assert.ok(!b.jar.has(identityCookie));
    assert.ok(peer.stats.grant === 1 && peer.stats.profile === 1);
});

test("a cancelled, malformed or untrusted provider response never produces an identity", async t => {
    const { peer, prompt } = await setup(t);
    for (const mode of ["cancel", "scope", "duplicate", "redirect", "ambiguous", "bot", "oversized"]) {
        peer.control.mode = mode;
        const b = await prompt("alice");
        const path = mode === "cancel" ? b.path.replace(/code=[^&]+/, "error=access_denied") : b.path;
        const res = await b.page(path);
        assert.ok(res.location === "/failed" && !res.body && !b.jar.has(identityCookie), mode);
        assert.ok((await b.page(b.path)).location === "/failed" && !b.jar.has(identityCookie), mode);
        const again = await b.page("/pair");
        assert.ok(again.status === 200 && again.body.includes('name="handle"') && !again.nonce);
    }
    assert.deepEqual(peer.stats, { authorize: 7, grant: 6, profile: 3, rejected: 0, aborted: 0 });
});

test("provider lifetime must be a positive safe JSON integer before OAuth normalization", async t => {
    const { peer, prompt } = await setup(t);
    const invalid = ["300", "300s", [300], {}, false, null, undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1];
    for (const expiresIn of invalid) {
        peer.control.expiresIn = expiresIn;
        const b = await prompt("alice");
        const result = await b.page(b.path);
        assert.ok(result.location === "/failed" && !result.body && !b.jar.has(identityCookie));
        assert.ok((await b.page(b.path)).location === "/failed" && !b.jar.has(identityCookie));
    }
    assert.deepEqual(peer.stats, { authorize: invalid.length, grant: invalid.length, profile: 0, rejected: 0, aborted: 0 });
});

test("revocation cancels only this session's pending and prepared native sign-ins", async t => {
    const { client, begin, login, pair } = await setup(t);
    const alice = await login("alice"), bob = await login("bob");
    const ready = await begin(), review = await begin(), active = await begin();
    const previous = alice.jar.get(identityCookie);
    assert.equal((await (await pair(alice, ready, "alice"))()).status, 200);
    const confirm = await pair(alice, review, "alice");
    const other = await pair(bob, active, "bob");
    assert.equal((await alice.signOut()).status, 303);
    assert.equal((await ready.redeem()).status, 403);
    assert.equal((await review.redeem()).status, 403);
    assert.equal((await confirm()).status, 403);
    const stale = browser(client);
    stale.jar.set(identityCookie, previous);
    assert.equal((await stale.page("/pair", { handle: active.handle })).status, 403);
    assert.equal((await other()).status, 200);
    await active.finish();
});

test("browser sign-out aborts an exchange still waiting on the profile", { timeout: 10_000 }, async t => {
    const { peer, prompt } = await setup(t);
    peer.control.mode = "hold";
    const a = await prompt("alice");
    const callback = a.page(a.path);
    await peer.waiting.promise;
    const active = await a.page("/pair");
    assert.equal((await a.page("/sign-out", { nonce: active.nonce })).status, 303);
    const result = await callback;
    peer.hold.resolve();
    assert.ok(result.location === "/failed" && !a.jar.has(identityCookie) && peer.stats.aborted === 1);
});

test("a timed-out profile body is cancelled even when the reader ignores the abort signal", { timeout: 5000 }, async t => {
    const { peer, prompt } = await setup(t);
    peer.control.mode = "stall";
    const pending = await prompt("bob");
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const deadline = new AbortController();
    t.mock.method(AbortSignal, "timeout", ms => ms === 10_000 ? deadline.signal : timeout(ms));
    const result = pending.page(pending.path);
    await peer.waiting.promise;
    deadline.abort();
    assert.ok((await result).location === "/failed" && !pending.jar.has(identityCookie) && peer.stats.aborted === 1);
});

test("each approval expires with its browser's provider grant, not the cookie's advertised maximum", async t => {
    const { peer, begin, login, pair } = await setup(t);
    const bob = await login("bob"), active = await begin();
    await (await pair(bob, active, "bob"))();
    peer.control.expiresIn = 1;
    const alice = await login("alice"), short = await begin();
    await (await pair(alice, short, "alice"))();
    const now = Date.now.bind(Date);
    t.mock.method(Date, "now", () => now() + 1001);
    assert.equal((await short.redeem()).status, 403);
    const expired = await alice.page("/pair");
    assert.ok(expired.body.includes('name="handle"') && !expired.body.includes("@alice"));
    await active.finish();
});

test("a clock discontinuity retires all outstanding approvals instead of extending them", { timeout: 10_000 }, async t => {
    const { app, client, login, pair, begin } = await setup(t);
    const a = await login("alice");
    const attempt = await begin(), other = await begin();
    for (const item of [attempt, other]) assert.equal((await (await pair(a, item, "alice"))()).status, 200);
    // Connect before the jump, but redeem after the clock has recovered.
    const body = JSON.stringify(other.fields);
    const late = request({
        host: "127.0.0.1", servername: host, port: client.port, ca: client.ca, path: "/v1/native/redeem", method: "POST",
        headers: { host, "content-type": "application/json", "content-length": Buffer.byteLength(body) }, agent: false
    });
    late.flushHeaders();
    const [socket] = await once(late, "socket");
    await once(socket, "secureConnect");
    // A silent connection must not keep the failed service alive.
    const silent = connect(client.port, "127.0.0.1").on("error", () => {});
    t.after(() => silent.destroy());
    await once(silent, "connect");
    const fixed = Date.now() - 3000;
    const clock = t.mock.method(Date, "now", () => fixed);
    try {
        assert.equal((await attempt.redeem()).status, 403);
    } finally {
        clock.mock.restore();
    }
    late.end(body);
    const [denied] = await once(late, "response");
    denied.resume();
    assert.ok([403, 503].includes(denied.statusCode));
    await assert.rejects(a.page("/pair"), { code: "ECONNREFUSED" });
    assert.equal(await app.closed, "unavailable");
});

test("product startup requires a separate reviewed issuer, private inputs, matching TLS and signing pins", async () => {
    const { config, keys } = materials();
    const fails = async (configChange, keyChange) => {
        await assert.rejects(startIdentity({ ...config, ...configChange }, { ...keys, ...keyChange }), /Identity startup rejected/);
    };
    for (const change of [
        { issuer: config.origin }, { issuer: "https://id.intercord.test" }, { issuer: "https://other.unregisteredzone" },
        { origin: issuer }, { origin: "https://127.0.0.1" }, { domain: issuer.slice(8) }, { mode: "fixture" },
        { redirectUri: issuer + "/" }, { provider: issuer }, { clientSecret: "unsupported" }, { clientId: "0" },
        { port: 443 }, { publicKeySha256: "0".repeat(64) }, { tlsSha256: "0".repeat(64) },
        { proofFormat: "icp0" }, { proofFormat: "icp1-bound" }, { proofFormat: null }, { proofFormat: undefined }
    ]) await fails(change);
    await fails({}, { sessionKey: keys.memberKey });
    await fails({}, { signingSeed: Buffer.alloc(32) });
    await fails({}, { memberKey: Buffer.alloc(16) });
    await fails({}, { key: materials().keys.key });
    await fails({}, { actor: "alice" });
});
