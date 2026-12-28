import assert from "node:assert/strict";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:https";
import { text } from "node:stream/consumers";
import test from "node:test";

import { createAcceptanceIssuer, startIssuer } from "../fixtures/issuer/acceptance.mjs";
import { createIntercordIssuer } from "../src/intercordIssuer.mjs";
import { ephemeralTls } from "./ephemeralTls.mjs";

const host = "id.intercord.test";
const issuer = "https://" + host;
const aliceId = "810000000000000001";
const bobId = "810000000000000002";
const scope = { origin: "https://intercord.test", community_id: "0194ad36-298f-7b7a-aee5-a860e50fef23" };
const random = () => randomBytes(32).toString("base64url");
const keys = () => ({ signingSeed: randomBytes(32), memberKey: randomBytes(32) });
const challenge = verifier => createHash("sha256").update(verifier).digest("base64url");

function inspect(result, publicKey, intent, discordId, proofFormat = "icp2") {
    assert.ok(proofFormat === "icp1" || proofFormat === "icp2");
    assert.deepEqual(Object.keys(result).sort(), ["community_id", "member_id", "origin", "proof"]);
    assert.equal(result.origin, scope.origin);
    assert.equal(result.community_id, scope.community_id);
    assert.ok(/^m_[\w-]{43}$/.test(result.member_id));
    assert.ok(new RegExp(`^${proofFormat}\\.[\\w-]+\\.[\\w-]{86}$`).test(result.proof) && result.proof.length <= 2048);
    const [prefix, payload, signature] = result.proof.split(".");
    const other = proofFormat === "icp2" ? "icp1" : "icp2";
    const key = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: publicKey.toString("base64url") } });
    const valid = input => verify(null, Buffer.from(input), key, Buffer.from(signature, "base64url"));
    assert.ok(valid(prefix + "." + payload));
    assert.ok(!valid(other + "." + payload));
    const wire = Buffer.from(payload, "base64url").toString();
    const claims = JSON.parse(wire);
    assert.deepEqual(Object.keys(claims), ["iss", "aud", "community_id", "discord_id", "sub", "jti", "iat", "exp", "intent"]);
    assert.equal(claims.iss, issuer);
    assert.equal(claims.aud, scope.origin);
    assert.equal(claims.community_id, scope.community_id);
    assert.ok(claims.sub === result.member_id && /^[\w-]{43}$/.test(claims.jti));
    assert.equal(claims.intent, intent);
    assert.equal(claims.discord_id, discordId);
    assert.ok(/^[1-9][0-9]{0,19}$/.test(claims.discord_id) && BigInt(claims.discord_id) < 1n << 64n);
    assert.ok(Number.isSafeInteger(claims.iat) && Number.isSafeInteger(claims.exp));
    assert.ok(claims.exp > claims.iat && claims.exp - claims.iat <= 60_000);
    return claims;
}

async function setup(t, options = {}, start = startIssuer) {
    const deny = t.mock.method(globalThis, "fetch", assert.fail);
    const logs = ["info", "log", "error", "warn", "debug"].map(name => t.mock.method(console, name, () => {}));
    const service = await start(options);
    t.after(async () => {
        await service.close();
        assert.equal(deny.mock.callCount(), 0);
        assert.ok(logs.every(f => !f.mock.callCount()), "No private diagnostics");
    });

    async function send(path, body, headers = {}) {
        const data = typeof body === "string" ? body : JSON.stringify(body);
        const req = request({
            host: "127.0.0.1", port: service.port, ca: service.ca, servername: host, agent: false,
            method: data ? "POST" : "GET", path,
            headers: { host, "content-type": "application/json", "content-length": Buffer.byteLength(data), ...headers }
        });
        req.end(data);
        const [res] = await once(req, "response");
        const result = await text(res);
        assert.equal(res.headers["cache-control"], "no-store");
        assert.ok(!res.headers.location && !res.headers["access-control-allow-origin"]);
        return { status: res.statusCode, headers: res.headers, result };
    }
    async function begin(intent = "join", target = scope) {
        const verifier = random();
        const response = await send("/v1/native/attempts", { ...target, challenge: challenge(verifier), intent });
        assert.equal(response.status, 200);
        const attempt = JSON.parse(response.result);
        assert.deepEqual(Object.keys(attempt).sort(), ["pairing_handle", "request_id"]);
        assert.ok([attempt.pairing_handle, attempt.request_id].every(s => /^[\w-]{43}$/.test(s)));
        assert.ok(attempt.pairing_handle !== attempt.request_id && !response.result.includes(verifier));
        return { handle: attempt.pairing_handle, fields: { request_id: attempt.request_id, verifier } };
    }
    const redeem = fields => send("/v1/native/redeem", fields);
    const post = (route, cookie, fields, origin = issuer) => send(route, new URLSearchParams(fields).toString(),
        { cookie, origin, "content-type": "application/x-www-form-urlencoded" });
    return { ...service, send, begin, redeem, post };
}

