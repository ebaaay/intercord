import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { Server } from "node:net";
import { text } from "node:stream/consumers";
import test from "node:test";

import { createNativeHandoff } from "../src/nativeHandoff.mjs";

const login = "https://login.example";
const callback = "/oauth/discord/callback";
const discord = "https://discord.com";
const token = "POST " + discord + "/api/oauth2/token";
const profile = "GET " + discord + "/api/v10/users/@me";
const target = { origin: "https://chat.example", communityId: "retro" };
const destination = { ...target, name: "Arcade & Friends", domain: "games.example" };
const config = {
    mode: "fixture", clientId: "101", clientSecret: "synthetic-client-secret",
    env: { INTERCORD_OAUTH_ORIGIN: login }, destination
};
const alice = { code: "alice-code", access: "alice-access", id: "810000000000000001" };
const bob = { code: "bob-code", access: "bob-access", id: "810000000000000002" };

// Guard import and construction, including when running just one named test.
// The only listener belongs to the test, not to the application.
async function create(t, options) {
    const listen = t.mock.method(Server.prototype, "listen", () => { throw new Error("Unexpected listener"); });
    try {
        const { createBrowserLogin } = await import("../src/browserLogin.mjs");
        return createBrowserLogin(options);
    } finally {
        listen.mock.restore();
        assert.equal(listen.mock.callCount(), 0);
    }
}

function guard(t) {
    const ambient = t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected fetch"); });
    const logs = ["log", "info", "warn", "error", "debug"].map(key => t.mock.method(console, key, () => {}));
    t.after(() => {
        assert.equal(ambient.mock.callCount(), 0);
        assert.ok(logs.every(log => log.mock.callCount() === 0), "Unexpected diagnostic");
    });
}

function fixture(t, options) {
    guard(t);
    return loopback(t, options);
}

