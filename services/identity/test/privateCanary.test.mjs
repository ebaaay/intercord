import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import * as http from "node:http";
import * as https from "node:https";
import { Server } from "node:net";
import { text } from "node:stream/consumers";
import test from "node:test";
import { connect } from "node:tls";

import * as login from "../src/browserLogin.mjs";

const local = "127.0.0.1";
const host = "login.example";
const site = "https://" + host;
const callback = "/oauth/discord/callback";
const assertion = "cf-access-jwt-assertion";
const accepted = "synthetic.assertion.accepted";
const destination = { name: "Arcade", domain: "games.example", origin: "https://chat.example", communityId: "retro" };
const forwarded = { "x-forwarded-proto": "https", "x-forwarded-for": "10.1.0.2", "cf-connecting-ip": "10.1.0.2" };

function config() {
    return {
        mode: "private-discord-staging", loginOrigin: site, clientId: "101", destination, now: () => 1000,
        localAddress: local, connectorAddresses: [local], verifyAccess: () => false, bindNative() {},
        fetch: () => { throw new Error("Unexpected provider request"); }
    };
}

test("private canary: explicit, separate configuration and no raw native API or implicit listener", t => {
    const listen = t.mock.method(Server.prototype, "listen", () => { throw new Error("Unexpected listener"); });
    const options = config();
    assert.equal(typeof login.createPrivateDiscordCanary, "function");
    for (const change of [
        { mode: "discord-staging" }, { mode: "fixture" }, { now: null }, { loginOrigin: site + "/" }, { fetch: undefined },
        { localAddress: "0.0.0.0" }, { localAddress: "login.example" }, { localAddress: ["10.1.0.3"] }, { connectorAddresses: [] },
        { now: async () => 1 }, { bindNative: async () => {} }, { connectorAddresses: [["10.1.0.4"]] },
        { connectorAddresses: ["192.0.2.1"] }, { connectorAddresses: [local, local] }, { connectorAddresses: ["10.0.0.0/8"] },
        { connectorAddresses: Array(2) }, { connectorAddresses: Array.from({ length: 17 }, (_, i) => "10.0.0." + i) },
        { verifyAccess: undefined }, { verifyAccess: async () => true }, { bindNative: null }, { bindNative: native => native },
        { clientSecret: "unused" }, { publish() {} }, { env: {} }, { redirectUri: site + callback }
    ]) assert.throws(() => login.createPrivateDiscordCanary({ ...options, ...change }), /Invalid/);
    assert.throws(() => login.createDiscordCanary(options), /Invalid/);
    assert.throws(() => login.createPairedBrowserLogin(options), /Invalid/);
    let leaked;
    assert.throws(() => login.createPrivateDiscordCanary({
        ...options, bindNative(native) { leaked = native; throw new Error("private failure"); }
    }), /Invalid/);
    assert.equal(leaked.approve({}, randomBytes(32).toString("base64url")), undefined);
    const app = login.createPrivateDiscordCanary({
        ...options, localAddress: "192.168.1.10", connectorAddresses: ["172.16.0.1", "10.1.0.2"]
    });
    assert.deepEqual(Object.keys(app).sort(), ["dispose", "handler"]);
    app.dispose();
    assert.equal(listen.mock.callCount(), 0);
});

