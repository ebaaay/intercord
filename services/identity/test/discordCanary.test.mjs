import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { Server } from "node:net";
import { text } from "node:stream/consumers";
import test from "node:test";

const site = "https://login.example";
const callback = "/oauth/discord/callback";
const discord = "https://discord.com";
const token = discord + "/api/oauth2/token";
const profile = discord + "/api/v10/users/@me";
const target = { origin: "https://chat.example", communityId: "retro" };
const destination = { ...target, name: "Arcade & Friends", domain: "games.example" };
const alice = { code: "alice-code", access: "alice-access", id: "810000000000000001" };
const bob = { code: "bob-code", access: "bob-access", id: "810000000000000002" };
const digest = value => createHash("sha256").update(value).digest("base64url");

function offline(name, run) {
    test(name, async t => {
        const deny = () => { throw new Error("Unexpected network request"); };
        const ambient = t.mock.method(globalThis, "fetch", deny);
        const logs = ["log", "info", "warn", "error", "debug"].map(key => t.mock.method(console, key, () => {}));
        const listen = t.mock.method(Server.prototype, "listen", deny);
        const login = await import("../src/browserLogin.mjs");
        t.after(() => {
            assert.equal(ambient.mock.callCount(), 0);
            assert.equal(listen.mock.callCount(), 0);
            assert.ok(logs.every(log => log.mock.callCount() === 0));
        });
        await run(t, login, listen);
    });
}

offline("canary: separate opt-in, no fixture crossover, secret, shared sink or endpoint override", async (_, login) => {
    const options = {
        mode: "discord-staging", loginOrigin: site, clientId: "101", destination,
        now: () => 1000, fetch: () => { throw new Error("Not expected"); }
    };
    for (const change of [
        { mode: undefined }, { mode: "fixture" }, { loginOrigin: "http://login.example" }, { loginOrigin: site + "/" },
        { env: {} }, { clientSecret: "synthetic-only" }, { clientId: "0" }, { fetch: undefined }, { now: null },
        { redirectUri: site + callback }, { destination: { ...destination, origin: "https://other.example/" } },
        { publish: () => {} }, { mockFetch: options.fetch }, { tokenEndpoint: "https://other.example" }
    ]) assert.throws(() => login.createDiscordCanary({ ...options, ...change }), /Invalid/);
    assert.throws(() => login.createDiscordCanary(Object.create(options)), /Invalid/);
    const mixed = { ...options, env: { INTERCORD_OAUTH_ORIGIN: site }, clientSecret: "synthetic-only", mockFetch: options.fetch };
    assert.throws(() => login.createBrowserLogin({ ...mixed, publish: () => {} }), /Invalid/);
    assert.throws(() => login.createPairedBrowserLogin(mixed), /Invalid/);
    const canary = login.createDiscordCanary(options);
    assert.deepEqual(Object.keys(canary).sort(), ["dispose", "handler", "native"]);
    // Neither a LAN peer nor a non-loopback local bind is trusted, even with forwarding headers.
    for (const [localAddress, remoteAddress] of [["192.0.2.1", "127.0.0.1"], ["127.0.0.1", "192.0.2.1"]]) {
        const headersDistinct = { host: ["login.example"], "x-forwarded-for": ["127.0.0.1"] };
        const res = { once() {}, writeHead(status) { this.status = status; }, end() {} };
        await canary.handler({ method: "GET", url: "/pair", headersDistinct, socket: { localAddress, remoteAddress } }, res);
        assert.equal(res.status, 400);
    }
    canary.dispose();
});

