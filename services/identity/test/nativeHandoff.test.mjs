import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { createDiscordBroker } from "../src/discordBroker.mjs";
import { createNativeHandoff } from "../src/nativeHandoff.mjs";

const target = Object.freeze({ origin: "https://chat.example", communityId: "retro" });
const proofA = "A".repeat(43);
const proofB = "B".repeat(124) + "-._~";
const denied = { message: "Invalid native handoff" };

// Independently compute what the synthetic desktop would send before consent.
function challenge(proof) {
    return createHash("sha256").update(proof).digest("base64url");
}

function fixture(t) {
    const clock = { value: 1000 };
    const now = () => clock.value;
    const handoff = createNativeHandoff({ now });
    t.after(handoff.dispose);
    return { handoff, clock, now };
}

// One broker per request: a destination is not a lookup key. The actual
// broker runs with in-memory responses; never open the authorization URL.
async function browser(now, request, proof, subject, beforeProfile) {
    const redirectUri = "https://login.example/oauth/discord/callback";
    const issuer = "https://discord.com";
    const session = {};
    const broker = createDiscordBroker({
        clientId: "101", clientSecret: "synthetic-only", redirectUri, now,
        publish: request.publish,
        mockFetch: async url => {
            if (url === issuer + "/api/oauth2/token") return Response.json({
                access_token: "synthetic-access", refresh_token: "synthetic-refresh",
                token_type: "Bearer", scope: "identify", expires_in: 300
            });
            if (url === issuer + "/api/v10/users/@me") {
                if (beforeProfile) await beforeProfile();
                return Response.json({ id: subject, username: "discard" });
            }
            throw new Error("Unexpected test destination");
        }
    });
    const prompt = await broker.begin(session, target);
    const params = new URL(prompt.authorizationUrl).searchParams;
    assert.notEqual(params.get("code_challenge"), challenge(proof));
    assert.ok(!prompt.authorizationUrl.includes(request.requestId));
    const query = new URLSearchParams({ state: params.get("state"), iss: issuer, code: "synthetic-code" });
    return () => broker.finish(session, redirectUri + "?" + query);
}

test("same destination, opposite broker completion order: only the originating requests redeem", async t => {
    const ambient = t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected network call"); });
    const { handoff, now } = fixture(t);
    const a = {}, b = {};
    const first = handoff.begin(a, target, challenge(proofA));
    const second = handoff.begin(b, target, challenge(proofB));
    assert.notEqual(first.requestId, second.requestId);
    const finishA = await browser(now, first, proofA, "202");
    const finishB = await browser(now, second, proofB, "303");

    assert.equal(await finishB(), true);
    assert.equal(await handoff.redeem(a, first.requestId, proofA), undefined);
    assert.equal(await finishA(), true);
    assert.equal(await handoff.redeem(a, second.requestId, proofB), undefined);
    assert.equal(await handoff.redeem(b, first.requestId, proofA), undefined);
    assert.deepEqual(await handoff.redeem(a, first.requestId, proofA), { destination: target, subject: "202" });
    assert.deepEqual(await handoff.redeem(b, second.requestId, proofB), { destination: target, subject: "303" });
    assert.equal(ambient.mock.callCount(), 0);
});

