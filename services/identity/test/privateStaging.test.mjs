import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { request } from "node:https";
import { connect as tcp, Server } from "node:net";
import { performance } from "node:perf_hooks";
import { text } from "node:stream/consumers";
import test from "node:test";
import { connect } from "node:tls";

import { createAccessVerifier } from "../src/accessVerifier.mjs";
import { startPrivateStaging } from "../src/privateStaging.mjs";
import { ephemeralTls } from "./ephemeralTls.mjs";

const local = "127.0.0.1", host = "login.example", alternate = "other.example";
const site = "https://" + host;
const tls = ephemeralTls(host, alternate);
const other = ephemeralTls(alternate);
const issuer = "https://fixture-team.cloudflareaccess.com", epoch = 1_800_000_000;
const audience = "a".repeat(64), kid = "b".repeat(64);
const field = "cf-access-jwt-assertion";
const signer = generateKeyPairSync("rsa", { modulusLength: 2048 });
const keys = [{ ...signer.publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }];
const assertion = createAccessVerifier({ issuer, audience, keys, nowSeconds: () => epoch, keysExpireAt: epoch + 600 });

function signed(aud, typ) {
    const claims = { iss: issuer, aud: [aud], sub: "synthetic", type: "app", iat: epoch, nbf: epoch, exp: epoch + 300 };
    const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
    const content = encode({ alg: "RS256", typ, kid }) + "." + encode(claims);
    return content + "." + sign("sha256", Buffer.from(content), signer.privateKey).toString("base64url");
}

const accepted = signed(audience, "JWT"), denied = signed("c".repeat(64), "JWT");
const failure = { message: "Private staging unavailable" };
const unavailable = () => { throw new Error("private failure"); };

function config() {
    return {
        mode: "private-discord-staging", loginOrigin: site, clientId: "101", fetch: unavailable,
        destination: { name: "Arcade", domain: "games.example", origin: "https://chat.example", communityId: "retro" },
        localAddress: local, connectorAddresses: [local], port: 0,
        cert: Buffer.from(tls.cert), key: Buffer.from(tls.key),
        access: { accepts: assertion, lease: () => ({ expiresAtMs: performance.now() + 60_000, fresh: () => true }) },
        bindNative() {}, signal: new AbortController().signal
    };
}

function check(name, run) {
    test("private staging: " + name, { timeout: 8000 }, async t => {
        const hooks = [t.mock.method(globalThis, "fetch", unavailable)];
        for (const key of ["log", "error", "warn", "debug", "info"]) hooks.push(t.mock.method(console, key, unavailable));
        t.after(() => assert.ok(hooks.every(hook => !hook.mock.callCount())));
        await run(t);
    });
}

function client(port) {
    return {
        host: local, port, ca: tls.ca, servername: host, ALPNProtocols: ["http/1.1"],
        minVersion: "TLSv1.3", maxVersion: "TLSv1.3", signal: AbortSignal.timeout(4000)
    };
}

async function send(port, { path = "/", headers, form, ...options } = {}) {
    const fields = { host, [field]: accepted, ...headers };
    const body = form && new URLSearchParams(form).toString();
    if (form) {
        fields.origin = site;
        fields["content-type"] = "application/x-www-form-urlencoded";
        fields["content-length"] = Buffer.byteLength(body);
    }
    const req = request({
        ...client(port), agent: false, path, headers: fields, method: form ? "POST" : "GET", ...options
    });
    let ticket;
    req.once("socket", socket => socket.on("session", value => { ticket = value; }));
    const response = once(req, "response");
    req.end(body);
    const [res] = await response;
    assert.equal(res.socket.authorized, true);
    assert.equal(res.socket.getProtocol(), "TLSv1.3");
    assert.equal(res.socket.alpnProtocol, "http/1.1");
    const reused = res.socket.isSessionReused();
    const content = await text(res);
    const values = [accepted, denied, "private-code", "private-token", "112233445566778899", "private failure"];
    assert.ok(values.every(value => !JSON.stringify([res.headers, content]).includes(value)), "Private response material");
    return { status: res.statusCode, headers: res.headers, content, ticket, reused };
}