// Only the test owns a listener. Send cookies manually and never follow a redirect.
async function loopback(t, { createDiscordCanary }, listen, { failAt, pause, scope = target } = {}) {
    const clock = { ms: 1000 };
    const calls = [], nativeValues = [], privateValues = [...Object.values(alice), ...Object.values(bob), "private-refresh", "private-name"];
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    async function fetch(url, init) {
        calls.push({ url, ...init });
        if (url === pause) {
            entered.resolve(init.signal);
            await release.promise;
        }
        if (url === failAt) return Response.redirect("https://other.example");
        let data;
        if (url === token) {
            const person = [alice, bob].find(user => user.code === init.body.get("code"));
            privateValues.push(init.body.get("code_verifier"));
            data = { token_type: "Bearer", scope: "identify", access_token: person.access, expires_in: 600, refresh_token: "private-refresh" };
        } else if (url === profile) {
            const person = [alice, bob].find(user => init.headers.authorization === "Bearer " + user.access);
            data = { id: person.id, username: "private-name" };
        } else throw new Error("Unexpected provider request");
        return Object.defineProperty(Response.json(data), "url", { value: url });
    }
    const options = {
        mode: "discord-staging", clientId: "101", loginOrigin: site, fetch, now: () => clock.ms, destination: { ...destination, ...scope }
    };
    const app = createDiscordCanary(options);
    options.destination.communityId = "changed";
    options.loginOrigin = "https://other.example";
    listen.mock.restore();
    const server = createServer(app.handler);
    t.after(async () => {
        app.dispose();
        release.resolve();
        await server[Symbol.asyncDispose]();
        const requests = JSON.stringify(calls.map(r => [r.url, r.headers, String(r.body)]));
        assert.ok(!nativeValues.some(value => requests.includes(value)), "Native value in provider request");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port, address } = server.address();
    assert.equal(address, "127.0.0.1");

    async function send(path, cookie, form, extra) {
        const headers = { host: "login.example", ...extra };
        if (cookie) headers.cookie = cookie;
        const body = form && new URLSearchParams(form).toString();
        if (form) {
            headers.origin ??= site;
            headers["content-type"] = "application/x-www-form-urlencoded";
            headers["content-length"] = Buffer.byteLength(body);
        }
        const req = request({
            hostname: "127.0.0.1", port, path, method: form ? "POST" : "GET", headers, agent: false,
            signal: AbortSignal.timeout(5000)
        });
        const response = once(req, "response");
        req.end(body);
        const [res] = await response;
        const result = { status: res.statusCode, headers: res.headers, body: await text(res) };
        assert.equal(result.headers["cache-control"], "no-store");
        const output = JSON.stringify(result);
        assert.ok(![...privateValues, ...nativeValues].some(value => output.includes(value)), "Private value in browser output");
        if (result.status === 303) assert.equal(result.body, "");
        return result;
    }

    function begin(owner = {}) {
        const proof = randomBytes(32).toString("base64url");
        const { requestId, pairingHandle: handle } = app.native.approve(owner, digest(proof));
        nativeValues.push(requestId, handle, proof, digest(proof));
        async function pair() {
            const { status, body, headers } = await send("/pair", undefined, { handle });
            assert.equal(status, 200);
            assert.doesNotMatch(body, /simulation/i);
            for (const label of ["Arcade &amp; Friends", scope.origin, scope.communityId, "Discord", "identify", "Discord ID"]) {
                assert.ok(body.replaceAll("<wbr>", "").includes(label));
            }
            const [cookie, ...flags] = headers["set-cookie"][0].split(/;\s*/);
            assert.match(cookie, /^__Host-IntercordLogin=[\w-]{43}$/);
            assert.deepEqual(flags.sort(), ["HttpOnly", "Max-Age=120", "Path=/", "SameSite=Lax", "Secure"]);
            const nonce = body.match(/name="nonce" value="([\w-]{43})"/)?.[1];
            assert.ok(nonce);
            privateValues.push(nonce, cookie.split("=")[1]);
            return { cookie, nonce };
        }
        return {
            handle, pair, cancel: () => app.native.cancel(owner, requestId),
            redeem: (who = owner) => app.native.redeem(who, requestId, proof)
        };
    }

    async function approve({ cookie, nonce }, { code } = alice) {
        const { headers, status } = await send("/consent", cookie, { action: "approve", nonce });
        assert.equal(status, 303);
        const url = new URL(headers.location);
        assert.equal(url.origin + url.pathname, discord + "/api/oauth2/authorize");
        const params = url.searchParams;
        assert.equal(params.get("client_id"), "101");
        assert.equal(params.get("redirect_uri"), site + callback);
        assert.equal(params.get("code_challenge_method"), "S256");
        assert.equal(params.get("scope"), "identify");
        const state = params.get("state");
        privateValues.push(state);
        const path = callback + "?" + new URLSearchParams({ state, code, iss: discord });
        return { path, cookie, challenge: params.get("code_challenge"), finish: () => send(path, cookie) };
    }
    return { begin, approve, send, calls, entered: entered.promise, release: release.resolve, clock };
}

offline("canary: crossed reviews and callbacks cannot exchange or read another native owner's result", async (...args) => {
    const f = await loopback(...args);
    const owner = {}, a = f.begin(owner), b = f.begin();
    const page = await f.send("/pair");
    assert.doesNotMatch(page.body, /simulation/i);
    assert.match(page.body, /Discord/);
    for (const path of ["/consent", "/pair?handle=ignored", "/native", "/redeem"]) assert.equal((await f.send(path)).status, 400);
    const form = { handle: a.handle };
    for (const extra of [{ host: "other.example" }, { origin: target.origin }]) {
        assert.equal((await f.send("/pair", undefined, form, extra)).status, 400);
    }
    assert.equal((await f.send("/pair", undefined, { ...form, communityId: "other" })).status, 400);
    const left = await a.pair(), right = await b.pair();
    assert.equal((await f.send("/pair", undefined, form)).status, 400);
    const approval = { action: "approve", nonce: left.nonce };
    assert.equal((await f.send("/consent", right.cookie, approval)).status, 400);
    assert.equal((await f.send("/consent", left.cookie, approval, { origin: target.origin })).status, 400);
    const A = await f.approve(left), B = await f.approve(right, bob);
    assert.equal((await f.send(A.path, B.cookie)).status, 400);
    assert.equal((await f.send(A.path, A.cookie, undefined, { host: "other.example" })).status, 400);
    assert.deepEqual(f.calls, []);
    assert.equal((await B.finish()).headers.location, "/complete");
    assert.equal((await B.finish()).status, 400);
    assert.equal(await a.redeem(), undefined);
    assert.equal(await b.redeem(owner), undefined);
    assert.deepEqual(await b.redeem(), { destination: target, subject: bob.id });
    assert.equal((await A.finish()).headers.location, "/complete");
    assert.deepEqual(await a.redeem(), { destination: target, subject: alice.id });
    assert.equal(await a.redeem(), undefined);
    assert.doesNotMatch((await f.send("/complete")).body, /simulation/i);
    assert.deepEqual(f.calls.map(r => [r.method, r.url, r.redirect]), [
        ["POST", token, "manual"], ["GET", profile, "manual"], ["POST", token, "manual"], ["GET", profile, "manual"]
    ]);
    for (const [call, attempt] of [[f.calls[0], B], [f.calls[2], A]]) {
        assert.equal(call.headers.authorization, undefined);
        assert.equal(call.body.size, 5);
        assert.equal(call.body.get("client_id"), "101");
        assert.equal(call.body.get("redirect_uri"), site + callback);
        assert.equal(digest(call.body.get("code_verifier")), attempt.challenge);
        assert.equal(call.body.has("client_secret"), false);
    }
});

offline("canary: handles and callback cookies never cross configured operator scopes", async (...args) => {
    const other = { origin: "https://second.example", communityId: target.communityId };
    const first = await loopback(...args);
    const second = await loopback(...args, { scope: other });
    const a = first.begin(), b = second.begin();
    assert.equal((await second.send("/pair", undefined, { handle: a.handle })).status, 400);
    const A = await first.approve(await a.pair()), B = await second.approve(await b.pair(), bob);
    assert.equal((await second.send(A.path, A.cookie)).status, 400);
    assert.equal((await first.send(B.path, B.cookie)).status, 400);
    assert.deepEqual([...first.calls, ...second.calls], []);
    assert.equal((await B.finish()).headers.location, "/complete");
    assert.equal((await A.finish()).headers.location, "/complete");
    assert.deepEqual(await b.redeem(), { destination: other, subject: bob.id });
    assert.deepEqual(await a.redeem(), { destination: target, subject: alice.id });
});

offline("canary: original native expiry and cancellation stop private delivery during a staged profile lookup", async (...args) => {
    const f = await loopback(...args, { pause: profile });
    const expired = f.begin();
    f.clock.ms += 30_000;
    const review = await expired.pair();
    f.clock.ms += 90_000;
    const denied = await f.send("/consent", review.cookie, { action: "approve", nonce: review.nonce });
    assert.equal(denied.headers.location, "/failed");
    assert.equal(await expired.redeem(), undefined);
    assert.deepEqual(f.calls, []);
    const current = f.begin();
    const pending = (await f.approve(await current.pair())).finish();
    const signal = await Promise.race([f.entered, pending.then(() => null)]);
    assert.ok(signal && !signal.aborted);
    current.cancel();
    assert.ok(signal.aborted);
    f.release();
    assert.equal((await pending).headers.location, "/failed");
    assert.equal(await current.redeem(), undefined);
});

for (const failAt of [token, profile]) {
    offline("canary: no redirect or retry from " + failAt, async (...args) => {
        const f = await loopback(...args, { failAt });
        const current = f.begin();
        const attempt = await f.approve(await current.pair());
        assert.equal((await attempt.finish()).headers.location, "/failed");
        assert.equal((await attempt.finish()).status, 400);
        assert.equal(await current.redeem(), undefined);
        assert.equal(f.calls.length, failAt === token ? 1 : 2);
    });
}