test("a late profile cannot displace a replacement or another owner in the same community", async t => {
    const ambient = t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected network call"); });
    const proofC = "C".repeat(43);
    for (const phase of ["pending", "ready"]) {
        const { handoff, now } = fixture(t);
        const a = {}, b = {};
        const old = handoff.begin(a, target, challenge(proofA));
        const other = handoff.begin(b, target, challenge(proofB));
        const entered = Promise.withResolvers(), release = Promise.withResolvers();
        t.after(() => release.resolve());
        const finishOld = await browser(now, old, proofA, "202", async () => {
            entered.resolve(true);
            await release.promise;
        });
        const finishOther = await browser(now, other, proofB, "303");
        const late = finishOld();
        assert.ok(await Promise.race([entered.promise, late.then(() => false)]), "Profile lookup must be in flight");
        assert.equal(await finishOther(), true);

        // Leave B's result unclaimed while A signs in again at the same destination.
        const next = handoff.begin(a, target, challenge(proofC));
        const finishNext = await browser(now, next, proofC, "404");
        if (phase === "ready") assert.equal(await finishNext(), true);
        release.resolve();
        assert.equal(await late, false, phase);
        assert.equal(await handoff.redeem(a, old.requestId, proofA), undefined);
        if (phase === "pending") assert.equal(await finishNext(), true);

        const redeemA = () => handoff.redeem(a, next.requestId, proofC);
        const redeemB = () => handoff.redeem(b, other.requestId, proofB);
        assert.deepEqual(await redeemA(), { destination: target, subject: "404" });
        assert.deepEqual(await redeemB(), { destination: target, subject: "303" });
        assert.equal(await redeemA(), undefined);
        assert.equal(await redeemB(), undefined);
    }
    assert.equal(ambient.mock.callCount(), 0);
});

test("only an opaque reference serializes; the private result keeps exactly the original consent and subject", async t => {
    const { handoff, clock } = fixture(t);
    const owner = {};
    const approved = { ...target, name: "Display only" };
    const request = handoff.begin(owner, approved, challenge(proofA));
    approved.origin = "https://other.example";
    const published = { ...target };
    clock.value += 119_999;
    assert.equal(request.publish(published, "202"), undefined);
    published.communityId = "other";
    assert.throws(() => request.publish(target, "303"), denied);
    assert.ok(Object.isFrozen(request));
    assert.match(request.requestId, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(request.requestId, challenge(proofA));
    assert.deepEqual(JSON.parse(JSON.stringify(request)), { requestId: request.requestId });

    const pending = handoff.redeem(owner, request.requestId, proofA);
    assert.equal(await handoff.redeem(owner, request.requestId, proofA), undefined);
    const result = await pending;
    assert.deepEqual(result, { destination: target, subject: "202" });
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.destination));
    assert.equal(await handoff.redeem(owner, request.requestId, proofA), undefined);
    assert.throws(() => request.publish(target, "303"), denied);
});

test("a mismatched operator, community or invalid subject retires that publication without disclosure", async t => {
    const { handoff } = fixture(t);
    const owner = {};
    for (const [destination, subject] of [
        [{ ...target, origin: "https://other.example" }, "202"], [{ ...target, communityId: "Retro" }, "202"],
        [target, "0"], [target, "0202"], [target, "-202"], [target, "+202"], [target, " 202"], [target, "202 "],
        [target, "20a"], [target, "100000000000000000000"], [target, "18446744073709551616"], [target, { id: "202" }]
    ]) {
        const request = handoff.begin(owner, target, challenge(proofA));
        assert.throws(() => request.publish(destination, subject), denied);
        assert.throws(() => request.publish(target, "202"), denied);
        assert.equal(await handoff.redeem(owner, request.requestId, proofA), undefined);
    }
});

test("a wrong proof consumes a ready exchange; even matching digests require a valid verifier", async t => {
    const { handoff } = fixture(t);
    const owner = {};
    for (const supplied of [proofB, undefined]) {
        const request = handoff.begin(owner, target, challenge(proofA));
        request.publish(target, "202");
        assert.equal(await handoff.redeem(owner, request.requestId, supplied), undefined);
        assert.equal(await handoff.redeem(owner, request.requestId, proofA), undefined);
    }
    for (const malformed of ["a".repeat(42), "a".repeat(129), proofA + "!"]) {
        const request = handoff.begin(owner, target, challenge(malformed));
        request.publish(target, "202");
        assert.equal(await handoff.redeem(owner, request.requestId, malformed), undefined);
    }
});

