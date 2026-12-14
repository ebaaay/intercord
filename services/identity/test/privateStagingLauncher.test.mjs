import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, X509Certificate } from "node:crypto";
import { getEventListeners, once } from "node:events";
import { request } from "node:https";
import { Server } from "node:net";
import { performance } from "node:perf_hooks";
import { PassThrough, Readable, Writable } from "node:stream";
import { text } from "node:stream/consumers";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";

import { ephemeralTls } from "./ephemeralTls.mjs";

const local = "127.0.0.1", host = "login.example", loginOrigin = "https://" + host;
const tls = ephemeralTls(host), other = ephemeralTls(host);
const fingerprint = cert => createHash("sha256").update(new X509Certificate(cert).raw).digest("hex");
const issuer = "https://fixture-team.cloudflareaccess.com", audience = "a".repeat(64), kid = "b".repeat(64);
const signer = generateKeyPairSync("rsa", { modulusLength: 2048 });
const keys = [{ ...signer.publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }];
const unavailable = { message: "Private staging unavailable" };
const deny = () => { throw new Error("Private failure"); };
const response = (url, body, headers) => Object.defineProperty(Response.json(body, { headers }), "url", { value: url });

function assertion(aud) {
    const at = Math.floor(Date.now() / 1000);
    const claims = { iss: issuer, aud: [aud], sub: "synthetic", type: "app", iat: at, nbf: at, exp: at + 300 };
    const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
    const content = encode({ alg: "RS256", typ: "JWT", kid }) + "." + encode(claims);
    return content + "." + sign("sha256", Buffer.from(content), signer.privateKey).toString("base64url");
}

function check(name, run) {
    test("staging launcher: " + name, { timeout: 8000 }, async t => {
        const hooks = [t.mock.method(globalThis, "fetch", deny),
            ...["log", "error", "warn", "debug", "info"].map(key => t.mock.method(console, key, deny))];
        t.after(() => assert.ok(hooks.every(hook => !hook.mock.callCount())));
        const listen = t.mock.method(Server.prototype, "listen", deny);
        const { launchPrivateStaging } = await import("../src/privateStagingLauncher.mjs");
        assert.equal(listen.mock.callCount(), 0);
        listen.mock.restore();
        await run(t, launchPrivateStaging);
    });
}

function settings(t) {
    const shutdown = new AbortController(), writes = [], calls = [];
    t.after(() => shutdown.abort());
    const handle = Promise.withResolvers();
    const input = new Readable({ read() {} });
    const output = new Writable({ write(bytes, _, done) {
        writes.push(bytes);
        if (bytes.length === 43) handle.resolve(bytes.toString());
        done();
    } });
    const readiness = {
        mode: "readiness", issuer, audience, loginOrigin, signal: shutdown.signal,
        cert: Buffer.from(tls.cert), key: Buffer.from(tls.key), certSha256: fingerprint(tls.cert),
        fetchKeys(url, init) {
            calls.push([init.method, url]);
            assert.equal(init.redirect, "error");
            return response(url, { keys });
        }
    };
    const operator = {
        ...readiness, mode: "operator-check", clientId: "101", localAddress: local, connectorAddresses: [local], port: 0,
        destination: { name: "Arcade", domain: "games.example", origin: "https://chat.example", communityId: "retro" },
        input, output,
        fetchDiscord(url, init) {
            calls.push([init.method, url]);
            assert.equal(init.redirect, "manual");
            return response(url, init.method === "GET" ? { id: "202" }
                : { token_type: "Bearer", scope: "identify", access_token: "private-token", expires_in: 60 });
        }
    };
    return { readiness, operator, shutdown, input, output, writes, handle: handle.promise, calls };
}

const fetchKeys = ["GET", issuer + "/cdn-cgi/access/certs"];

check("inert default and a TLS/key preflight only, never a listener or operator", async (t, launch) => {
    const listen = t.mock.method(Server.prototype, "listen", deny);
    const { readiness, operator, calls } = settings(t);
    for (const invalid of [undefined, null, {}, { ...operator, mode: "readiness" }, { ...readiness, mode: "operator-check" },
        { ...readiness, fetchDiscord: deny }, { ...readiness, mode: "fixture" }]) await assert.rejects(launch(invalid), unavailable);
    assert.deepEqual(calls, []);
    const result = await launch(readiness);
    assert.ok(Object.isFrozen(result));
    assert.deepEqual(result, { ready: true });
    assert.equal(getEventListeners(readiness.signal, "abort").length, 0);
    assert.deepEqual(calls, [fetchKeys]);
    assert.equal(listen.mock.callCount(), 0);
});