async function setup(t, changes = {}) {
    let native, signal;
    const options = {
        ...config(),
        bindNative(bound, stopped) {
            assert.ok(!native);
            native = bound;
            signal = stopped;
        },
        ...changes
    };
    const app = await startPrivateStaging(options);
    t.after(async () => { await app.close(); });
    assert.ok(native && signal instanceof AbortSignal && !signal.aborted);
    return { ...app, native, signal, options, app };
}

check("invalid configuration and initial lease fail before listening", async t => {
    const listen = t.mock.method(Server.prototype, "listen", unavailable);
    const options = config();
    for (const change of [
        { mode: "fixture" }, { signal: null }, { signal: AbortSignal.abort("private") }, { port: -1 },
        { port: "0" }, { port: 65536 }, { port: 0.1 },
        { localAddress: "0.0.0.0", port: 9443 }, { localAddress: "10.0.0.1" }, { connectorAddresses: [] },
        { cert: other.cert, key: other.key }, { key: other.key }, { key: null }, { cert: Buffer.from("private failure") },
        { access: undefined }, { access: { accepts: assertion, lease: unavailable } }, { bindNative: undefined },
        { verifyAccess: () => true }, { now: () => 0 }, { bindNative: async () => {} }, { clientSecret: "unused" },
        ...[undefined, { fresh: () => false }, { fresh: unavailable }, { fresh: () => Promise.reject("private") },
            { expiresAtMs: 0, fresh: () => true }, { expiresAtMs: Infinity, fresh: () => true },
            { expiresAtMs: performance.now() + 5_400_000, fresh: () => true }
        ].map(value => ({ access: { accepts: assertion, lease: () => value && { expiresAtMs: performance.now() + 1000, ...value } } }))
    ]) await assert.rejects(startPrivateStaging({ ...options, ...change }), failure);
    assert.equal(listen.mock.callCount(), 0);
});

check("monotonic regression retires a live lease with no inbound request", async t => {
    const { closed, signal } = await setup(t);
    t.mock.method(performance, "now", () => 0);
    assert.equal(await closed, "unavailable");
    assert.ok(signal.aborted);
});

check("connection limit covers incomplete TLS handshakes", async t => {
    const { port, close } = await setup(t);
    const idle = [];
    t.after(() => { for (const socket of idle) socket.destroy(); });
    for (let i = 0; i < 32; i++) {
        const socket = tcp({ host: local, port });
        idle.push(socket);
        socket.on("error", () => {});
        await once(socket, "connect");
    }
    await assert.rejects(send(port), { code: "ECONNRESET" });
    await close();
});

check("resolves only after binding, no raw API, pinned certificate and fresh and resumed TLS 1.3", async t => {
    const { app, port, options } = await setup(t);
    assert.ok(Object.isFrozen(app));
    assert.deepEqual(Object.keys(app).sort(), ["close", "closed", "port"]);
    assert.ok(port > 0);
    options.connectorAddresses.length = 0;
    options.access.accepts = () => true;
    options.localAddress = "10.0.0.1";
    options.cert.fill(0);
    options.key.fill(0);
    const first = await send(port);
    assert.equal(first.status, 200);
    assert.equal(first.reused, false);
    assert.ok(first.ticket?.length);
    assert.match(first.content, /href="\/pair"/);
    const resumed = await send(port, { session: first.ticket });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.reused, true);
    assert.equal((await send(port, { headers: { [field]: denied } })).status, 403);
    assert.equal((await send(port, { headers: { [field]: [accepted, accepted] } })).status, 403);
    assert.equal((await send(port, { headers: { host: alternate } })).status, 403);
    const wrong = await send(port, { servername: alternate });
    assert.equal(wrong.status, 403);
    assert.ok(wrong.ticket?.length);
    const wrongResume = await send(port, { servername: alternate, session: wrong.ticket });
    assert.equal(wrongResume.reused, true);
    assert.equal(wrongResume.status, 403);
    for (const path of ["/health", "/status", "/redeem"]) assert.equal((await send(port, { path })).status, 400);
    await assert.rejects(send(port, { ca: other.ca }), { code: "CERT_SIGNATURE_FAILURE" });
    await assert.rejects(send(port, { minVersion: "TLSv1.2", maxVersion: "TLSv1.2" }), /protocol version/i);
    await assert.rejects(send(port, { ALPNProtocols: ["h2"] }), /application protocol/i);
});