test("begin requires an owner, approved destination and canonical S256 challenge, even on replacement", async t => {
    const { handoff } = fixture(t);
    const owner = {};
    const digest = challenge(proofA);
    assert.throws(() => createNativeHandoff({}), { message: "Invalid native handoff configuration" });
    for (const invalid of [undefined, "desktop", []]) {
        assert.equal(handoff.begin(invalid, target, digest), undefined);
    }
    for (const [destination, code] of [
        [{ ...target, origin: "http://chat.example" }, digest], [{ ...target, communityId: "" }, digest],
        [target, undefined], [target, digest + "="], [target, "A".repeat(42) + "B"]
    ]) {
        const old = handoff.begin(owner, target, digest);
        old.publish(target, "202");
        assert.equal(handoff.begin(owner, destination, code), undefined);
        assert.equal(await handoff.redeem(owner, old.requestId, proofA), undefined);
    }
});

test("cancel, replacement, deadline and disposal win before publication, after it and during the digest", async t => {
    for (const phase of ["waiting", "ready", "redeeming"]) {
        for (const action of ["cancel", "replace", "expire", "dispose"]) {
            const { handoff, clock } = fixture(t);
            const owner = {};
            const request = handoff.begin(owner, target, challenge(proofA));
            clock.value += 119_999;
            if (phase !== "waiting") request.publish(target, "202");
            const pending = phase === "redeeming" && handoff.redeem(owner, request.requestId, proofA);
            let next;
            if (action === "cancel") handoff.cancel(owner);
            if (action === "replace") next = handoff.begin(owner, target, challenge(proofB));
            if (action === "expire") clock.value++;
            if (action === "dispose") handoff.dispose();

            if (phase === "redeeming") assert.equal(await pending, undefined, action);
            assert.throws(() => request.publish(target, "202"), denied);
            assert.equal(await handoff.redeem(owner, request.requestId, proofA), undefined);
            if (action === "dispose") assert.equal(handoff.begin({}, target, challenge(proofB)), undefined);
            if (action === "replace") {
                request.cancel();
                next.publish(target, "303");
                assert.deepEqual(await handoff.redeem(owner, next.requestId, proofB), { destination: target, subject: "303" });
            }
        }
    }
});

test("an unusable shared clock invalidates all attempts, even after the clock recovers", async t => {
    for (const invalid of [999, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
        const { handoff, clock } = fixture(t);
        const owner = {};
        const ready = handoff.begin(owner, target, challenge(proofA));
        const waiting = handoff.begin({}, target, challenge(proofB));
        ready.publish(target, "202");
        clock.value = invalid;
        assert.equal(await handoff.redeem(owner, ready.requestId, proofA), undefined);
        clock.value = 1001;
        assert.throws(() => waiting.publish(target, "303"), denied);
    }
});

test("idle timers retire abandoned requests without a clock sweep and leave younger requests alone", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { handoff } = fixture(t);
    const old = {}, current = {};
    const first = handoff.begin(old, target, challenge(proofA));
    const waiting = handoff.begin({}, target, challenge(proofA));
    t.mock.timers.tick(119_999);
    first.publish(target, "202");
    const next = handoff.begin(current, target, challenge(proofB));
    next.publish(target, "303");
    t.mock.timers.tick(1);

    assert.equal(await handoff.redeem(old, first.requestId, proofA), undefined);
    assert.throws(() => waiting.publish(target, "202"), denied);
    assert.deepEqual(await handoff.redeem(current, next.requestId, proofB), { destination: target, subject: "303" });
});

test("capacity includes ready and in-flight results; cancellation, redemption and expiry free slots", async t => {
    const { handoff, clock } = fixture(t);
    const owner = {};
    const begin = (who = {}) => handoff.begin(who, target, challenge(proofA));
    const first = begin(owner);
    first.publish(target, "202");
    const rest = Array.from({ length: 63 }, () => begin());
    assert.ok(rest.every(Boolean));
    assert.equal(begin(), undefined);
    const pending = handoff.redeem(owner, first.requestId, proofA);
    assert.equal(begin(), undefined);
    assert.deepEqual(await pending, { destination: target, subject: "202" });
    assert.ok(begin());
    assert.equal(begin(), undefined);
    rest[0].cancel();
    assert.ok(begin());
    assert.equal(begin(), undefined);
    clock.value += 120_000;
    assert.ok(begin());
});
