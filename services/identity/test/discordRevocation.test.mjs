import assert from "node:assert/strict";
import { request } from "node:https";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createRevoker } from "../src/discordRevocation.mjs";
import { reportRevocations, startIdentity } from "../src/startIdentity.mjs";
import { browser, challenge, discord, host, local, materials, provider, random, scope } from "./productPeer.mjs";

const identityCookie = "__Host-IntercordIdentity";
const profile = discord + "/api/v10/users/@me";
const revocation = discord + "/api/oauth2/token/revoke";

async function setup(t) {
    const { ca, config, keys } = materials();
    const peer = await provider(t, config.clientId);
    // Everything the service sends, seen before the stand-in's own checks.
    const sent = [];
    const transport = globalThis.fetch;
    t.mock.method(globalThis, "fetch", (url, init) => {
        sent.push({ url, authorization: init.headers.authorization, body: init.body?.toString() ?? "" });
        return transport(url, init);
    });
    const app = await startIdentity(config, keys);
    t.after(app.close);
    const client = { ca, port: app.port };

    async function prompt() {
        const b = browser(client);
        const first = await b.page("/pair");
        const redirect = await b.page("/sign-in", { nonce: first.nonce });
        return { ...b, path: await peer.authorize(redirect.location, "alice") };
    }
    // Follow Discord's redirect in a browser that can go away.
    async function visit() {
        const b = await prompt();
        const req = request({
            host: "127.0.0.1", servername: host, port: client.port, ca, path: b.path, agent: false,
            headers: { host, cookie: [...b.jar].map(([key, value]) => key + "=" + value).join("; ") }
        });
        req.on("error", () => {});
        req.end();
        return req;
    }
    const signedIn = async () => {
        const b = await prompt();
        const res = await b.page(b.path);
        assert.ok(res.location === "/pair" && b.jar.has(identityCookie));
        return b;
    };
    return { app, client, control: peer.control, peer, prompt, sent, signedIn, visit };
}

// One well-formed revocation arrived, for a token of the only grant.
async function revokedOnce({ app, control }) {
    await control.revocationsReach(1);
    await app.close();
    assert.equal(control.revocations.length, 1);
    assert.equal(control.live(), 0);
    assert.deepEqual(app.revocations(), { revoked: 1, failed: 0 });
}

test("revocation: a successful sign-in ends the whole Discord grant", async t => {
    const s = await setup(t);
    await s.signedIn();
    await revokedOnce(s);
    assert.deepEqual(s.control.revocations, [{ token: s.control.tokens[0], hint: "access_token", answer: "ok" }]);
});

test("revocation: every refused grant or profile still ends the Discord grant", async t => {
    for (const mode of ["scope", "duplicate", "bot", "ambiguous", "oversized", "lifetime"]) {
        await t.test(mode, async t => {
            const s = await setup(t);
            s.control.mode = mode;
            if (mode === "lifetime") s.control.expiresIn = "300";
            const b = await s.prompt();
            assert.ok((await b.page(b.path)).location === "/failed" && !b.jar.has(identityCookie));
            await revokedOnce(s);
        });
    }
});

test("revocation: a browser that leaves during the profile read still ends the grant", { timeout: 10_000 }, async t => {
    const s = await setup(t);
    s.control.mode = "hold";
    const req = await s.visit();
    await s.peer.waiting.promise;
    req.destroy();
    await revokedOnce(s);
});

test("revocation: a browser that leaves before Discord's token answer arrives still ends the grant", { timeout: 10_000 }, async t => {
    const s = await setup(t);
    const issued = Promise.withResolvers(), answer = Promise.withResolvers();
    s.control.issuing = () => { issued.resolve(); return answer.promise; };
    const b = await s.prompt();
    const callback = b.page(b.path);
    await issued.promise;
    const pending = await b.page("/pair");
    assert.equal((await b.page("/sign-out", { nonce: pending.nonce })).status, 303);
    // The person is not kept waiting for Discord.
    assert.equal((await callback).location, "/failed");
    assert.equal(s.control.revocations.length, 0);
    answer.resolve();
    await revokedOnce(s);
    assert.equal(s.peer.stats.profile, 0);
});