async function loopback(t, {
    pause, failSink, name = destination.name, now, publish, nativeValues = [], env = config.env
} = {}) {
    const site = env.INTERCORD_OAUTH_ORIGIN;
    const clock = { ms: 1000 };
    const calls = [], received = [], tokenRedirects = [];
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    let nativeDataSent = false;
    const privateValues = [
        ...nativeValues, config.clientSecret, ...Object.values(alice), ...Object.values(bob),
        "private-refresh", "private-name", "private-sink-error", "private-denial"
    ];

    async function mockFetch(url, init) {
        if (nativeValues.length) {
            const outgoing = JSON.stringify([url, [...new Headers(init.headers)], String(init.body)]);
            nativeDataSent ||= nativeValues.some(value => outgoing.includes(value));
        }
        const operation = init.method + " " + url;
        calls.push(operation);
        if (operation === pause) {
            pause = undefined;
            entered.resolve(init.signal);
            await release.promise; // Deliver even after cancellation to exercise the final fence.
        }
        if (operation === token) {
            const form = new URLSearchParams(init.body);
            tokenRedirects.push(form.getAll("redirect_uri"));
            const user = [alice, bob].find(user => user.code === form.get("code"));
            privateValues.push(form.get("code_verifier"), init.headers.authorization.slice(6));
            return Response.json({
                token_type: "Bearer", access_token: user.access, refresh_token: "private-refresh",
                scope: "identify", expires_in: 600
            });
        }
        if (operation === profile) {
            const user = [alice, bob].find(user => init.headers.authorization === "Bearer " + user.access);
            return Response.json({ id: user.id, username: "private-name" });
        }
        throw new Error("Unexpected provider operation");
    }

    function collect(...args) {
        received.push(args);
        if (failSink) throw new Error("private-sink-error");
    }

    const configured = { ...destination, name };
    const app = await create(t, {
        ...config, env, destination: configured, mockFetch, now: now ?? (() => clock.ms),
        publish: publish ?? collect
    });
    // The display and approval must use the same configuration snapshot.
    configured.origin = "https://other.example";
    configured.communityId = "other";

    const handle = t.mock.fn(app.handler);
    const server = createServer(handle);
    t.after(async () => {
        app.dispose();
        release.resolve();
        const closed = server[Symbol.asyncDispose]();
        server.closeAllConnections();
        await closed;
        assert.equal(server.listening, false);
        assert.equal(nativeDataSent, false, "Native data in a mock provider request");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port, address } = server.address();
    assert.equal(address, "127.0.0.1");

    // The Host header models a trusted HTTPS frontend. No TLS, browser, DNS,
    // redirect following or real provider connection is involved here.
    async function send(path, cookie, form, extra = {}, signal = AbortSignal.timeout(5000)) {
        const headers = { host: new URL(site).host, ...extra };
        if (cookie) headers.cookie = cookie;
        const body = form && new URLSearchParams(form).toString();
        if (form) {
            headers["content-type"] = "application/x-www-form-urlencoded";
            headers["content-length"] = Buffer.byteLength(body);
        }
        const req = request({
            hostname: "127.0.0.1", port, agent: false, path, method: form ? "POST" : "GET",
            headers, signal
        });
        const reply = once(req, "response");
        req.end(body);
        const [res] = await reply;
        const result = { status: res.statusCode, headers: res.headers, body: await text(res) };
        const consent = path === "/consent" && !form && result.status === 200;
        assert.equal(res.headers["content-type"], (consent ? "text/html" : "text/plain") + "; charset=utf-8");
        if (["/complete", "/failed", "/cancelled"].includes(path)) assert.equal(result.status, 200);
        assert.equal(res.headers["cache-control"], "no-store");
        assert.equal(res.headers["referrer-policy"], consent ? "same-origin" : "no-referrer");
        if (!consent) assert.ok(!res.headers["set-cookie"], "A late response must not overwrite a cookie");
        if (result.status === 303) assert.ok(!result.body, "Redirect must not reflect callback parameters");
        const output = JSON.stringify(result);
        assert.ok(!privateValues.some(value => output.includes(value)), "Private data in browser output");
        return result;
    }

    async function prompt(previous) {
        const { status, headers, body } = await send("/consent", previous);
        assert.equal(status, 200);
        assert.equal(headers["set-cookie"]?.length, 1);
        const [cookie, ...flags] = headers["set-cookie"][0].split(/;\s*/);
        assert.ok(/^__Host-IntercordLogin=[\w-]{43}$/.test(cookie));
        assert.deepEqual(flags.sort(), ["HttpOnly", "Max-Age=120", "Path=/", "SameSite=Lax", "Secure"]);
        const nonce = body.match(/<input type="hidden" name="nonce" value="([\w-]{43})"/)?.[1];
        assert.ok(nonce && !body.includes(cookie.split("=")[1]));
        privateValues.push(nonce, cookie.split("=")[1]);
        return { cookie, nonce, body };
    }

    async function approve({ cookie, nonce }, user = alice) {
        const res = await send("/consent", cookie, { action: "approve", nonce }, { origin: site });
        assert.equal(res.status, 303);
        const url = new URL(res.headers.location);
        assert.equal(url.origin + url.pathname, discord + "/api/oauth2/authorize");
        assert.deepEqual(url.searchParams.getAll("redirect_uri"), [site + callback]);
        assert.equal(url.searchParams.get("scope"), "identify");
        const state = url.searchParams.get("state");
        assert.ok(/^[\w-]{43}$/.test(state));
        privateValues.push(state);
        const query = new URLSearchParams({ state, iss: discord, code: user.code });
        return { cookie, path: callback + "?" + query, state };
    }

    async function hold(browser) {
        const client = new AbortController();
        const timeout = AbortSignal.timeout(5000);
        const pending = send(browser.path, browser.cookie, undefined, {}, AbortSignal.any([client.signal, timeout]));
        const signal = await Promise.race([entered.promise, pending.then(() => null)]);
        assert.ok(signal && !signal.aborted, "Provider operation was not reached");

        const { arguments: [, response], result } = handle.mock.calls.at(-1);
        async function disconnect() {
            const closed = once(response, "close", { signal: timeout });
            client.abort();
            await Promise.all([closed, assert.rejects(pending, { code: "ABORT_ERR" })]);
            assert.equal(signal.aborted, true, "Closing the browser must cancel the pending exchange");
            release.resolve();
            await result; // Wait for the late mock reply to pass through the actual callback handler.
        }
        return { signal, disconnect, finish: () => { release.resolve(); return pending; } };
    }

    return { clock, calls, received, tokenRedirects, prompt, approve, send, hold, dispose: app.dispose };
}

function redirect(response, path) {
    assert.equal(response.status, 303);
    assert.equal(response.headers.location, path);
}

function denied(response) {
    assert.equal(response.status, 400);
    assert.equal(response.headers.location, undefined);
    assert.equal(response.body, "Invalid request.");
}

test("import and construction never listen, and the fixture requires explicit configuration", async t => {
    guard(t);
    const complete = { ...config, mockFetch: () => {}, now: () => 0, publish: () => {} };
    assert.equal(await create(t), undefined);
    assert.equal(await create(t, { ...complete, mode: undefined }), undefined);
    for (const change of [
        { mode: "other" }, { mockFetch: undefined }, { env: undefined }, { redirectUri: target.origin + callback },
        { destination: { ...destination, communityId: "" } }
    ]) await assert.rejects(create(t, { ...complete, ...change }), /Invalid/);
});

test("the OAuth origin must be a canonical HTTPS domain, not a full redirect URI", async t => {
    guard(t);
    const options = { ...config, mockFetch: () => {}, now: () => 0, publish: () => {} };
    for (const value of [
        undefined, null, "", 123, "login.example", "http://login.example", "ftp://login.example", "https://localhost",
        "https://Login.example", "https://login.example.", "https://127.0.0.1", "https://[::1]",
        "https://user:pass@login.example", login + ":443", login + ":8443", login + "/", login + callback,
        login + "/path", login + "?query", login + "#fragment", login + " ", login + "\n"
    ]) {
        const env = { INTERCORD_OAUTH_ORIGIN: value };
        await assert.rejects(create(t, { ...options, env }), { message: "Invalid browser login configuration" });
    }
});

test("switching the OAuth origin pins each handler, approval and token exchange to its own host", async t => {
    guard(t);
    const env = { INTERCORD_OAUTH_ORIGIN: login };
    const first = await loopback(t, { env });
    const next = "https://signin.second.example";
    env.INTERCORD_OAUTH_ORIGIN = next;
    const second = await loopback(t, { env });

    for (const [f, site, other] of [[first, login, next], [second, next, login]]) {
        const page = await f.prompt();
        const { cookie, nonce } = page;
        denied(await f.send("/consent", cookie, { action: "approve", nonce }, { origin: other }));
        const { path } = await f.approve(page);
        denied(await f.send(path, cookie, undefined, {
            host: new URL(other).host, "x-forwarded-host": new URL(site).host
        }));
        denied(await f.send(path.replace(callback, callback + "/"), cookie));
        assert.deepEqual(f.calls, []);
        redirect(await f.send(path, cookie, undefined, { "x-forwarded-host": new URL(other).host }), "/complete");
        assert.deepEqual(f.calls, [token, profile]);
        assert.deepEqual(f.tokenRedirects, [[site + callback]]);
        assert.deepEqual(f.received, [[target, alice.id]]);
    }
});

test("consent uses the trimmed 100-code-point desktop metadata boundary", async t => {
    const pad = String.fromCodePoint(0x1F3AE);
    const label = pad.repeat(100);
    const f = await fixture(t, { name: " " + label + " " });
    assert.ok((await f.prompt()).body.includes(">" + label + "<"));
    for (const name of [label + pad, "one\u2028two", "one\u2029two"]) {
        await assert.rejects(create(t, {
            ...config, destination: { ...destination, name }, mockFetch: () => {}, now: () => 0, publish: () => {}
        }), /Invalid/);
    }
});

test("consent binds the displayed destination to one real broker exchange and one private result", async t => {
    const f = await fixture(t);
    const page = await f.prompt();
    for (const label of [
        "Arcade &amp; Friends", destination.domain, target.origin, target.communityId,
        '<form method="post" action="/consent">', 'name="action" value="approve"', 'name="action" value="cancel"'
    ]) assert.ok(page.body.includes(label));
    const browser = await f.approve(page);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.received, []);
    denied(await f.send("/consent", page.cookie, { action: "approve", nonce: page.nonce }, { origin: login }));
    denied(await f.send(browser.path));
    redirect(await f.send(browser.path, browser.cookie), "/complete");
    assert.equal((await f.send("/complete")).body, "Test complete. No account was signed in.");
    denied(await f.send(browser.path, browser.cookie));
    assert.deepEqual(f.calls, [token, profile]);
    assert.deepEqual(f.received, [[target, alice.id]]);
});