check("resumed TLS checks the current Access assertion, including generic JWT media types", async t => {
    const { port } = await setup(t);
    const initial = signed(audience);
    for (const [aud, expected] of [[audience, 200], ["c".repeat(64), 403]]) {
        // Get a fresh ticket for each case; do not assume ticket reuse across clients.
        const first = await send(port, { headers: { [field]: initial } });
        assert.equal(first.reused, false);
        assert.equal(first.status, 200);
        assert.ok(first.ticket?.length);

        const next = signed(aud, "application/JWT");
        const resumed = await send(port, { session: first.ticket, headers: { [field]: next } });
        assert.equal(resumed.reused, true);
        assert.equal(resumed.status, expected);
        for (const response of [first, resumed]) {
            assert.equal(response.headers["cache-control"], "no-store");
            const reply = JSON.stringify([response.headers, response.content]);
            assert.ok(!reply.includes(initial) && !reply.includes(next), "Private response material");
        }
    }
});

check("peer pins and protocol limits reject before Access, including Expect, upgrades and CONNECT", async t => {
    let checks = 0;
    const access = { ...config().access, accepts(headers) { checks++; return assertion(headers); } };
    const blocked = await setup(t, { access, connectorAddresses: ["10.0.0.5"] });
    await assert.rejects(send(blocked.port, { headers: { "x-forwarded-for": "10.0.0.5" } }), { code: "ECONNRESET" });
    const { port } = await setup(t, { access });
    for (const line of [
        "GET / HTTP/1.1\r\nExpect: 100-continue", "GET / HTTP/1.1\r\nExpect: later",
        "GET / HTTP/1.1\r\nUpgrade: test\r\nConnection: upgrade", "CONNECT login.example HTTP/1.1",
        "GET / HTTP/1.1\r\nExtra: " + "x".repeat(32769), "GET / HTTP/1.1" + "\r\nExtra: y".repeat(129)
    ]) {
        const socket = connect(client(port));
        const response = text(socket);
        const end = line.includes("Upgrade:") ? "" : "\r\nConnection: close";
        socket.write(line + end + "\r\nHost: " + host + "\r\n" + field + ": " + accepted + "\r\n\r\n");
        assert.ok(!(await response).length);
    }
    assert.equal(checks, 0);
    assert.equal((await send(port)).status, 200);
    assert.equal(checks, 1);
});

check("conflicting listener, binder failure, synchronous abort and early abort all release resources", async t => {
    const { port, close } = await setup(t);
    const bindNative = t.mock.fn();
    await assert.rejects(startPrivateStaging({ ...config(), port, bindNative }), failure);
    assert.equal(bindNative.mock.callCount(), 0);
    await close();
    const stop = new AbortController();
    for (const onBind of [unavailable, () => true, () => Promise.reject("private"), () => stop.abort("private")]) {
        let stopped;
        await assert.rejects(startPrivateStaging({
            ...config(), port, signal: stop.signal, bindNative(_native, signal) { stopped = signal; return onBind(); }
        }), failure);
        assert.ok(stopped?.aborted);
    }
    let valid = true;
    await assert.rejects(startPrivateStaging({
        ...config(), port, bindNative() { valid = false; },
        access: { accepts: assertion, lease: () => ({ fresh: () => valid, expiresAtMs: performance.now() + 60_000 }) }
    }), failure);
    const early = new AbortController();
    const pending = startPrivateStaging({ ...config(), port, signal: early.signal, bindNative });
    early.abort("private");
    await assert.rejects(pending, failure);
    assert.equal(bindNative.mock.callCount(), 0);
    await setup(t, { port });
});

check("close is idempotent, includes pre-handshake and partial HTTP connections, and frees the port", async t => {
    const { port, close, closed, signal } = await setup(t);
    const quiet = tcp({ host: local, port });
    await once(quiet, "connect");
    const partial = connect(client(port));
    await once(partial, "secureConnect");
    partial.write("GET / HTTP/1.1\r\n");
    const ended = [quiet, partial].map(socket => new Promise(resolve => {
        socket.on("error", () => {});
        socket.once("close", resolve);
    }));
    const first = close();
    assert.ok(signal.aborted);
    assert.equal(first, closed);
    assert.equal(close(), first);
    assert.equal(await closed, "closed");
    await Promise.all(ended);
    await setup(t, { port });
});