check("invalid pins, a replacement certificate, key mismatch and overrides fail before I/O", async (t, launch) => {
    const listen = t.mock.method(Server.prototype, "listen", deny);
    const { readiness, operator, calls } = settings(t);
    for (const change of [
        { loginOrigin: "https://other.example" }, { loginOrigin: loginOrigin + "/" }, { certSha256: "x" },
        { loginOrigin: "https://unused@" + host }, { loginOrigin: loginOrigin + ":443" },
        { cert: other.cert, key: other.key }, { key: other.key }, { cert: tls.ca }, { key: Buffer.alloc(65537) },
        { issuer: issuer + "/" }, { audience: "a" }, { signal: AbortSignal.abort() }, { fetchKeys: undefined },
        { clientSecret: "private" }, { nowSeconds: Date.now }, { verifyAccess: () => true }, { env: {} }
    ]) await assert.rejects(launch({ ...readiness, ...change }), unavailable);
    for (const change of [
        { fetchDiscord: undefined }, { fetchDiscord: operator.fetchKeys }, { port: 443 }, { localAddress: "0.0.0.0" },
        { clientId: "0" }, { destination: { ...operator.destination, origin: 1 } }, { destination: { ...operator.destination, publish: deny } }, { bindNative: deny },
        { callbackUrl: loginOrigin }, { connectorAddresses: ["192.0.2.4"] }, { connectorAddresses: [local, local] }
    ]) await assert.rejects(launch({ ...operator, ...change }), unavailable);
    assert.equal(listen.mock.callCount(), 0);
    assert.deepEqual(calls, []);
});

check("only private, unused, one-way byte streams may be transferred", async (t, launch) => {
    const { operator, input, output, calls } = settings(t);
    const shared = new PassThrough();
    for (const change of [
        { input: shared }, { output: shared }, { input: output, output: input },
        { input: Object.assign(new Readable(), { isTTY: true }) }, { output: Object.assign(new Writable(), { fd: 1 }) },
        { input: Object.assign(new Readable(), { path: "file" }) }, { input: new Readable({ objectMode: true }) },
        { output: new Writable({ objectMode: true }) }, { output: Object.assign(new Writable(), { bytesWritten: 1 }) }
    ]) await assert.rejects(launch({ ...operator, ...change }), unavailable);
    input.push(Buffer.of(1));
    await assert.rejects(launch(operator), unavailable);
    assert.ok(!input.destroyed && !output.destroyed);
    assert.deepEqual(calls, []);
});

check("disconnects, premature commands and shutdown interrupt acquisition before binding", async (t, launch) => {
    const listen = t.mock.method(Server.prototype, "listen", deny);
    for (const reason of ["early", "eof", "broken", "shutdown"]) {
        const { operator, shutdown, input, output, writes } = settings(t);
        const started = Promise.withResolvers();
        operator.fetchKeys = (_, { signal }) => {
            started.resolve(signal);
            return new Promise(() => {});
        };
        const pending = launch(operator);
        const signal = await started.promise;
        assert.ok(!signal.aborted);
        await assert.rejects(launch(operator), unavailable);
        assert.ok(!signal.aborted);
        if (reason === "early") input.push(Buffer.of(1));
        if (reason === "eof") input.push(null);
        if (reason === "broken") output.destroy(new Error("private"));
        if (reason === "shutdown") shutdown.abort();
        await assert.rejects(pending, unavailable);
        assert.ok(signal.aborted && input.destroyed && output.destroyed);
        assert.deepEqual(writes, []);
        assert.equal(getEventListeners(shutdown.signal, "abort").length, 0);
    }
    assert.equal(listen.mock.callCount(), 0);
});

check("a failed or too short snapshot never opens a port or leaves a reusable control channel", async (t, launch) => {
    const listen = t.mock.method(Server.prototype, "listen", deny);
    for (const fetch of [deny, url => response(url, { keys: [] }), url => response(url, { keys }, { age: "180" })]) {
        const { operator, writes, input, output } = settings(t);
        await assert.rejects(launch({ ...operator, fetchKeys: fetch }), unavailable);
        assert.ok(input.destroyed && output.destroyed);
        await assert.rejects(launch(operator), unavailable);
        assert.deepEqual(writes, []);
    }
    assert.equal(listen.mock.callCount(), 0);
});