test("revocation: nothing is sent when no token was issued", async t => {
    const s = await setup(t);
    const cancelled = await s.prompt();
    assert.equal((await cancelled.page(cancelled.path.replace(/code=[^&]+/, "error=access_denied"))).location, "/failed");
    const unknown = await s.prompt();
    assert.equal((await unknown.page(unknown.path.replace(/code=[^&]+/, "code=" + random()))).location, "/failed");
    s.control.mode = "redirect";
    const redirected = await s.prompt();
    assert.equal((await redirected.page(redirected.path)).location, "/failed");
    await s.app.close();
    assert.ok(!s.sent.some(({ url }) => url === revocation));
    assert.deepEqual(s.app.revocations(), { revoked: 0, failed: 0 });
});

test("revocation: Discord never answering does not hold up sign-in, and shutdown stops waiting", { timeout: 10_000 }, async t => {
    const s = await setup(t);
    s.control.revoke = ["hold", "hold"];
    await s.signedIn();
    // Signed in, while the revocation is still unanswered.
    await s.control.revocationsReach(1);
    assert.deepEqual(s.app.revocations(), { revoked: 0, failed: 0 });
    const start = performance.now();
    assert.equal(await s.app.close(), "closed");
    assert.ok(performance.now() - start < 4000);
    assert.equal(s.app.revocations().failed, 1);
    const { length } = s.sent;
    await delay(100);
    assert.equal(s.sent.length, length);
});

test("revocation: an unanswered attempt ends at its own deadline", { timeout: 10_000 }, async t => {
    const s = await setup(t);
    const deadline = new AbortController(), timeout = AbortSignal.timeout.bind(AbortSignal);
    let attempts = 0;
    t.mock.method(AbortSignal, "timeout", ms => ms === 4000 && ++attempts === 1 ? deadline.signal : timeout(ms));
    s.control.revoke = ["hold"];
    await s.signedIn();
    await s.control.revocationsReach(1);
    deadline.abort();
    // The second attempt is answered.
    await s.control.revocationsReach(2);
    await s.app.close();
    assert.equal(attempts, 2);
    assert.deepEqual(s.app.revocations(), { revoked: 1, failed: 0 });
});

test("revocation: a temporary failure gets one more attempt", { timeout: 10_000 }, async t => {
    const s = await setup(t);
    s.control.revoke = [503];
    await s.signedIn();
    await s.control.revocationsReach(2);
    await s.app.close();
    assert.equal(s.control.live(), 0);
    assert.deepEqual(s.app.revocations(), { revoked: 1, failed: 0 });
});

test("revocation: a refusal is counted after two attempts and never breaks sign-in", { timeout: 10_000 }, async t => {
    const s = await setup(t);
    s.control.revoke = [401, 401, 401, 401];
    const b = await s.signedIn();
    await s.control.revocationsReach(2);
    await delay(1500);
    assert.equal(s.control.revocations.length, 2);
    assert.deepEqual(s.app.revocations(), { revoked: 0, failed: 1 });
    assert.ok((await b.page("/pair")).body.includes("@alice"));
});

test("revocation: shutdown during a profile read still ends the grant", { timeout: 10_000 }, async t => {
    const s = await setup(t);
    s.control.mode = "hold";
    await s.visit();
    await s.peer.waiting.promise;
    assert.equal(await s.app.close(), "closed");
    assert.equal(s.control.live(), 0);
    assert.deepEqual(s.app.revocations(), { revoked: 1, failed: 0 });
});

test("revocation: at most 64 run at once and the rest are counted as failed", { timeout: 10_000 }, async t => {
    let requests = 0;
    t.mock.method(globalThis, "fetch", () => {
        requests++;
        return new Promise(() => {});
    });
    const revoker = createRevoker("111222333444555666");
    const runs = Array.from({ length: 70 }, () => revoker.run(async slot => {
        slot.token = { value: random(), hint: "access_token" };
        return "signed in";
    }));
    assert.ok((await Promise.all(runs)).every(result => result === "signed in"));
    assert.deepEqual(revoker.counts(), { revoked: 0, failed: 6 });
    await delay(50);
    assert.equal(requests, 64);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    revoker.close();
    t.mock.timers.tick(2000);
    await revoker.settled;
    assert.deepEqual(revoker.counts(), { revoked: 0, failed: 70 });
    assert.equal(requests, 64);
});