test("issuer: two simulated people, stable IDs across signing-key rotation, fresh signed and scoped proofs", async t => {
    const original = keys();
    const first = await createAcceptanceIssuer(original);
    const rotated = await createAcceptanceIssuer({ ...keys(), memberKey: original.memberKey });
    const other = await createAcceptanceIssuer(keys());
    t.after(async () => Promise.all([first.close(), rotated.close(), other.close()]));
    const [alice, bob, again, distinct] = await Promise.all([
        first.obtain("alice", "join"), first.obtain("bob", "join"),
        rotated.obtain("alice", "resume"), other.obtain("alice", "join")
    ]);
    const a = inspect(alice, first.publicKey, "join", aliceId);
    const b = inspect(bob, first.publicKey, "join", bobId);
    const c = inspect(again, rotated.publicKey, "resume", aliceId);
    const d = inspect(distinct, other.publicKey, "join", aliceId);
    assert.ok(a.sub !== b.sub && a.sub === c.sub && a.sub !== d.sub);
    assert.equal(new Set([a.jti, b.jti, c.jti, d.jti]).size, 4);
    await assert.rejects(first.obtain("mallory", "join"), /Test session unavailable/);
});

test("issuer: icp1 rollback mode emits the PR-165-era bound proof under the original domain", async t => {
    const s = await setup(t, { proofFormat: "icp1" });
    const alice = await s.obtain("alice", "join");
    const resume = await s.obtain("alice", "resume");
    const joined = inspect(alice, s.publicKey, "join", aliceId, "icp1");
    const resumed = inspect(resume, s.publicKey, "resume", aliceId, "icp1");
    assert.ok(joined.sub === resumed.sub && joined.sub === alice.member_id);
    assert.ok(joined.jti !== resumed.jti);
});

test("issuer: pairing is not consent, browser sessions and nonces stay bound, and only one redemption wins", async t => {
    const s = await setup(t);
    const { handle, fields } = await s.begin();
    const a = s.browserSession("alice");
    const b = s.browserSession("bob");
    assert.equal((await s.post("/pair", a, { handle }, "https://other.test")).status, 403);
    assert.equal((await s.post("/pair", a + "; " + b, { handle })).status, 403);
    assert.equal((await s.post("/pair", a + "; __Host-IntercordReview=bad", { handle })).status, 403);
    assert.equal((await s.post("/pair", "__Host-IntercordIdentity=" + random(), { handle })).status, 403);
    const review = await s.post("/pair", a, { handle });
    assert.equal(review.status, 200);
    assert.ok(review.result.includes(scope.origin) && review.result.includes(scope.community_id));
    assert.ok(review.result.includes("Retro Games") && review.result.includes("Alice") && review.result.includes("join you yet"));
    assert.ok(![handle, fields.request_id, fields.verifier, "810000000000000001", "icp1.", "icp2."].some(v => review.result.includes(v)));
    const entry = review.headers["set-cookie"][0];
    assert.ok(entry.includes("Secure; HttpOnly; SameSite=Strict"));
    const cookie = "; " + entry.split(";")[0];
    const nonce = review.result.match(/name="nonce" value="([\w-]{43})"/)?.[1];
    assert.ok(nonce);
    const approval = { nonce, action: "approve" };
    assert.equal((await s.post("/pair", b, { handle })).status, 403);
    assert.equal((await s.post("/consent", b + cookie, approval)).status, 403);
    assert.equal((await s.post("/consent", a + cookie + cookie, approval)).status, 403);
    assert.equal((await s.post("/consent", a + cookie, { ...approval, nonce: random() })).status, 403);
    assert.ok((await s.redeem(fields)).result === '{"state":"pending"}');
    const approved = await s.post("/consent", a + cookie, approval);
    assert.equal(approved.status, 200);
    assert.ok(!approved.result.includes("icp1.") && !approved.result.includes("icp2.") && !approved.result.includes(fields.request_id));
    assert.equal((await s.post("/consent", a + cookie, approval)).status, 403);
    const results = await Promise.all([s.redeem(fields), s.redeem(fields)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 403]);
    inspect(JSON.parse(results.find(r => r.status === 200).result), s.publicKey, "join", aliceId);
    assert.equal((await s.redeem(fields)).status, 403);
});