async function attempt(t, changes = {}, pause = false) {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    let calls = 0;
    const stage = await setup(t, {
        async fetch(url, init) {
            const profile = ++calls === 2;
            if (pause && profile) {
                entered.resolve(init.signal);
                await release.promise;
            }
            const body = profile ? { id: "112233445566778899" }
                : { token_type: "Bearer", scope: "identify", access_token: "private-token", expires_in: 60 };
            return Object.defineProperty(Response.json(body), "url", { value: url });
        },
        ...changes
    });
    t.after(() => release.resolve());
    const { native, port } = stage;
    const owner = {}, verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const { requestId, pairingHandle: handle } = native.approve(owner, challenge);
    const pair = await send(port, { path: "/pair", form: { handle } });
    assert.equal(pair.status, 200);
    const cookie = pair.headers["set-cookie"][0].split(";")[0];
    const nonce = pair.content.match(/name="nonce" value="([\w-]{43})"/)[1];
    const consent = await send(port, { path: "/consent", form: { nonce, action: "approve" }, headers: { cookie } });
    assert.equal(consent.status, 303);
    const state = new URL(consent.headers.location).searchParams.get("state");
    const path = "/oauth/discord/callback?" + new URLSearchParams({ state, code: "private-code", iss: "https://discord.com" });
    assert.equal((await send(port, { path, headers: { cookie, [field]: denied } })).status, 403);
    assert.equal(calls, 0);
    const callback = send(port, { path, headers: { cookie } });
    const result = pause ? assert.rejects(callback, { code: "ECONNRESET" }) : callback;
    const requestSignal = pause ? await entered.promise : undefined;
    return { ...stage, result, requestSignal, redeem: () => native.redeem(owner, requestId, verifier) };
}

check("signed assertion through paired exchange, one redemption and a same-turn freshness fence", async t => {
    const successful = await attempt(t);
    assert.equal((await successful.result).headers.location, "/complete");
    assert.equal((await successful.redeem())?.subject, "112233445566778899");
    assert.equal(await successful.redeem(), undefined);
    let generation = 1;
    const access = { accepts: assertion, lease: () => ({ expiresAtMs: performance.now() + 60_000, fresh: () => generation === 1 }) };
    const outdated = await attempt(t, { access });
    assert.equal((await outdated.result).headers.location, "/complete");
    generation++;
    const pending = outdated.redeem();
    assert.ok(outdated.signal.aborted);
    assert.equal(await pending, undefined);
    assert.equal(await outdated.closed, "unavailable");
    generation = 1;
    const hashing = await attempt(t, { access });
    assert.equal((await hashing.result).headers.location, "/complete");
    const redemption = hashing.redeem();
    generation++;
    assert.equal(await redemption, undefined);
    assert.equal(await hashing.closed, "unavailable");
});

check("idle lease expiry and control shutdown abort in-flight work without a subsequent request", async t => {
    for (const expire of [true, false]) {
        const supervisor = new AbortController();
        const access = { accepts: assertion, lease: () => ({
            expiresAtMs: performance.now() + (expire ? 1200 : 60_000), fresh: () => true
        }) };
        const f = await attempt(t, { access, signal: supervisor.signal }, true);
        assert.equal(f.requestSignal.aborted, false);
        if (!expire) supervisor.abort("private");
        assert.equal(await f.closed, expire ? "expired" : "aborted");
        assert.ok(f.signal.aborted && f.requestSignal.aborted);
        await f.result;
        assert.equal(await f.redeem(), undefined);
    }
});

check("health sampling catches rollover and failures with no traffic; verification cannot outlive its lease", async t => {
    for (const fault of [() => false, unavailable, () => Promise.reject("private")]) {
        let current = () => true;
        const access = { accepts: assertion, lease: () => ({ expiresAtMs: performance.now() + 60_000, fresh: () => current() }) };
        const f = await setup(t, { access });
        current = fault;
        assert.equal(await f.closed, "unavailable");
        assert.ok(f.signal.aborted);
    }
    for (const fault of [unavailable, () => "yes", () => Promise.reject("private"), null]) {
        let fresh = true;
        const access = {
            accepts() { if (fault) return fault(); fresh = false; return true; },
            lease: () => ({ expiresAtMs: performance.now() + 60_000, fresh: () => fresh })
        };
        const f = await setup(t, { access });
        await assert.rejects(send(f.port), { code: "ECONNRESET" });
        assert.equal(await f.closed, "unavailable");
    }
});