test("only the matching host, Origin, cookie and exact consent form can approve; cancel is final", async t => {
    const f = await fixture(t);
    denied(await f.send("/consent", undefined, undefined, { host: "other.example" }));
    denied(await f.send("/consent?communityId=other"));
    const { nonce, cookie } = await f.prompt();
    const other = await f.prompt();
    const form = { nonce, action: "approve" };
    const headers = { origin: login };
    denied(await f.send("/consent", undefined, form, headers));
    denied(await f.send("/consent", other.cookie, form, headers));
    denied(await f.send("/consent", cookie, form));
    denied(await f.send("/consent", cookie, form, { origin: target.origin }));
    denied(await f.send("/consent", cookie, { ...form, communityId: "other" }, headers));
    await f.approve({ nonce, cookie }); // Invalid submissions did not consume the valid form.
    const cancel = { nonce: other.nonce, action: "cancel" };
    redirect(await f.send("/consent", other.cookie, cancel, headers), "/cancelled");
    assert.equal((await f.send("/cancelled")).body, "Test cancelled.");
    denied(await f.send("/consent", other.cookie, { ...cancel, action: "approve" }, headers));
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.received, []);
});

test("crossed callbacks and an in-flight duplicate preserve both rightful browsers", async t => {
    const f = await fixture(t, { pause: token });
    const a = await f.approve(await f.prompt(), alice);
    const b = await f.approve(await f.prompt(), bob);
    assert.ok(a.cookie !== b.cookie && a.state !== b.state);
    denied(await f.send(a.path, b.cookie));
    denied(await f.send(b.path, a.cookie));
    assert.deepEqual(f.calls, []);
    const slow = await f.hold(a);
    denied(await f.send(a.path, a.cookie));
    redirect(await f.send(b.path, b.cookie), "/complete");
    assert.deepEqual(f.received, [[target, bob.id]]);
    assert.equal(slow.signal.aborted, false);
    redirect(await slow.finish(), "/complete");
    assert.deepEqual(f.calls, [token, token, profile, profile]);
    assert.deepEqual(f.received, [[target, bob.id], [target, alice.id]]);
});