test("issuer: isolated owner, wrong verifier, cancellation and exact expiry with a short remaining native lifetime", async t => {
    let ms = 1_800_000_000_000;
    const s = await setup(t, { now: () => ms });
    const one = await s.begin();
    const two = await s.begin("resume");
    await s.pair(two.handle, "bob");
    await s.pair(one.handle, "alice");
    assert.equal((await s.redeem({ ...one.fields, verifier: two.fields.verifier })).status, 403);
    assert.equal((await s.redeem(one.fields)).status, 403);
    assert.equal((await s.send("/v1/native/cancel", { ...two.fields, verifier: random() })).status, 403);
    ms += 119_500;
    const c = inspect(JSON.parse((await s.redeem(two.fields)).result), s.publicKey, "resume", bobId);
    assert.equal(c.exp - c.iat, 500);

    const three = await s.begin();
    assert.equal((await s.send("/v1/native/cancel", three.fields)).status, 200);
    await assert.rejects(s.pair(three.handle, "alice"));
    const four = await s.begin();
    await s.pair(four.handle, "alice");
    ms += 120_000;
    assert.equal((await s.redeem(four.fields)).status, 403);
    const five = await s.begin();
    await s.pair(five.handle, "bob");
    ms--;
    assert.equal((await s.redeem(five.fields)).status, 503);
    ms++;
    assert.notEqual((await s.redeem(five.fields)).status, 200);
});

test("issuer: strict native endpoint rejects browser context, subject injection and target changes", async t => {
    const s = await setup(t);
    const path = "/v1/native/attempts";
    const request = { ...scope, challenge: random(), intent: "resume" };
    for (const headers of [{ origin: issuer }, { cookie: s.browserSession("bob") }, { host: "other.test" },
        { "sec-fetch-site": "same-origin" }, { authorization: "untrusted" }]) {
        assert.notEqual((await s.send(path, request, headers)).status, 200);
    }
    for (const extra of [{ subject: "202" }, { proof: "token" }, { intent: "admit" },
        { origin: "https://other.test" }, { community_id: "other" }, { challenge: random() + "=" }]) {
        assert.notEqual((await s.send(path, { ...request, ...extra })).status, 200);
    }
    const duplicate = `{"intent":"join",${JSON.stringify(request).slice(1)}`;
    assert.notEqual((await s.send(path, duplicate)).status, 200);
    assert.notEqual((await s.send(path + "?subject=202", request)).status, 200);
    assert.notEqual((await s.send(path, "x".repeat(1025))).status, 200);
    assert.throws(() => createIntercordIssuer(), /Invalid issuer configuration/);
    await assert.rejects(createAcceptanceIssuer({}), /Missing acceptance keys/);
});

test("issuer: explicit decline, re-pairing and provider logout invalidate an unfinished or approved request", async t => {
    const s = await setup(t);
    const controller = new AbortController();
    const session = s.browserSession("alice", controller.signal);
    async function review(cookie = session) {
        const { handle, fields } = await s.begin("resume");
        const page = await s.post("/pair", cookie, { handle });
        assert.equal(page.status, 200);
        assert.ok(page.result.includes("existing membership only") && !page.result.includes("Sign in to join"));
        const nonce = page.result.match(/name="nonce" value="([\w-]{43})"/)?.[1];
        const bound = session + "; " + page.headers["set-cookie"][0].split(";")[0];
        return { fields, bound, submit: action => s.post("/consent", bound, { nonce, action }) };
    }
    const cancelled = await review();
    assert.equal((await cancelled.submit("cancel")).status, 200);
    assert.equal((await cancelled.submit("approve")).status, 403);
    assert.equal((await s.redeem(cancelled.fields)).status, 403);

    const old = await review();
    const active = await review(old.bound);
    assert.equal((await old.submit("approve")).status, 403);
    assert.equal((await s.redeem(old.fields)).status, 403);
    const approved = await active.submit("approve");
    assert.equal(approved.status, 200);
    assert.match(approved.result, /Last step: go back to Discord.*press Join/);
    const pending = await review();
    controller.abort();
    assert.equal((await s.redeem(active.fields)).status, 403);
    assert.equal((await pending.submit("approve")).status, 403);
    assert.equal((await s.redeem(pending.fields)).status, 403);
});

