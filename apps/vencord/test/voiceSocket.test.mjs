import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import test, { mock } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";

const hooks = registerHooks({
    resolve: (specifier, context, next) => next(context.parentURL?.includes("/plugin/") && /^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context)
});
const { voiceSocket } = await import("../plugin/hostTransport.ts");
const { createVoiceBridge, MAX_VOICE_FRAME } = await import("../plugin/voiceBridge.ts");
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
        'secret', "[\"\\u0073ECRET\"]".replace("ECRET", "ecret")]) {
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
    assert.equal(await h.closed, "lost");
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

function bridge() {
    const wire = { sent: [], closed: 0 };
    const made = createVoiceBridge(handlers => {
        Object.assign(wire, handlers);
        wire.end = handlers.close;
        return { send: text => wire.sent.push(text), close: () => { wire.closed += 1; } };
    });
    return { wire, made };
}

test("the page gets every frame once and in order, and the reason with the last ones", async t => {
    mock.timers.enable({ apis: ["setTimeout"] });
    t.after(() => mock.timers.reset());
    const { wire, made } = bridge();
    wire.message("a");
    wire.message("b");
    assert.deepEqual(await made.next(), { frames: ["a", "b"] });
    const pending = made.next();
    assert.throws(() => made.next(), /Already waiting/);
    wire.message("c");
    assert.deepEqual(await pending, { frames: ["c"] });
    const quiet = made.next();
    mock.timers.tick(5000);
    assert.deepEqual(await quiet, { frames: [] });
    wire.message("d");
    wire.end(401);
    wire.message("late");
    assert.deepEqual(await made.next(), { frames: ["d"], closed: true, status: 401 });
    assert.deepEqual(await made.next(), { frames: [], closed: true, status: 401 });
    made.send("nothing");
    assert.deepEqual(wire.sent, []);
});

test("a page that stops asking loses its socket", async t => {
    mock.timers.enable({ apis: ["setTimeout"] });
    t.after(() => mock.timers.reset());
    const { wire, made } = bridge();
    const first = made.next();
    wire.message("a");
    await first;
    mock.timers.tick(14_999);
    assert.equal(wire.closed, 0);
    mock.timers.tick(1);
    assert.equal(wire.closed, 1);
    const never = bridge();
    mock.timers.tick(15_000);
    assert.equal(never.wire.closed, 1);
});

test("a flood and a message that is too large end the bridge instead of filling memory", async () => {
    const many = bridge();
    for (let i = 0; i < 257; i += 1) many.wire.message("x");
    assert.equal(many.wire.closed, 1);
    const large = bridge();
    for (let i = 0; i < 18; i += 1) large.wire.message("x".repeat(60_000));
    assert.equal(large.wire.closed, 1);
    const one = bridge();
    one.wire.message("é".repeat(MAX_VOICE_FRAME / 2) + "x");
    assert.equal(one.wire.closed, 1);
    const wrong = bridge();
    for (const text of ["", 7, undefined, "é".repeat(MAX_VOICE_FRAME / 2) + "x"]) assert.throws(() => wrong.made.send(text), /Invalid voice/);
    assert.deepEqual(wrong.wire.sent, []);
    for (const { made } of [many, large, one, wrong]) made.close();
});

test("a socket that cannot be opened counts as lost", async () => {
    const made = createVoiceBridge(() => { throw new Error("no"); });
    assert.deepEqual(await made.next(), { frames: [], closed: true });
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
