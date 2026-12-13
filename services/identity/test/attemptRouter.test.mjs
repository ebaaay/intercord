import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Server } from "node:net";
import test from "node:test";

const destination = { origin: "https://chat.example", communityId: "retro" };
const issuer = "https://discord.com";
const redirectUri = "https://login.example/oauth/discord/callback";
const proofA = "A".repeat(43), proofB = "B".repeat(43);
const challenge = proof => createHash("sha256").update(proof).digest("base64url");

// CI shares a test process. A root beforeEach would also block the HTTP fixtures.
function offlineTest(name, run) {
    test(name, t => {
        const deny = () => { throw new Error("Unexpected I/O"); };
        const fetch = t.mock.method(globalThis, "fetch", deny);
        const listen = t.mock.method(Server.prototype, "listen", deny);
        t.after(() => {
            assert.equal(fetch.mock.callCount(), 0);
            assert.equal(listen.mock.callCount(), 0);
        });
        return run(t);
    });
}

async function fixture(t) {
    const { createAttemptRouter } = await import("../src/attemptRouter.mjs");
    const clock = { ms: 1000 };
    const requests = [];
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    t.after(() => release.resolve());

    async function mockFetch(url, init) {
        requests.push([url, [...new Headers(init.headers)], String(init.body)]);
        if (url === issuer + "/api/oauth2/token") {
            const code = new URLSearchParams(init.body).get("code");
            if (code !== "alice" && code !== "bob") throw new Error("private provider failure");
            return Response.json({ token_type: "Bearer", access_token: "access-" + code, scope: "identify", expires_in: 300 });
        }
        if (url === issuer + "/api/v10/users/@me") {
            const alice = init.headers.authorization === "Bearer access-alice";
            if (alice) {
                entered.resolve(init.signal);
                await release.promise;
            }
            return Response.json({ id: alice ? "202" : "303", username: "private-name" });
        }
        throw new Error("Unexpected provider operation");
    }
    const config = {
        mode: "fixture", clientId: "101", clientSecret: "synthetic-only", redirectUri, mockFetch,
        now: () => clock.ms, destination: { ...destination }
    };
    const { native, pair, dispose } = createAttemptRouter(config);
    t.after(dispose);
    config.destination.origin = "https://changed.example";
    config.redirectUri = "https://changed.example/oauth/discord/callback";

    async function hold(slot, query) {
        const pending = slot.finish(query);
        const signal = await Promise.race([entered.promise, pending.then(() => null)]);
        assert.ok(signal && !signal.aborted, "Profile lookup should be in flight");
        return { signal, complete: () => { release.resolve(); return pending; } };
    }
    return { native, pair, dispose, clock, requests, hold };
}

async function approve(slot, code = "bob") {
    const url = new URL(await slot.approve());
    assert.equal(url.origin + url.pathname, issuer + "/api/oauth2/authorize");
    assert.equal(url.searchParams.get("redirect_uri"), redirectUri);
    const state = url.searchParams.get("state");
    return { url: url.href, query: new URLSearchParams({ state, code, iss: issuer }).toString() };
}

offlineTest("one registry pairs two private owners once and delivers reversed callbacks to the right requests", async t => {
    const { native, pair, requests, hold } = await fixture(t);
    const a = {}, b = {};
    const first = native.approve(a, challenge(proofA));
    const second = native.approve(b, challenge(proofB));
    assert.deepEqual(native.destination, destination);
    assert.deepEqual(Object.keys(first).sort(), ["pairingHandle", "requestId"]);
    assert.notEqual(first.pairingHandle, second.pairingHandle);
    assert.match(first.pairingHandle, /^[\w-]{43}$/);
    assert.equal(pair(first.requestId), undefined);
    const left = pair(first.pairingHandle), right = pair(second.pairingHandle);
    assert.equal(pair(first.pairingHandle), undefined);
    assert.deepEqual(Object.keys(left).sort(), ["approve", "cancel", "destination", "finish"]);
    assert.deepEqual(JSON.parse(JSON.stringify(left)), { destination });
    assert.ok(Object.isFrozen(left.destination));
    assert.equal(await left.finish("code=alice"), false);
    const A = await approve(left, "alice"), B = await approve(right);
    assert.equal(await left.approve(), undefined);
    assert.equal(await left.finish(B.query), false);
    assert.equal(await right.finish(A.query), false);
    assert.equal(await left.finish(A.query + "&state=duplicate"), false);
    assert.deepEqual(requests, []);

    const slow = await hold(left, A.query);
    assert.equal(await left.finish(A.query), false);
    assert.equal(await right.finish(B.query), true);
    assert.equal(await right.finish(B.query), false);
    right.cancel(); // Browser cleanup cannot erase an already delivered result.
    assert.equal(await native.redeem(a, second.requestId, proofB), undefined);
    assert.equal(await native.redeem(a, first.requestId, proofA), undefined);
    const bob = native.redeem(b, second.requestId, proofB);
    assert.equal(await native.redeem(b, second.requestId, proofB), undefined);
    assert.deepEqual(await bob, { destination, subject: "303" });
    assert.equal(await slow.complete(), true);
    assert.deepEqual(await native.redeem(a, first.requestId, proofA), { destination, subject: "202" });
    assert.equal(await native.redeem(a, first.requestId, proofA), undefined);

    assert.equal(requests.length, 4);
    const visible = JSON.stringify([left, right, A.url, B.url]);
    for (const item of ["synthetic-only", "access-alice", "access-bob", "private-name"]) assert.ok(!visible.includes(item));
    for (const item of [...Object.values(first), ...Object.values(second), proofA, proofB, challenge(proofA), challenge(proofB)])
        assert.ok(!visible.includes(item) && !JSON.stringify(requests).includes(item), "Native data left the private boundary");
});