test("issuer: native Join cancellation permits a fresh review without discarding the other approval", async t => {
    const s = await setup(t);
    const alice = s.browserSession("alice");
    const bob = s.browserSession("bob");

    async function review(identity, label, previousReview) {
        const { handle, fields } = await s.begin("join");
        const current = previousReview ? identity + "; " + previousReview : identity;
        const page = await s.post("/pair", current, { handle });
        assert.equal(page.status, 200);
        assert.ok(page.result.includes(label) && page.result.includes("Retro Games"));
        const nonce = page.result.match(/name="nonce" value="([\w-]{43})"/)?.[1];
        const cookie = page.headers["set-cookie"]?.[0]?.split(";")[0];
        assert.ok(nonce && cookie);
        return { fields, cookie, approve: () => s.post("/consent", identity + "; " + cookie, { nonce, action: "approve" }) };
    }

    const first = await review(alice, "Alice");
    const other = await review(bob, "Bob");
    assert.equal((await other.approve()).status, 200);
    const cancelled = await s.send("/v1/native/cancel", first.fields);
    assert.equal(cancelled.status, 200);
    assert.deepEqual(JSON.parse(cancelled.result), { state: "cancelled" });
    assert.equal((await s.redeem(first.fields)).status, 403);

    const retry = await review(alice, "Alice", first.cookie);
    assert.ok(retry.fields.request_id !== first.fields.request_id);
    const pending = await s.redeem(retry.fields);
    assert.equal(pending.status, 200);
    assert.deepEqual(JSON.parse(pending.result), { state: "pending" });
    assert.equal((await retry.approve()).status, 200);

    const [aResult, bResult] = await Promise.all([s.redeem(retry.fields), s.redeem(other.fields)]);
    assert.deepEqual([aResult.status, bResult.status], [200, 200]);
    const a = inspect(JSON.parse(aResult.result), s.publicKey, "join", aliceId);
    const b = inspect(JSON.parse(bResult.result), s.publicKey, "join", bobId);
    const expectedA = inspect(await s.obtain("alice", "join"), s.publicKey, "join", aliceId);
    const expectedB = inspect(await s.obtain("bob", "join"), s.publicKey, "join", bobId);
    assert.ok(a.sub === expectedA.sub && b.sub === expectedB.sub && a.sub !== b.sub && a.jti !== b.jti);
});
test("issuer: the same principal gets a distinct member ID when the operator or community changes", async t => {
    const secrets = keys();
    const tls = ephemeralTls(host);
    const token = random();
    const account = { subject: aliceId, displayName: "A < B & C", signal: AbortSignal.timeout(120_000) };
    const session = "__Host-IntercordIdentity=" + token;
    const running = [];
    const s = await setup(t, {}, async () => {
        const client = { ca: tls.ca, close: async () => Promise.all(running.map(stop => stop())) };
        client.start = async target => {
            const destination = {
                name: "<Retro>", domain: "intercord.test", origin: target.origin, communityId: target.community_id
            };
            const app = createIntercordIssuer({
                issuer, destination, ...secrets, now: Date.now, verifySession: key => key === token ? account : undefined
            });
            destination.origin = "https://stale.test";
            const server = createServer(tls, app.handler);
            server.listen(0, "127.0.0.1");
            await once(server, "listening");
            client.port = server.address().port;
            running.push(async () => {
                app.dispose();
                await server[Symbol.asyncDispose]();
            });
        };
        return client;
    });
    const ids = [];
    for (const target of [scope, { ...scope, origin: "https://alt.test" },
        { ...scope, community_id: "0194ad36-298f-7b7a-aee5-a860e50fef24" }, scope]) {
        await s.start(target);
        const { handle, fields } = await s.begin("join", target);
        const page = await s.post("/pair", session, { handle });
        assert.ok(page.result.includes("&lt;Retro&gt;") && page.result.includes("A &lt; B &amp; C"));
        assert.ok(page.result.includes(target.origin) && !page.result.includes("stale.test"));
        const nonce = page.result.match(/name="nonce" value="([\w-]{43})"/)?.[1];
        const bound = session + "; " + page.headers["set-cookie"][0].split(";")[0];
        assert.equal((await s.post("/consent", bound, { action: "approve", nonce })).status, 200);
        const result = await s.redeem(fields);
        assert.equal(result.status, 200);
        const redeemed = JSON.parse(result.result);
        const claims = JSON.parse(Buffer.from(redeemed.proof.split(".")[1], "base64url"));
        assert.equal(claims.discord_id, account.subject);
        ids.push(redeemed.member_id);
    }
    assert.ok(ids[0] === ids[3] && new Set(ids).size === 3);
});