// The trusted test caller pairs one native request with one loopback handler.
// No request identifier, verifier or challenge is supplied by the browser.
function nativeFixture(t) {
    guard(t);
    const clock = { ms: 0 };
    const now = () => clock.ms;
    const handoff = createNativeHandoff({ now });
    t.after(handoff.dispose);
    const nativeValues = [];

    function begin() {
        const owner = {};
        const verifier = randomBytes(32).toString("base64url");
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        const { requestId, publish, cancel } = handoff.begin(owner, target, challenge);
        nativeValues.push(requestId, verifier, challenge);
        let opened = false;
        async function open(user, pause) {
            assert.ok(!opened, "One browser per native request");
            opened = true;
            const f = await loopback(t, { now, pause, publish, nativeValues });
            const browser = await f.approve(await f.prompt(), user);
            return { ...browser, calls: f.calls, send: f.send, hold: () => f.hold(browser) };
        }
        return { open, cancel, redeem: () => handoff.redeem(owner, requestId, verifier) };
    }
    return { clock, begin };
}

test("native handoff: two HTTP consents for one destination complete in reverse order", async t => {
    const { begin } = nativeFixture(t);
    const first = begin(), second = begin();
    const a = await first.open(alice, profile);
    const b = await second.open(bob);

    denied(await a.send(b.path, a.cookie));
    denied(await b.send(a.path, b.cookie));
    assert.deepEqual([a.calls, b.calls], [[], []]);
    const slow = await a.hold();
    redirect(await b.send(b.path, b.cookie), "/complete");
    assert.equal((await a.send("/complete")).status, 200); // A static page is not a handoff.
    assert.equal(await first.redeem(), undefined);
    assert.deepEqual(await second.redeem(), { destination: target, subject: bob.id });
    assert.equal(await second.redeem(), undefined);

    assert.equal(slow.signal.aborted, false);
    redirect(await slow.finish(), "/complete");
    assert.deepEqual(await first.redeem(), { destination: target, subject: alice.id });
    assert.equal(await first.redeem(), undefined);
    assert.deepEqual([a.calls, b.calls], [[token, profile], [token, profile]]);
});

test("native handoff: cancellation and expiry reject late profiles while browser consent remains valid", async t => {
    const { clock, begin } = nativeFixture(t);
    for (const action of ["expire", "cancel"]) {
        const request = begin();
        clock.ms += 30_000;
        const browser = await request.open(alice, profile);
        const slow = await browser.hold();
        if (action === "cancel") request.cancel();
        else clock.ms += 90_000; // Only the native request has reached its deadline.
        assert.equal(slow.signal.aborted, false);
        redirect(await slow.finish(), "/failed");
        assert.equal(await request.redeem(), undefined);
        denied(await browser.send(browser.path, browser.cookie));
        assert.deepEqual(browser.calls, [token, profile]);
    }
});