async function send(port, path, { form, cookie, aud = audience } = {}) {
    const headers = { host, "cf-access-jwt-assertion": assertion(aud) };
    if (cookie) headers.cookie = cookie;
    const body = form && new URLSearchParams(form).toString();
    if (body) {
        headers.origin = loginOrigin;
        headers["content-type"] = "application/x-www-form-urlencoded";
        headers["content-length"] = Buffer.byteLength(body);
    }
    const req = request({
        host: local, port, path, headers, method: body ? "POST" : "GET", agent: false,
        ca: tls.ca, servername: host, minVersion: "TLSv1.3", ALPNProtocols: ["http/1.1"], signal: AbortSignal.timeout(4000)
    });
    const result = once(req, "response");
    req.end(body);
    const [res] = await result;
    assert.ok(res.socket.authorized);
    const content = await text(res);
    const reply = JSON.stringify([res.headers, content]);
    for (const value of ["private-token", "private-code", "Private failure", headers["cf-access-jwt-assertion"]])
        assert.ok(!reply.includes(value));
    return { status: res.statusCode, headers: res.headers, content };
}

async function exchange(f, port) {
    f.input.push(Buffer.of(1));
    const handle = await f.handle;
    assert.match(handle, /^[A-Za-z0-9_-]{43}$/);
    assert.equal((await send(port, "/pair", { form: { handle }, aud: "c".repeat(64) })).status, 403);
    const review = await send(port, "/pair", { form: { handle } });
    assert.equal(review.status, 200);
    const operator = review.content.match(/<dt>Operator<\/dt><dd>(.*?)<\/dd>/)?.[1];
    assert.equal(operator?.replaceAll("<wbr>", ""), "https://chat.example");
    const cookie = review.headers["set-cookie"][0].split(";")[0];
    const nonce = review.content.match(/name="nonce" value="([\w-]{43})"/)[1];
    const consent = await send(port, "/consent", { form: { nonce, action: "approve" }, cookie });
    assert.equal(consent.status, 303);
    const url = new URL(consent.headers.location);
    assert.equal(url.searchParams.get("redirect_uri"), loginOrigin + "/oauth/discord/callback");
    const query = new URLSearchParams({ state: url.searchParams.get("state"), code: "private-code", iss: "https://discord.com" });
    return send(port, "/oauth/discord/callback?" + query, { cookie });
}

check("pinned end-to-end TLS, signed Access, native control, exact two provider calls and clean close", async (t, launch) => {
    const f = settings(t);
    const pending = launch(f.operator);
    f.operator.destination.origin = "https://changed.example";
    f.operator.connectorAddresses.length = 0;
    f.operator.key.fill(0);
    f.operator.cert.fill(0);
    f.operator.fetchDiscord = deny;
    const app = await pending;
    assert.ok(Object.isFrozen(app));
    assert.deepEqual(Object.keys(app).sort(), ["completed", "port"]);
    assert.equal((await send(app.port, "/")).status, 200);
    assert.equal((await send(app.port, "/redeem")).status, 400);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.calls, [fetchKeys]);
    assert.equal((await exchange(f, app.port)).headers.location, "/complete");
    assert.deepEqual(f.calls, [fetchKeys, ["POST", "https://discord.com/api/oauth2/token"], ["GET", "https://discord.com/api/v10/users/@me"]]);
    assert.equal(f.writes.length, 1);
    f.input.push(Buffer.of(2));
    assert.equal(await app.completed, true);
    assert.deepEqual(f.writes, [Buffer.from(await f.handle), Buffer.of(1)]);
    assert.ok(f.input.destroyed && f.output.destroyed);
    assert.equal(getEventListeners(f.shutdown.signal, "abort").length, 0);
    await assert.rejects(send(app.port, "/"), { code: "ECONNREFUSED" });
});

check("a conflicting listener never activates the second checker or disturbs the first", async (t, launch) => {
    const first = settings(t), second = settings(t);
    const { port, completed } = await launch(first.operator);
    await assert.rejects(launch({ ...second.operator, port }), unavailable);
    assert.ok(second.input.destroyed && second.output.destroyed);
    assert.deepEqual(second.writes, []);
    assert.equal((await send(port, "/")).status, 200);
    first.input.push(Buffer.of(0));
    assert.equal(await completed, false);
    assert.deepEqual(first.writes, [Buffer.of(0)]);
});

