import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { registerHooks } from "node:module";
import test, { mock } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";

import { ephemeralTls } from "../../../services/identity/test/ephemeralTls.mjs";

const hooks = registerHooks({
    resolve: (specifier, context, next) => next(context.parentURL?.includes("/plugin/") && /^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context)
});
const { voiceSocket } = await import("../plugin/voiceTransport.ts");
const { MAX_VOICE_SIGNAL_BYTES: MAX_VOICE_FRAME } = await import("../plugin/voiceSignal.ts");
const { createMemberRoute, noMemberRoute } = await import("../plugin/memberRoute.ts");
hooks.deregister();

// A host on this machine only. `answer` replaces the upgrade.
async function host(t, { answer } = {}) {
    const server = createServer();
    const sockets = new WebSocketServer({ noServer: true, autoPong: false });
    const live = Promise.withResolvers();
    const seen = [];
    server.on("upgrade", (request, socket, head) => {
        seen.push(request.headers);
        // A redirect leads back here, where a second upgrade would be seen.
        if (answer === "never") return void t.after(() => socket.destroy());
        if (answer) {
            return socket.end(`HTTP/1.1 ${answer} No\r\nLocation: ws://127.0.0.1:${server.address().port}/elsewhere\r\nConnection: close\r\n\r\n`);
        }
        sockets.handleUpgrade(request, socket, head, live.resolve);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
        for (const client of sockets.clients) client.terminate();
        server.close();
    });
    const controller = new AbortController();
    const got = [], closed = Promise.withResolvers();
    const socket = voiceSocket(`ws://127.0.0.1:${server.address().port}/voice`, { headers: { Authorization: "Bearer secret" }, lookup: undefined },
        controller.signal, { message: text => got.push(text), close: status => closed.resolve(status ?? "lost") });
    t.after(() => socket.close());
    return { socket, got, seen, live: live.promise, closed: closed.promise, abort: () => controller.abort() };
}

test("frames sent before the upgrade is done arrive in order, and a last one before a close", async t => {
    const h = await host(t);
    h.socket.send("one");
    h.socket.send("two");
    const live = await h.live;
    const texts = [];
    live.on("message", data => texts.push(data.toString()));
    while (texts.length < 2) await delay(2);
    h.socket.send("leave");
    h.socket.close();
    const [code] = await once(live, "close");
    assert.deepEqual(texts, ["one", "two", "leave"]);
    assert.equal(code, 1000);
    assert.equal(h.seen[0].authorization, "Bearer secret");
    assert.equal(h.seen[0]["sec-websocket-extensions"], undefined);
});

for (const [status, expected] of [[401, 401], [403, 403], [503, 503], [301, 301], [302, 302], [307, 307], [308, 308]]) {
    test(`an upgrade refused with ${status} says so`, async t => {
        const h = await host(t, { answer: status });
        assert.equal(await h.closed, expected);
        await delay(50);
        assert.equal(h.seen.length, 1, "A redirect must not be followed");
    });
}