// Disposable TLS-PSK authenticates the test peer without a certificate file.
// This tests the real socket, SNI and HTTP dispatch, not connector CA trust.
async function fixture(t, { plain = false, verify, pause, version = "TLSv1.2", ...changes } = {}) {
    const psk = randomBytes(32);
    const tls = { ciphers: "PSK-AES128-GCM-SHA256", maxVersion: version, minVersion: version };
    const api = plain ? http : https;
    const ambient = t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected fetch"); });
    const logs = ["log", "info", "warn", "error", "debug"].map(key => t.mock.method(console, key, () => {}));
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const calls = [], checks = [], privateValues = [accepted, "private-code", "private-token", "private-name", "9930101"];
    let native, ticks = 0;
    const options = {
        ...config(), now: () => ++ticks,
        bindNative(bound) { assert.equal(native, undefined); native = bound; },
        verifyAccess(headers) {
            checks.push(Object.keys(headers));
            return verify ? verify(headers) : headers[assertion][0] === accepted;
        },
        async fetch(url, init) {
            calls.push(url);
            if (pause && calls.length === 2) {
                entered.resolve(init.signal);
                await release.promise;
            }
            const data = calls.length === 1
                ? { token_type: "Bearer", scope: "identify", access_token: "private-token", expires_in: 60 }
                : { id: "9930101", username: "private-name" };
            return Object.defineProperty(Response.json(data), "url", { value: url });
        },
        ...changes
    };
    const app = login.createPrivateDiscordCanary(options);
    options.connectorAddresses.splice(0);
    options.verifyAccess = () => true;
    options.localAddress = "10.1.0.1";
    const server = api.createServer({ ...tls, pskCallback: (_, id) => id === "test" ? psk : null }, app.handler);
    t.after(async () => {
        app.dispose();
        release.resolve();
        server.closeAllConnections();
        await server[Symbol.asyncDispose]();
        assert.equal(ambient.mock.callCount(), 0);
        assert.ok(logs.every(log => log.mock.callCount() === 0));
    });
    server.listen(0, local);
    await once(server, "listening");
    const port = server.address().port;
    function client(servername) {
        return {
            ...tls, servername, port, pskCallback: () => ({ psk, identity: "test" }),
            checkServerIdentity: (name, cert) => name === servername && !Object.keys(cert).length
                ? undefined : new Error("Unexpected PSK peer"),
            signal: AbortSignal.timeout(5000)
        };
    }
    async function send(path, { sni = host, extra, auth = accepted, cookie, form, method = form ? "POST" : "GET" } = {}) {
        const headers = { host };
        if (auth !== null) headers[assertion] = auth;
        if (cookie) headers.cookie = cookie;
        const body = form && new URLSearchParams(form).toString();
        if (form) {
            headers.origin = site;
            headers["content-type"] = "application/x-www-form-urlencoded";
            headers["content-length"] = Buffer.byteLength(body);
        }
        const req = api.request({ ...client(sni), hostname: local, path, method, headers: { ...headers, ...extra }, agent: false });
        const response = once(req, "response");
        req.end(body);
        const [res] = await response;
        if (!plain) assert.equal(res.socket.getProtocol(), version);
        const result = { status: res.statusCode, headers: res.headers, body: await text(res) };
        for (const names of checks) assert.deepEqual(names, [assertion]);
        assert.equal(result.headers["cache-control"], "no-store");
        assert.ok(privateValues.every(value => !JSON.stringify(result).includes(value)), "Private material in response");
        return result;
    }
    async function oldHttp() {
        const socket = connect({ ...client(host), host: local });
        socket.write("GET / HTTP/1.0\r\nConnection: close\r\nHost: " + host + "\r\n" + assertion + ": " + accepted + "\r\n\r\n");
        return text(socket);
    }
    function begin() {
        const owner = {}, proof = randomBytes(32).toString("base64url");
        const challenge = createHash("sha256").update(proof).digest("base64url");
        const { requestId, pairingHandle: handle } = native.approve(owner, challenge);
        privateValues.push(requestId, handle, proof, challenge);
        return { handle, redeem: () => native.redeem(owner, requestId, proof) };
    }
    async function approve() {
        const { handle, redeem } = begin();
        const pair = { form: { handle } };
        assert.equal((await send("/pair", { ...pair, auth: null })).status, 403);
        assert.equal((await send("/pair", { ...pair, extra: { origin: destination.origin } })).status, 400);
        const review = await send("/pair", pair);
        assert.equal(review.status, 200);
        assert.match(review.body, /Discord ID/);
        assert.match(review.body, /private checker/);
        assert.doesNotMatch(review.body, /app that started|simulation/i);
        const cookie = review.headers["set-cookie"][0].split(";")[0];
        const nonce = review.body.match(/name="nonce" value="([\w-]{43})"/)[1];
        privateValues.push(cookie, nonce);
        const consent = { cookie, form: { nonce, action: "approve" } };
        assert.equal((await send("/consent", { ...consent, auth: "denied" })).status, 403);
        const prompt = await send("/consent", consent);
        assert.equal(prompt.status, 303);
        const redirect = new URL(prompt.headers.location);
        assert.equal(redirect.origin + redirect.pathname, "https://discord.com/api/oauth2/authorize");
        assert.equal(redirect.searchParams.get("redirect_uri"), site + callback);
        const state = redirect.searchParams.get("state");
        privateValues.push(state);
        const path = callback + "?" + new URLSearchParams({ state, code: "private-code", iss: "https://discord.com" });
        assert.equal((await send(path, { cookie, auth: null })).status, 403);
        assert.deepEqual(calls, []);
        return { finish: () => send(path, { cookie }), redeem };
    }
    return { send, oldHttp, checks, calls, ticks: () => ticks, approve, entered: entered.promise, release: release.resolve };
}