test("a disconnected callback cancels the exchange and a fresh consent can still complete", async t => {
    guard(t);
    for (const pause of [token, profile]) {
        const f = await loopback(t, { pause });
        const old = await f.approve(await f.prompt(), alice);
        const slow = await f.hold(old);
        await slow.disconnect();
        denied(await f.send(old.path, old.cookie));
        const before = pause === token ? [token] : [token, profile];
        assert.deepEqual(f.calls, before);
        assert.deepEqual(f.received, []);

        const fresh = await f.approve(await f.prompt(old.cookie), bob);
        redirect(await f.send(fresh.path, fresh.cookie), "/complete");
        assert.deepEqual(f.calls, [...before, token, profile]);
        assert.deepEqual(f.received, [[target, bob.id]]);
    }
});

test("a replacement rotates the cookie and outlives its predecessor's late response", async t => {
    const f = await fixture(t, { pause: token });
    const old = await f.approve(await f.prompt());
    const slow = await f.hold(old);
    const next = await f.approve(await f.prompt(old.cookie), bob);
    assert.ok(next.cookie !== old.cookie);
    assert.equal(slow.signal.aborted, true);
    redirect(await slow.finish(), "/failed");
    redirect(await f.send(next.path, next.cookie), "/complete");
    assert.deepEqual(f.calls, [token, token, profile]);
    assert.deepEqual(f.received, [[target, bob.id]]);
});

test("expiry before approval or callback prevents even the first provider request", async t => {
    const f = await fixture(t);
    const { cookie, nonce } = await f.prompt();
    f.clock.ms += 120_000;
    denied(await f.send("/consent", cookie, { nonce, action: "approve" }, { origin: login }));
    const page = await f.prompt();
    f.clock.ms += 30_000;
    const browser = await f.approve(page);
    f.clock.ms += 90_000;
    denied(await f.send(browser.path, browser.cookie));
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.received, []);
});

test("expiry as the broker starts cannot leave a detached prompt timer", async t => {
    const schedule = t.mock.method(globalThis, "setTimeout");
    const clear = t.mock.method(globalThis, "clearTimeout");
    // GET, POST, complete form, then broker admission exactly at the GET deadline.
    const samples = [0, 119_999, 119_999];
    const f = await fixture(t, { now: () => samples.shift() ?? 120_000 });
    const { nonce, cookie } = await f.prompt();
    redirect(await f.send("/consent", cookie, { nonce, action: "approve" }, { origin: login }), "/failed");
    f.dispose();
    const timers = schedule.mock.calls.filter(call => call.arguments[1] === 120_000);
    assert.ok(timers.length > 0);
    assert.ok(timers.every(timer => clear.mock.calls.some(call => call.arguments[0] === timer.result)));
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.received, []);
});

test("the original consent deadline wins even while the younger broker exchange is valid", async t => {
    const f = await fixture(t, { pause: profile });
    const page = await f.prompt();
    f.clock.ms += 30_000;
    const slow = await f.hold(await f.approve(page));
    f.clock.ms += 90_000;
    redirect(await slow.finish(), "/failed");
    assert.deepEqual(f.calls, [token, profile]);
    assert.deepEqual(f.received, []);
});

test("a bound denial and a failed private sink both terminate at the same clean local result", async t => {
    const f = await fixture(t, { failSink: true });
    const a = await f.approve(await f.prompt());
    const denial = new URLSearchParams({
        state: a.state, iss: discord, error: "access_denied", error_description: "private-denial"
    });
    redirect(await f.send(callback + "?" + denial, a.cookie), "/failed");
    denied(await f.send(a.path, a.cookie));
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.received, []);
    const b = await f.approve(await f.prompt());
    redirect(await f.send(b.path, b.cookie), "/failed");
    denied(await f.send(b.path, b.cookie));
    assert.equal((await f.send("/failed")).body, "Test not completed.");
    assert.deepEqual(f.calls, [token, profile]);
    assert.deepEqual(f.received, [[target, alice.id]]); // The sink ran and threw exactly once.
});

test("dispose aborts an in-flight exchange, blocks publication and keeps future requests inert", async t => {
    const f = await fixture(t, { pause: profile });
    const browser = await f.approve(await f.prompt());
    const slow = await f.hold(browser);
    f.dispose();
    assert.equal(slow.signal.aborted, true);
    for (const res of [await slow.finish(), await f.send("/consent"), await f.send(browser.path, browser.cookie)]) {
        assert.equal(res.status, 503);
        assert.equal(res.headers.location, undefined);
    }
    assert.deepEqual(f.calls, [token, profile]);
    assert.deepEqual(f.received, []);
});