test("a 401 passes on why the member is out, and never waits long for it", async t => {
    async function refused(body, length = body.length, status = 401) {
        const server = createServer();
        const open = new Set();
        server.on("connection", socket => open.add(socket.on("error", () => {})));
        t.after(() => { for (const socket of open) socket.destroy(); });
        server.on("upgrade", (_request, socket) => {
            socket.write(`HTTP/1.1 ${status} No\r\nContent-Length: ${length}\r\n\r\n${body}`);
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        t.after(() => server.close());
        return Promise.race([delay(3000, "still waiting"), new Promise(resolve => {
            voiceSocket(`ws://127.0.0.1:${server.address().port}/voice`, { headers: { Authorization: "Bearer secret" }, lookup: undefined },
                new AbortController().signal, { message() {}, close: (...end) => resolve(end) });
        })]);
    }
    assert.deepEqual(await refused('{"error":"Unauthorized","code":"kicked"}'), [401, "kicked"]);
    assert.deepEqual(await refused('{"error":"Unauthorized","code":"banned"}'), [401, "banned"]);
    assert.deepEqual(await refused('{"error":"Unauthorized","code":"<b>"}'), [401, undefined]);
    assert.deepEqual(await refused("{}"), [401, undefined]);
    assert.deepEqual(await refused('{"code":"kicked"}', undefined, 403), [403, undefined]);
    // A host that never finishes, and one that sends far too much.
    assert.deepEqual(await refused('{"code":', 100), [401, undefined]);
    assert.deepEqual(await refused("x".repeat(1_000_000)), [401, undefined]);
});

test("the largest message passes, and one byte more or binary data ends the socket", async t => {
    const largest = await host(t);
    (await largest.live).send("x".repeat(MAX_VOICE_FRAME));
    while (!largest.got.length) await delay(2);
    assert.equal(largest.got[0].length, 61_440);
    const more = await host(t);
    (await more.live).send("x".repeat(MAX_VOICE_FRAME + 1));
    assert.equal(await more.closed, "lost");
    assert.deepEqual(more.got, []);
    const binary = await host(t);
    (await binary.live).send(Buffer.from("{}"));
    assert.equal(await binary.closed, "lost");
    assert.deepEqual(binary.got, []);
});

test("a frame that repeats the bearer never reaches the page, however it is written", async t => {
    const escaped = "secret".replace("s", "\\u0073").replace("e", "\\u0065");
    for (const text of ['{"type":"Bearer secret"}', `{"type":"${escaped}"}`, `{"type":"${escaped}","type":"x"}`, `{"${escaped}":1}`,
        "secret"]) {
        const h = await host(t);
        const live = await h.live;
        live.send('{"type":"speaking"}');
        live.send(text);
        assert.equal(await h.closed, "lost", text);
        assert.deepEqual(h.got, ['{"type":"speaking"}']);
    }
});

test("a host that stops reading cannot fill the memory", async t => {
    const text = "x".repeat(60_000);
    const slow = await host(t);
    const live = await slow.live;
    live.pause();
    let over = false;
    slow.closed.then(() => { over = true; });
    // The system's own buffers take some first, but far less than this.
    let sent = 0;
    for (; !over && sent < 400; sent += 1) {
        slow.socket.send(text);
        await setImmediate();
    }
    assert.ok(sent < 400, "24 MB were accepted");

    // Before the upgrade is done, too.
    const never = await host(t, { answer: "never" });
    const small = "x".repeat(1024);
    for (let i = 0; i < 1024; i += 1) never.socket.send(small);
    over = false;
    never.closed.then(() => { over = true; });
    await delay(20);
    assert.equal(over, false, "1 MiB may wait");
    never.socket.send("x");
    await setImmediate();
    assert.equal(over, true, "One byte more must end the socket at once");
});

test("many early messages arrive in order without a listener for each", async t => {
    const warnings = [];
    const warn = warning => warnings.push(warning.name);
    process.on("warning", warn);
    t.after(() => process.off("warning", warn));
    const h = await host(t);
    const texts = [];
    void h.live.then(live => live.on("message", data => texts.push(data.toString())));
    for (let i = 0; i < 50; i += 1) h.socket.send(String(i));
    while (texts.length < 50) await delay(2);
    assert.deepEqual(texts, Array.from({ length: 50 }, (_, i) => String(i)));
    assert.deepEqual(warnings, []);
});

test("the end of the member session ends the socket at once", async t => {
    const h = await host(t);
    const live = await h.live;
    h.abort();
    // Not only when the host has been silent for 15 seconds.
    assert.equal(await Promise.race([h.closed, delay(1000, "still open")]), "lost");
    await once(live, "close");
});

test("pings every ten seconds, and gives up after fifteen seconds without any frame", async t => {
    const h = await host(t);
    const live = await h.live;
    let pings = 0;
    live.on("ping", () => { pings += 1; });
    // Only from here on, so that connecting used real time.
    await delay(20);
    h.socket.close();
    // A real timer that is still running now would outlive the mocked ones by 30 seconds.
    await once(live, "close");
    await delay(20);

    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    t.after(() => mock.timers.reset());
    const later = await host(t);
    const peer = await later.live;
    peer.on("ping", () => { pings += 1; });
    const settle = async () => { for (let i = 0; i < 200; i += 1) await setImmediate(); };
    let over = false;
    later.closed.then(() => { over = true; });
    await settle();
    pings = 0;
    mock.timers.tick(10_000);
    await settle();
    assert.equal(pings, 1);
    // Any frame counts, not only a pong.
    peer.send("speaking");
    await settle();
    mock.timers.tick(14_999);
    await settle();
    assert.equal(over, false);
    mock.timers.tick(1);
    await settle();
    assert.equal(over, true);
});

test("a host without a valid certificate gets no bearer", async t => {
    const { ca, cert, key } = ephemeralTls("host.example");
    let upgrades = 0;
    const server = createTlsServer({ cert, key });
    server.on("upgrade", (_request, socket) => { upgrades += 1; socket.end("HTTP/1.1 403 No\r\nConnection: close\r\n\r\n"); });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const url = `wss://127.0.0.1:${server.address().port}/voice`, headers = { Authorization: "Bearer secret" };
    const ended = route => new Promise(resolve => {
        voiceSocket(url, { headers, ...route }, new AbortController().signal, { message() {}, close: resolve });
    });
    assert.equal(await ended({ servername: "host.example" }), undefined);
    assert.equal(await ended({ ca, servername: "other.example" }), undefined);
    assert.equal(upgrades, 0);
    assert.equal(await ended({ ca, servername: "host.example" }), 403);
});

test("the sign-in service is never a voice host, and no route means no socket", () => {
    const issuer = "https://signin.example";
    const route = createMemberRoute(issuer, {});
    const open = (which, origin) => which.voice(origin, "/v1/communities/retro/voice/live", "secret", new AbortController().signal, { message() {}, close() {} });
    assert.throws(() => open(route, issuer), /No member route/);
    assert.throws(() => open(noMemberRoute, "https://host.example"), /No member route/);
    // Another host gets as far as a socket, which this test closes before it connects.
    open(route, "https://host.invalid").close();
});