test("private canary: require actual TLS, SNI, HTTP/1.1, Host and pinned socket addresses before Access", async t => {
    for (const change of [{ plain: true }, { localAddress: "10.1.0.1" }, { connectorAddresses: ["10.1.0.2"] }]) {
        const f = await fixture(t, change);
        assert.equal((await f.send("/", { extra: forwarded })).status, 403);
        assert.equal(f.checks.length, 0);
    }
    const f = await fixture(t);
    assert.equal((await f.send("/pair", { sni: "other.example" })).status, 403);
    assert.equal((await f.send("/", { extra: { host: host + ":443" } })).status, 403);
    assert.match(await f.oldHttp(), /^HTTP\/1\.1 403/);
    assert.equal(f.checks.length, 0);
    assert.equal(f.ticks(), 0);
});

test("private canary: protect every route, no fallback to cookie, forwarding header or operator API", async t => {
    const f = await fixture(t);
    for (const path of ["/", "/pair", "/complete", "/failed", "/cancelled", "/unknown"]) {
        for (const auth of [null, [accepted, accepted], "denied"]) {
            const response = await f.send(path, { auth, cookie: "CF_Authorization=" + accepted, extra: forwarded });
            assert.equal(response.status, 403);
            assert.equal(response.headers.location, undefined);
        }
    }
    for (const auth of [accepted + "," + accepted, "x".repeat(8193)]) {
        assert.equal((await f.send("/", { auth })).status, 403);
    }
    assert.equal(f.checks.length, 6);
    for (const path of ["/native", "/redeem", "/health", "/consent", "/?foo", "/pair?foo", "/complete?foo", callback]) {
        assert.equal((await f.send(path)).status, 400);
    }
    assert.equal((await f.send("/", { method: "POST" })).status, 400);
    assert.equal((await f.send("/pair", { method: "PUT" })).status, 400);
    assert.equal(f.ticks(), 0);
    const landing = await f.send("/", { extra: forwarded });
    assert.equal(landing.status, 200);
    assert.deepEqual(landing.body.match(/href="[^"]+"/g), ['href="/pair"']);
    assert.doesNotMatch(landing.body, /<script|<form|https?:/);
    assert.equal(landing.headers["referrer-policy"], "no-referrer");
    const pairing = await f.send("/pair");
    assert.match(pairing.body, /private checker/);
    assert.match(pairing.body, /minlength="43"/);
    assert.match((await f.send("/complete")).body, /private checker/);
    assert.deepEqual(f.calls, []);
});

test("private canary: HTTPS pairing, consent, callback and one private redemption", async t => {
    const f = await fixture(t, { version: "TLSv1.3" });
    // An Access-approved visitor without the pairing cookie sees only instructions.
    async function checkCompletionPage() {
        const page = await f.send("/complete");
        assert.equal(page.status, 200);
        assert.equal(page.body, "Return to your private checker for the result.");
        assert.equal(page.headers["referrer-policy"], "no-referrer");
        assert.ok(!page.headers["set-cookie"] && !page.headers.location, "Unexpected cookie or redirect");
    }

    await checkCompletionPage();
    const attempt = await f.approve();
    const response = await attempt.finish();
    assert.equal(response.status, 303);
    assert.equal(response.headers.location, "/complete");
    await checkCompletionPage();
    assert.equal((await attempt.finish()).status, 400);
    assert.deepEqual(await attempt.redeem(), {
        destination: { origin: destination.origin, communityId: destination.communityId }, subject: "9930101"
    });
    await checkCompletionPage();
    assert.equal(await attempt.redeem(), undefined);
    assert.deepEqual(f.calls, ["https://discord.com/api/oauth2/token", "https://discord.com/api/v10/users/@me"]);
});

test("private canary: an unavailable clock during exchange retires the private attempt", async t => {
    let now = 1000;
    const f = await fixture(t, { pause: true, now: () => now });
    const attempt = await f.approve();
    const pending = attempt.finish();
    const signal = await Promise.race([f.entered, pending.then(() => null)]);
    assert.ok(signal && !signal.aborted);
    now = NaN;
    f.release();
    assert.equal((await pending).headers.location, "/failed");
    now = 1001;
    assert.equal(await attempt.redeem(), undefined);
});

test("private canary: verifier failures close the handler and abort private delivery", async t => {
    for (const failure of [() => Promise.reject(new Error("private-token")), () => 1, () => { throw new Error("private-token"); }]) {
        let fail = false;
        const f = await fixture(t, { pause: true, verify: headers => fail ? failure() : headers[assertion][0] === accepted });
        const attempt = await f.approve();
        const pending = attempt.finish();
        const signal = await Promise.race([f.entered, pending.then(() => null)]);
        assert.ok(signal && !signal.aborted);
        fail = true;
        assert.equal((await f.send("/")).status, 503);
        assert.ok(signal.aborted);
        f.release();
        assert.equal((await pending).status, 503);
        fail = false;
        assert.equal((await f.send("/pair")).status, 503);
        assert.equal(await attempt.redeem(), undefined);
    }
});
