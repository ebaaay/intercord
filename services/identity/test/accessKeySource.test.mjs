import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { Server, Socket } from "node:net";
import { performance } from "node:perf_hooks";
import test from "node:test";

const start = 1_800_000_000;
const issuer = "https://fixture-team.cloudflareaccess.com";
const endpoint = issuer + "/cdn-cgi/access/certs";
const audience = "a".repeat(64);

function synthetic(id) {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const kid = id.repeat(64);
    const key = { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" };
    const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
    const header = encode({ kid, alg: "RS256", typ: "JWT" });
    const claims = encode({ iss: issuer, aud: [audience], sub: "test", type: "app", iat: start, nbf: start, exp: start + 3600 });
    const data = header + "." + claims;
    const signature = sign("sha256", Buffer.from(data), privateKey).toString("base64url");
    return { key, headers: { "cf-access-jwt-assertion": [data + "." + signature] } };
}

const first = synthetic("1"), second = synthetic("2");
const document = JSON.stringify({ keys: [first.key] });

function response(body = document, headers = {}, status = 200, url = endpoint) {
    const reply = new Response(body, { headers: { "content-type": "application/json", ...headers }, status });
    return Object.defineProperty(reply, "url", { value: url });
}

function offline(name, run) {
    test("Access keys: " + name, async t => {
        const deny = () => { throw new Error("Unexpected side effect"); };
        const mocks = [t.mock.method(globalThis, "fetch", deny), t.mock.method(Server.prototype, "listen", deny),
            t.mock.method(Socket.prototype, "connect", deny)];
        for (const method of ["log", "warn", "info", "error", "debug"]) mocks.push(t.mock.method(console, method, deny));
        t.after(() => assert.ok(mocks.every(fn => fn.mock.callCount() === 0)));
        const { createAccessKeySource } = await import("../src/accessKeySource.mjs");
        await run(createAccessKeySource, t);
    });
}

function options(fetch = () => response(), nowSeconds = () => start) {
    return { issuer, audience, fetch, nowSeconds };
}

offline("no discovery, ambient fetch or request-driven refresh; pins and explicit request are fixed", async create => {
    const requests = [];
    const config = options((url, init) => {
        requests.push({ url, ...init });
        return response();
    });
    for (const change of [
        { fetch: undefined }, { nowSeconds: null }, { nowSeconds: () => start * 1000 }, { audience: ["wrong"] },
        { issuer: null }, { endpoint }, { keys: [first.key] }, { issuer: issuer + "/" }, { issuer: issuer + ":443" },
        { issuer: issuer + ".example" }, { issuer: "http://fake.cloudflareaccess.com" }, { issuer: "https://bad@team.cloudflareaccess.com" }
    ]) assert.throws(() => create({ ...config, ...change }), /Invalid Access key source/);
    assert.throws(() => create(Object.create(config)), /Invalid Access key source/);
    const source = create(config);
    Object.assign(config, { issuer: "https://other.cloudflareaccess.com", audience: "b".repeat(64), fetch: null, nowSeconds: null });
    assert.ok(Object.isFrozen(source));
    assert.deepEqual(Object.keys(source).sort(), ["accepts", "dispose", "lease", "refresh"]);
    assert.equal(source.accepts(first.headers), false);
    await Promise.resolve();
    assert.equal(requests.length, 0);
    assert.equal(await source.refresh(), true);
    assert.equal(source.accepts(first.headers), true);
    assert.equal(source.accepts(second.headers), false);
    assert.equal(source.accepts({}), false);
    await Promise.resolve();
    assert.equal(requests.length, 1);
    const { signal, ...request } = requests[0];
    assert.ok(signal instanceof AbortSignal);
    assert.deepEqual(request, {
        url: endpoint, method: "GET", headers: { accept: "application/json", "accept-encoding": "identity" },
        redirect: "error", credentials: "omit", cache: "no-store"
    });
    source.dispose();
    assert.equal(source.accepts(first.headers), false);
    assert.equal(await source.refresh(), false);
    assert.equal(requests.length, 1);
});

offline("atomic replacement, current and previous IDs, no PEM fallback or key accumulation", async create => {
    const rotation = Promise.withResolvers();
    const body = JSON.stringify({
        keys: [first.key, second.key], public_cert: { kid: second.key.kid, cert: "ignored" },
        public_certs: [second.key, first.key].map(({ kid }) => ({ kid, cert: "ignored" }))
    });
    const replies = [response(), rotation.promise, response(JSON.stringify({ keys: [second.key] }))];
    const source = create(options(() => replies.shift()));
    assert.equal(await source.refresh(), true);
    const pending = source.refresh();
    assert.equal(source.refresh(), pending);
    await Promise.resolve();
    assert.equal(source.accepts(first.headers), true);
    assert.equal(source.accepts(second.headers), false);
    rotation.resolve(response(body, { "content-type": "application/json; charset=UTF-8" }));
    assert.equal(await pending, true);
    assert.equal(source.accepts(first.headers), true);
    assert.equal(source.accepts(second.headers), true);
    assert.equal(await source.refresh(), true);
    assert.equal(source.accepts(first.headers), false);
    assert.equal(source.accepts(second.headers), true);
});

offline("a failed refresh never extends the five-minute deadline or stale Age/Date", async create => {
    for (const headers of [{}, { age: "90" }, { date: new Date((start - 60) * 1000).toUTCString(), age: "20" }]) {
        let now = start;
        const replies = [response(document, headers), response("bad"), response(), response()];
        const source = create(options(() => { now++; return replies.shift(); }, () => now));
        assert.equal(await source.refresh(), true);
        const expiry = start + 300 - (headers.date ? 60 : Number(headers.age ?? 0));
        now = expiry - 2;
        assert.equal(await source.refresh(), false);
        assert.equal(source.accepts(first.headers), true);
        now = expiry;
        assert.equal(source.accepts(first.headers), false);
        assert.equal(await source.refresh(), true);
        assert.equal(source.accepts(first.headers), true);
        now--;
        assert.equal(source.accepts(first.headers), false);
        now++;
        assert.equal(await source.refresh(), false);
    }
});

offline("invalid clocks retire the source; a stalled wall clock cannot freeze a snapshot", async (create, t) => {
    for (const invalid of [() => NaN, () => { throw new Error("private"); }, () => Promise.reject(new Error("private"))]) {
        let clock = () => start;
        const source = create(options(undefined, () => clock()));
        assert.equal(await source.refresh(), true);
        clock = invalid;
        assert.equal(source.accepts(first.headers), false);
        clock = () => start;
        assert.equal(await source.refresh(), false);
    }
    let elapsed = 0;
    t.mock.method(performance, "now", () => elapsed);
    const source = create(options());
    assert.equal(await source.refresh(), true);
    elapsed = 299_999;
    assert.equal(source.accepts(first.headers), true);
    elapsed++;
    assert.equal(source.accepts(first.headers), false);
    assert.equal(await source.refresh(), false);
    assert.equal(source.accepts(first.headers), false);
});

offline("do not roll back a rotation to an older cache result or install after the deadline", async (create, t) => {
    let elapsed = 0, now = start;
    t.mock.method(performance, "now", () => elapsed);
    const rotated = JSON.stringify({ keys: [second.key] });
    const replies = [
        () => response(),
        () => response(rotated),
        () => response(document, { age: "20" }),
        () => { elapsed += 5000; return response(); }
    ];
    const source = create(options(() => replies.shift()(), () => now));
    assert.equal(await source.refresh(), true);
    now += 60;
    elapsed += 60_000;
    assert.equal(await source.refresh(), true);
    now += 10;
    elapsed += 10_000;
    for (let i = 0; i < 2; i++) {
        assert.equal(await source.refresh(), false);
        assert.equal(source.accepts(first.headers), false);
        assert.equal(source.accepts(second.headers), true);
    }
    let calls = 0;
    const stopped = create(options(() => { calls++; return response(); }));
    const pending = stopped.refresh();
    stopped.dispose();
    assert.equal(await pending, false);
    assert.equal(calls, 0);
});

offline("a lease exposes only a conservative process-local deadline and a synchronous check without browser traffic", async (create, t) => {
    let monotonic = 45_000.75, requests = 0;
    t.mock.method(performance, "now", () => monotonic);
    const source = create(options(() => { requests++; return response(document, { age: "90" }); }));
    assert.equal(source.lease(), undefined);
    assert.equal(await source.refresh(), true);
    const lease = source.lease();
    assert.ok(Object.isFrozen(lease));
    assert.deepEqual(Object.keys(lease).sort(), ["expiresAtMs", "fresh"]);
    assert.equal(lease.expiresAtMs, 254_000);
    monotonic = lease.expiresAtMs - 1;
    assert.equal(lease.fresh(), true);
    assert.equal(source.lease(), lease);
    monotonic++;
    assert.equal(lease.fresh(), false);
    assert.equal(source.lease(), undefined);
    assert.equal(requests, 1);
});

offline("every refresh retires the previous lease, including identical keys, failure and recovery", async create => {
    const replies = [response("bad"), response(), response(), response("bad"), response()];
    const source = create(options(() => replies.shift()));
    assert.equal(await source.refresh(), false);
    assert.equal(source.lease(), undefined);
    const before = performance.now();
    assert.equal(await source.refresh(), true);
    const firstLease = source.lease();
    assert.ok(firstLease.expiresAtMs >= Math.floor(before) + 299_000);
    assert.ok(firstLease.expiresAtMs <= Math.floor(performance.now()) + 299_000);
    assert.equal(firstLease.fresh(), true);
    const renewed = source.refresh();
    assert.equal(firstLease.fresh(), false);
    assert.equal(source.lease(), undefined);
    assert.equal(await renewed, true);
    const next = source.lease();
    assert.equal(next.fresh(), true);
    assert.equal(firstLease.fresh(), false);
    assert.equal(await source.refresh(), false);
    assert.equal(next.fresh(), false);
    assert.equal(source.lease(), undefined);
    assert.equal(source.accepts(first.headers), true);
    assert.equal(await source.refresh(), true);
    const final = source.lease();
    assert.equal(final.fresh(), true);
    assert.equal(next.fresh(), false);
    source.dispose();
    assert.equal(final.fresh(), false);
    assert.equal(source.lease(), undefined);
});

offline("lease checks enforce wall time, rollback and clock failure independently of requests", async create => {
    for (const stop of [() => start + 299, () => start, () => NaN, () => { throw new Error("private"); }]) {
        let clock = () => start;
        const source = create(options(undefined, () => clock()));
        assert.equal(await source.refresh(), true);
        const lease = source.lease();
        clock = () => start + 298;
        assert.equal(lease.fresh(), true);
        clock = stop;
        assert.equal(lease.fresh(), false);
        clock = () => start + 300;
        assert.equal(source.lease(), undefined);
        assert.equal(lease.fresh(), false);
    }
    const brief = create(options(() => response(document, { age: "299" })));
    assert.equal(await brief.refresh(), true);
    assert.equal(brief.lease(), undefined);
});

offline("reject transport errors, redirects, stale cache metadata and ambiguous responses", async create => {
    const invalid = [
        () => { throw new Error("private"); }, () => Promise.reject(new Error("private")), () => new Response(document),
        () => response(document, {}, 302), () => response(document, {}, 401), () => response(document, {}, 503),
        () => response(document, {}, 200, endpoint + "?other"), () => Object.defineProperty(response(), "redirected", { value: true }),
        ...[
            { "content-type": "text/html" }, { "content-type": "application/json, text/plain" },
            { "content-type": "application/json; charset=utf-16" }, { "content-encoding": "gzip" },
            { "content-range": "bytes 1-2/3" }, { "www-authenticate": "challenge" }, { age: "300" }, { age: "0, 1" },
            { date: "invalid" }, { date: new Date((start - 300) * 1000).toUTCString() },
            { "content-length": "2" }, { "content-length": "5, 5" }, { "content-length": "16385" }
        ].map(headers => () => response(document, headers))
    ];
    for (const fetch of invalid) {
        const source = create(options(fetch));
        assert.equal(await source.refresh(), false);
        assert.equal(source.accepts(first.headers), false);
    }
});

offline("strict JSON and complete bounded key set or no replacement", async create => {
    const key = JSON.stringify(first.key);
    const invalid = [
        "", "null", "[]", "{", "{}", '{"public_cert":{}}', '{"keys":null}', '{"keys":[]}', '{"keys":[],"k\\u0065ys":[' + key + "]}",
        '{"keys":[{"\\u006bid":"ignored",' + key.slice(1) + "]}",
        JSON.stringify({ keys: [first.key, first.key] }), JSON.stringify({ keys: [first.key, second.key, first.key] }),
        JSON.stringify({ keys: [first.key, { ...second.key, use: "enc" }] }), JSON.stringify({ keys: [first.key], error: true }),
        Buffer.concat([Buffer.from('{"public_cert":"'), Buffer.of(255), Buffer.from('",' + document.slice(1))])
    ];
    const source = create(options(() => response(invalid.shift())));
    while (invalid.length) {
        assert.equal(await source.refresh(), false);
        assert.equal(source.accepts(first.headers), false);
    }
    assert.equal(await source.refresh(), true);
});

offline("cap declared and actual streamed bytes and cancel surplus immediately", async create => {
    for (const size of [16_384, 16_385]) {
        const body = new ReadableStream({
            start(controller) {
                controller.enqueue(Buffer.from(document));
                controller.enqueue(Buffer.alloc(size - document.length, 32));
                controller.close();
            }
        });
        const source = create(options(() => response(body, size === 16_384 ? { "content-length": "16384" } : {})));
        assert.equal(await source.refresh(), size === 16_384);
        assert.equal(source.accepts(first.headers), size === 16_384);
    }
    for (const declared of [true, false]) {
        let pulls = 0, cancelled = 0;
        const body = new ReadableStream({
            pull(controller) {
                if (++pulls === 1) controller.enqueue(Buffer.alloc(16_385, 32));
                else controller.close();
            },
            cancel() { cancelled++; }
        }, { highWaterMark: 0 });
        const source = create(options(() => response(body, declared ? { "content-length": "16385" } : {})));
        assert.equal(await source.refresh(), false);
        assert.equal(pulls, declared ? 0 : 1);
        assert.equal(cancelled, 1);
    }
});

offline("timeout and disposal cancel pending headers or body, even if fetch ignores abort", async (create, t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const step of ["headers", "body"]) {
        for (const stop of ["timeout", "dispose"]) {
            const entered = Promise.withResolvers(), late = Promise.withResolvers(), cancelled = Promise.withResolvers();
            const body = new ReadableStream({
                pull() { entered.resolve(); return new Promise(() => {}); },
                cancel() { cancelled.resolve(); }
            }, { highWaterMark: 0 });
            let signal;
            const source = create(options((_, init) => {
                signal = init.signal;
                if (step === "headers") {
                    entered.resolve();
                    return late.promise;
                }
                return response(body);
            }));
            const pending = source.refresh();
            await entered.promise;
            t.mock.timers.tick(4999);
            assert.equal(signal.aborted, false);
            if (stop === "timeout") t.mock.timers.tick(1);
            else source.dispose();
            assert.equal(await pending, false);
            assert.equal(signal.aborted, true);
            if (step === "headers") late.resolve(response(body));
            await cancelled.promise;
            assert.equal(source.accepts(first.headers), false);
        }
    }
});