offlineTest("replacement, cancellation and the original native deadline win over delayed profiles", async t => {
    for (const action of ["replace", "native", "browser", "expire", "dispose"]) {
        const { native, pair, dispose, clock, hold } = await fixture(t);
        const owner = {};
        const first = native.approve(owner, challenge(proofA));
        clock.ms += 30_000;
        const slot = pair(first.pairingHandle);
        const slow = await hold(slot, (await approve(slot, "alice")).query);
        let next;
        if (action === "replace") next = native.approve(owner, challenge(proofB));
        if (action === "native") native.cancel(owner, first.requestId);
        if (action === "browser") slot.cancel();
        if (action === "expire") {
            clock.ms += 90_000;
            assert.equal(await native.redeem(owner, first.requestId, proofA), undefined);
        }
        if (action === "dispose") dispose();
        assert.equal(slow.signal.aborted, true, action);
        assert.equal(await slow.complete(), false);
        assert.equal(await native.redeem(owner, first.requestId, proofA), undefined);
        if (action === "replace") {
            assert.ok(next, "Replacing the pending request must leave a usable new request");
            native.cancel(owner, first.requestId);
            slot.cancel();
            const fresh = pair(next.pairingHandle);
            assert.ok(fresh, "A stale cancellation must not retire the replacement");
            assert.equal(await fresh.finish((await approve(fresh)).query), true);
            assert.deepEqual(await native.redeem(owner, next.requestId, proofB), { destination, subject: "303" });
        }
        if (action === "dispose") assert.equal(native.approve(owner, challenge(proofA)), undefined);
    }
});

offlineTest("malformed input, provider failure, denial and wrong native proof never publish a usable result", async t => {
    const { native, pair, requests } = await fixture(t);
    const owner = {};
    const replaced = native.approve(owner, challenge(proofA));
    assert.equal(native.approve(owner, "bad"), undefined);
    assert.equal(pair(replaced.pairingHandle), undefined);
    assert.equal(native.approve("owner", challenge(proofA)), undefined);
    assert.equal(pair({}), undefined);

    const other = {};
    const waiting = native.approve(other, challenge(proofB));
    const sibling = pair(waiting.pairingHandle);
    assert.equal(await sibling.finish((await approve(sibling)).query), true);
    for (const code of ["denied", "failed", "bob"]) {
        const request = native.approve(owner, challenge(proofA));
        const slot = pair(request.pairingHandle);
        const { query } = await approve(slot, code);
        const response = query.replace("code=denied", "error=access_denied");
        assert.equal(await slot.finish(response), code === "bob");
        assert.equal(await slot.finish(query), false);
        assert.equal(await native.redeem(owner, request.requestId, proofB), undefined);
        assert.equal(await native.redeem(owner, request.requestId, proofA), undefined);
    }
    assert.deepEqual(await native.redeem(other, waiting.requestId, proofB), { destination, subject: "303" });
    assert.equal(requests.length, 5);
});

offlineTest("ready and redeeming results retain their slot; expiry and cancellation free only their own slots", async t => {
    const { native, pair, clock } = await fixture(t);
    const digest = challenge(proofB);
    const owner = {};
    const first = native.approve(owner, digest);
    const slot = pair(first.pairingHandle);
    assert.equal(await slot.finish((await approve(slot)).query), true);
    clock.ms++;
    const others = Array.from({ length: 63 }, () => native.approve({}, digest));
    assert.ok(others.every(Boolean));
    assert.equal(native.approve({}, digest), undefined);
    const pending = native.redeem(owner, first.requestId, proofB);
    assert.equal(native.approve({}, digest), undefined);
    clock.ms += 119_999;
    assert.equal(await pending, undefined);
    const last = native.approve({}, digest);
    assert.ok(last);
    assert.equal(native.approve({}, digest), undefined);
    clock.ms++;
    assert.equal(pair(others[0].pairingHandle), undefined);
    const fresh = pair(last.pairingHandle);
    const starting = fresh.approve();
    fresh.cancel();
    assert.equal(await starting, undefined);
    assert.ok(native.approve({}, digest));
});

offlineTest("idle handles expire and a bad clock retires even paired slots", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { native, pair, clock } = await fixture(t);
    const old = native.approve({}, challenge(proofA));
    t.mock.timers.tick(119_999);
    const current = native.approve({}, challenge(proofB));
    t.mock.timers.tick(1);
    assert.equal(pair(old.pairingHandle), undefined);
    const slot = pair(current.pairingHandle);
    assert.ok(slot);
    clock.ms--;
    assert.equal(native.approve({}, challenge(proofA)), undefined);
    clock.ms++;
    assert.equal(await slot.approve(), undefined);
});

offlineTest("fixture mode and a separate mock transport are mandatory", async () => {
    const { createAttemptRouter } = await import("../src/attemptRouter.mjs");
    const config = { mode: "fixture", now: () => 1000, mockFetch: () => {}, destination };
    for (const change of [{ mode: undefined }, { mode: "live" }, { mockFetch: fetch }, { mockFetch: null }])
        assert.throws(() => createAttemptRouter({ ...config, ...change }), /Invalid attempt router configuration/);
    const router = createAttemptRouter(config);
    assert.equal(router.native.approve({}, challenge(proofA)), undefined); // Missing broker configuration.
    router.dispose();
});