check("a command queued on the listening event cannot approve before launch returns", async (t, launch) => {
    const f = settings(t);
    const listen = Server.prototype.listen;
    t.mock.method(Server.prototype, "listen", function (...args) {
        this.once("listening", () => f.input.push(Buffer.of(1)));
        return listen.apply(this, args);
    });
    await assert.rejects(launch(f.operator), unavailable);
    assert.ok(f.writes.every(bytes => bytes.equals(Buffer.of(0))));
    assert.ok(f.input.destroyed && f.output.destroyed);
});

check("a stalled handle cannot pin a live listener on client disconnect", async (t, launch) => {
    const f = settings(t);
    const queued = Promise.withResolvers();
    f.operator.output = new Writable({ write(bytes) { queued.resolve(bytes.length); } });
    const { completed, port } = await launch(f.operator);
    f.input.push(Buffer.of(1));
    assert.equal(await queued.promise, 43);
    f.input.destroy();
    assert.equal(await completed, false);
    assert.ok(f.operator.output.destroyed);
    assert.deepEqual(f.calls, [fetchKeys]);
    await assert.rejects(send(port, "/"), { code: "ECONNREFUSED" });
});

check("idle wait is independently bounded; a delayed timer cannot permit late approval", async (t, launch) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const delayed of [false, true]) {
        const f = settings(t);
        const { completed } = await launch(f.operator);
        if (delayed) {
            const wall = Date.now(), ms = performance.now();
            t.mock.method(performance, "now", () => ms + 60_001);
            t.mock.method(Date, "now", () => wall + 60_001);
            f.input.push(Buffer.of(1));
        } else t.mock.timers.tick(60_000);
        await turn();
        assert.ok(f.input.destroyed && f.output.destroyed);
        assert.ok(f.writes.every(bytes => bytes.equals(Buffer.of(0))));
        assert.equal(await completed, false);
    }
});

check("a controller error, disconnect or bad clock aborts in-flight provider work with no subsequent request", async (t, launch) => {
    for (const reason of ["command", "eof", "signal", "clock", "frozen"]) {
        const f = settings(t), started = Promise.withResolvers();
        const fetch = f.operator.fetchDiscord;
        f.operator.fetchDiscord = (url, init) => {
            if (init.method !== "GET") return fetch(url, init);
            started.resolve(init.signal);
            return new Promise(() => {});
        };
        const { port, completed } = await launch(f.operator);
        // Native cancellation can finish the callback with a failure redirect
        // just before teardown. Service cancellation closes the TLS socket.
        const callback = exchange(f, port).then(reply => {
            assert.equal(reply.status, 303);
            assert.equal(reply.headers.location, "/failed");
        }, error => assert.equal(error.code, "ECONNRESET"));
        const signal = await started.promise;
        assert.ok(!signal.aborted);
        let mock;
        if (reason === "command") f.input.push(Buffer.of(3));
        if (reason === "eof") f.input.push(null);
        if (reason === "signal") f.shutdown.abort();
        if (reason === "clock") mock = t.mock.method(Date, "now", () => NaN);
        if (reason === "frozen") {
            const ms = performance.now();
            mock = t.mock.method(performance, "now", () => ms + 5000);
        }
        assert.equal(await completed, false);
        mock?.mock.restore();
        assert.ok(signal.aborted && f.input.destroyed && f.output.destroyed);
        await callback;
    }
});

check("a queued passing byte is insufficient on interrupted close or clock rollback", async (t, launch) => {
    for (const event of ["abort", "rollback", "drift", "write", "close"]) {
        const f = settings(t);
        let status, mock, wall = Math.floor(Date.now() / 1000) * 1000 + 750;
        const clock = t.mock.method(Date, "now", () => wall);
        if (event === "close") {
            const close = Server.prototype.close;
            mock = t.mock.method(Server.prototype, "close", function (...args) {
                this.once("close", () => f.shutdown.abort());
                return close.apply(this, args);
            });
        }
        f.operator.output = new Writable({ write(bytes, _, done) {
            if (bytes.length === 43) return f.output.write(bytes, done);
            status = bytes[0];
            if (event === "abort") f.shutdown.abort();
            if (event === "rollback") wall--;
            if (event === "drift") {
                const later = performance.now() + 5000;
                mock = t.mock.method(performance, "now", () => later);
            }
            done(event === "write" ? new Error("Private failure") : undefined);
        } });
        const { port, completed } = await launch(f.operator);
        assert.equal((await exchange(f, port)).headers.location, "/complete");
        f.input.push(Buffer.of(2));
        assert.equal(await completed, false);
        clock.mock.restore();
        mock?.mock.restore();
        assert.equal(status, 1);
        await turn();
        f.output.destroy();
    }
});