test("issuer: browser session subject is a canonical positive uint64 decimal string", async t => {
    const secrets = keys();
    const tls = ephemeralTls(host);
    const token = random();
    const session = "__Host-IntercordIdentity=" + token;
    const signal = AbortSignal.timeout(120_000);
    let subject = aliceId;
    const running = [];
    const s = await setup(t, {}, async () => {
        const client = { ca: tls.ca, close: async () => Promise.all(running.map(stop => stop())) };
        client.start = async () => {
            const destination = {
                name: "Retro Games", domain: "intercord.test", origin: scope.origin, communityId: scope.community_id
            };
            const app = createIntercordIssuer({
                issuer, destination, ...secrets, now: Date.now,
                verifySession: key => key === token ? { subject, displayName: "Alice", signal } : undefined
            });
            const server = createServer(tls, app.handler);
            server.listen(0, "127.0.0.1");
            await once(server, "listening");
            client.port = server.address().port;
            running.push(async () => {
                app.dispose();
                await server[Symbol.asyncDispose]();
            });
        };
        return client;
    });
    await s.start();
    const { handle, fields } = await s.begin("resume");
    for (const invalid of [
        "", "0", "01", "-1", "+1", " 1", "1 ", "1a", "100000000000000000000", "18446744073709551616"
    ]) {
        subject = invalid;
        assert.equal((await s.post("/pair", session, { handle })).status, 403, invalid);
    }
    subject = "18446744073709551615";
    const review = await s.post("/pair", session, { handle });
    assert.equal(review.status, 200);
    assert.ok(!review.result.includes(subject));
    const nonce = review.result.match(/name="nonce" value="([\w-]{43})"/)?.[1];
    assert.ok(nonce);
    const reviewCookie = "; " + review.headers["set-cookie"][0].split(";")[0];
    assert.equal((await s.post("/consent", session + reviewCookie, { nonce, action: "approve" })).status, 200);
    const redeemed = JSON.parse((await s.redeem(fields)).result);
    const claims = JSON.parse(Buffer.from(redeemed.proof.split(".")[1], "base64url"));
    assert.equal(claims.discord_id, subject);
});

test("issuer: a frozen wall clock cannot extend the bounded owner pool", async t => {
    let monotonic = 50_000;
    t.mock.method(performance, "now", () => monotonic);
    const s = await setup(t, { now: () => 1_800_000_000_000 });
    const attempt = await s.begin();
    await s.pair(attempt.handle, "alice");
    for (let i = 1; i < 64; i++) await s.begin();
    assert.equal((await s.send("/v1/native/attempts", { ...scope, challenge: random(), intent: "join" })).status, 503);
    monotonic += 120_000;
    assert.equal((await s.redeem(attempt.fields)).status, 403);
    const fresh = await s.begin();
    await s.pair(fresh.handle, "alice");
    monotonic += 119_500;
    const c = inspect(JSON.parse((await s.redeem(fresh.fields)).result), s.publicKey, "join", aliceId);
    assert.equal(c.exp - c.iat, 500);
});

test("issuer: startup requires independent signing and member keys, pinned HTTPS origins and a trusted session resolver", () => {
    const destination = { name: "Retro Games", domain: "intercord.test", origin: scope.origin, communityId: scope.community_id };
    const valid = { issuer, destination, ...keys(), now: Date.now, verifySession: () => undefined };
    for (const extra of [
        { signingSeed: Buffer.alloc(32) }, { memberKey: valid.signingSeed }, { memberKey: random() },
        { issuer: scope.origin }, { issuer: "http://id.intercord.test" }, { issuer: "https://id.intercord.test/" },
        { verifySession: undefined }, { verifySession: async () => "111" }, { subject: "111" }, { fixture: true },
        { proofFormat: "icp0" }, { proofFormat: "icp1-bound" }, { proofFormat: "icp3" },
        { proofFormat: null }, { proofFormat: undefined }, { proofFormat: true },
        { destination: { ...destination, domain: "127.0.0.1" } }, { destination: { ...destination, name: "\u202etest" } }
    ]) assert.throws(() => createIntercordIssuer({ ...valid, ...extra }), /Invalid issuer configuration/);
});

test("issuer: the community name limit counts characters, not UTF-16 units", () => {
    const destination = { domain: "intercord.test", origin: scope.origin, communityId: scope.community_id };
    const create = name => createIntercordIssuer({
        issuer, destination: { ...destination, name }, ...keys(), now: Date.now, verifySession: () => undefined
    });
    for (const char of ["a", "🎮"]) {
        create(char.repeat(100)).dispose();
        assert.throws(() => create(char.repeat(101)), /Invalid issuer configuration/);
    }
});