test("revocation: at most 32 abandoned exchanges are waited for, and shutdown cancels them", { timeout: 10_000 }, async t => {
    const revoker = createRevoker("111222333444555666");
    let cancelled = 0;
    await Promise.allSettled(Array.from({ length: 40 }, () => revoker.run(async slot => {
        const { promise, reject } = Promise.withResolvers();
        promise.catch(() => {});
        slot.late = { outcome: promise, cancel() { cancelled++; reject(new Error("stopped")); } };
        throw new Error("left");
    })));
    assert.equal(cancelled, 8);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    revoker.close();
    t.mock.timers.tick(1999);
    assert.equal(cancelled, 8);
    t.mock.timers.tick(1);
    await revoker.settled;
    assert.equal(cancelled, 40);
    assert.deepEqual(revoker.counts(), { revoked: 0, failed: 0 });
});

test("revocation: tokens go only to Discord's profile and revocation endpoints", { timeout: 10_000 }, async t => {
    const written = [];
    for (const stream of [process.stdout, process.stderr]) {
        const write = stream.write.bind(stream);
        t.mock.method(stream, "write", (data, ...rest) => {
            written.push(String(data));
            return write(data, ...rest);
        });
    }
    const s = await setup(t);
    s.control.revoke = [401, 503];
    const seen = [];
    const native = async (route, fields) => {
        const res = await local(s.client, "/v1/native/" + route, { "content-type": "application/json" }, JSON.stringify(fields));
        seen.push(res);
        return JSON.parse(res.body);
    };
    const verifier = random();
    const { request_id, pairing_handle: handle } = await native("attempts", { ...scope, challenge: challenge(verifier), intent: "join" });
    const b = await s.prompt();
    const page = async (...args) => {
        const res = await b.page(...args);
        seen.push(res);
        return res;
    };
    await page(b.path);
    await page("/pair");
    const review = await page("/pair", { handle });
    await page("/consent", { nonce: review.nonce, action: "approve" });
    const { proof } = await native("redeem", { request_id, verifier });
    seen.push(Buffer.from(proof.split(".")[1], "base64url").toString());
    s.control.mode = "scope";
    const refused = await s.prompt();
    seen.push(await refused.page(refused.path));
    await s.control.revocationsReach(3);
    await s.app.close();
    reportRevocations(s.app, line => written.push(line));
    await delay(0);

    assert.equal(s.control.tokens.length, 4);
    const holds = text => s.control.tokens.some(token => text.includes(token));
    assert.ok(!holds(JSON.stringify(seen)) && !holds(written.join("")));
    for (const { url, authorization = "", body } of s.sent) {
        assert.ok(url.startsWith(discord + "/") && !holds(url));
        assert.ok(!holds(authorization) || url === profile);
        assert.ok(!holds(body) || url === revocation);
    }
});

test("revocation: the operator sees only running totals, once a minute at most", async t => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const counts = { revoked: 0, failed: 0 }, lines = [];
    const closed = Promise.withResolvers();
    reportRevocations({ revocations: () => ({ ...counts }), closed: closed.promise }, line => lines.push(line));
    counts.revoked = 5;
    t.mock.timers.tick(60_000);
    assert.deepEqual(lines, []);
    counts.failed = 2;
    t.mock.timers.tick(59_999);
    assert.deepEqual(lines, []);
    t.mock.timers.tick(1);
    t.mock.timers.tick(120_000);
    assert.deepEqual(lines, ["intercord-id: Discord token revocations since start: 2 failed, 5 succeeded\n"]);
    counts.failed = 3;
    closed.resolve("closed");
    await closed.promise;
    await null;
    assert.deepEqual(lines.slice(1), ["intercord-id: Discord token revocations since start: 3 failed, 5 succeeded\n"]);
});
