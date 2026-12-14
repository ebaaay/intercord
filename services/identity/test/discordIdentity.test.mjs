import assert from "node:assert/strict";
import { verify } from "node:crypto";
import { test } from "node:test";

import { startIdentity } from "../src/startIdentity.mjs";
import { browser, challenge, discord, issuer, local, materials, provider, random, scope } from "./productPeer.mjs";

const beginCookie = "__Host-IntercordBegin";
const identityCookie = "__Host-IntercordIdentity";
const noLeaks = source => assert.ok(!/81000000000000000|access_token|refresh_token|code_verifier|request_id|pairing_handle|icp1\./.test(source));

async function setup(t) {
    const { ca, config, keys, publicKey } = materials();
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
        async function finish() {
            const response = await redeem();
            assert.equal(response.status, 200);
            assert.ok(!response.headers["set-cookie"] && !/81000000000000000|@alice|@bob/.test(response.body));
            const { member_id, origin, community_id, proof } = JSON.parse(response.body);
            assert.ok(origin === scope.origin && community_id === scope.community_id && /^m_[\w-]{43}$/.test(member_id));
            const [version, payload, signature] = proof.split(".");
            assert.ok(version === "icp1" && verify(null, Buffer.from(version + "." + payload), publicKey, Buffer.from(signature, "base64url")));
            const claims = JSON.parse(Buffer.from(payload, "base64url"));
            assert.ok(claims.iss === issuer && claims.aud === origin && claims.community_id === community_id &&
                claims.sub === member_id && claims.intent === intent && claims.exp > claims.iat && claims.exp - claims.iat <= 60_000);
            assert.ok(!/81000000000000000|alice|bob|access_token/.test(JSON.stringify(claims)));
            assert.equal((await redeem()).status, 403);
            return claims;
        }
        return { handle, redeem, finish };
    }

    async function prompt(actor) {
        const b = browser(client);
        const first = await b.page("/pair");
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

    return { client, peer, begin, prompt, login, pair };
}

test("product TLS sign-in: separate browser accounts, consent, one-use signed proof and stable pseudonyms", async t => {
    const { peer, begin, login, pair } = await setup(t);
    const [one, two] = await Promise.all([begin(), begin("resume")]);
    const [alice, bob] = await Promise.all([login("alice"), login("bob")]);
    const approve = await pair(alice, one, "alice");
    const resume = await pair(bob, two, "bob");
    for (const confirm of [approve, resume]) {
        const result = await confirm();
        assert.ok(result.status === 200 && result.body.includes("Return to Intercord"));
        noLeaks(result.body);
        assert.equal((await confirm()).status, 403);
    }
    const a = await one.finish(), b = await two.finish();
    assert.ok(a.sub !== b.sub && a.jti !== b.jti);
    const prior = alice.jar.get(identityCookie);
    assert.ok((await alice.signOut()).location === "/pair" && alice.jar.size === 0);
    const again = await login("alice");
    assert.ok(again.jar.get(identityCookie) !== prior);
    const next = await begin("resume");
    await (await pair(again, next, "alice"))();
    const c = await next.finish();
    assert.ok(c.sub === a.sub && c.jti !== a.jti);
    assert.deepEqual(peer.stats, { authorize: 3, grant: 3, profile: 3, rejected: 0, aborted: 0 });
});

test("browser start, logout and pairing require a signed live session and same-origin intent", async t => {
    const { client, peer, begin } = await setup(t);
    const b = browser(client);
    const a = await begin();
    const first = await b.page("/pair");
    assert.equal((await b.page("/pair", { handle: a.handle })).status, 403);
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
        assert.ok((await b.page("/pair")).body.includes('action="/sign-in"'));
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
    assert.ok((await alice.page("/pair")).body.includes('action="/sign-in"'));
    await active.finish();
});

test("a clock discontinuity retires all outstanding approvals instead of extending them", async t => {
    const { login, pair, begin } = await setup(t);
    const a = await login("alice");
    const attempt = await begin();
    await (await pair(a, attempt, "alice"))();
    const fixed = Date.now() - 3000;
    const clock = t.mock.method(Date, "now", () => fixed);
    try {
        assert.equal((await attempt.redeem()).status, 403);
    } finally {
        clock.mock.restore();
    }
    assert.equal((await a.page("/pair")).status, 403);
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
        { port: 443 }, { publicKeySha256: "0".repeat(64) }, { tlsSha256: "0".repeat(64) }
    ]) await fails(change);
    await fails({}, { sessionKey: keys.memberKey });
    await fails({}, { signingSeed: Buffer.alloc(32) });
    await fails({}, { memberKey: Buffer.alloc(16) });
    await fails({}, { key: materials().keys.key });
    await fails({}, { actor: "alice" });
});
