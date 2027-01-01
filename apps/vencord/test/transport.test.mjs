import assert from "node:assert/strict";
import dns from "node:dns";
import { EventEmitter } from "node:events";
import https from "node:https";
import { registerHooks } from "node:module";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { rootCertificates } from "node:tls";

import { changeDraft, deliverDraft, updateChannelDraft } from "../plugin/draft.ts";
import example from "../../../packages/protocol/examples/discovery.json" with { type: "json" };

const token = "fake-for-local-tests-".repeat(2);
const route = { ip: "192.0.2.42", ca: rootCertificates[0], token };
const configs = { lab: route, readonly: { ...route, token: "short" }, invalid: { ...route, ip: "invalid" } };

// Match Vencord's extensionless imports and exercise staged configurations in memory.
const hooks = registerHooks({
    resolve(specifier, context, next) {
        if (!context.parentURL) return next(specifier, context);
        if (specifier === "ws" && context.parentURL.endsWith("?lab"))
            return next("data:text/javascript,export default class Socket { constructor(...args) { return globalThis.testLiveSocket(...args) } }");
        if (specifier === "./lab" && new URL(context.parentURL).search) {
            const config = configs[new URL(context.parentURL).search.slice(1)];
            return next("data:text/javascript," + encodeURIComponent("export const lab = " + JSON.stringify(config)));
        }
        return next(context.parentURL.includes("/vencord/plugin/") && /^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { discover, community, history, send, edit, remove } = await import("../plugin/native.ts");
const { parseChannels, parseHistory, parseSend, InvalidResponse } = await import("../plugin/chat.ts");
const { requestJson } = await import("../plugin/hostTransport.ts");
const { SearchWordsResponse } = await import("../plugin/membershipSearch.ts");
const { liveBridge } = await import("../plugin/liveBridge.ts");
const lab = await import("../plugin/native.ts?lab");
const readonly = await import("../plugin/native.ts?readonly");
const invalid = await import("../plugin/native.ts?invalid");
hooks.deregister();

const id = example.communities.retro;
const metadata = { id, name: "Retro Games" };
const json = doc => Buffer.from(JSON.stringify(doc));

// Exercise the exact lookup passed to the socket without contacting a host.
function simulate(t, replies, records = []) {
    const requests = [];
    const v4 = "1.1.1.1";
    const v6 = "2606:4700:4700::1111";
    t.mock.method(dns, "lookup", (_hostname, options, done) => {
        assert.equal(options.all, true);
        const addresses = records.shift() ?? [requests.length === 1 ? v4 : v6];
        done(null, addresses.map(address => ({ address, family: isIP(address) })));
    });
    t.mock.method(https, "request", (options, onResponse) => {
        const request = new EventEmitter();
        request.end = body => {
            requests.push({ ...options, body });
            const reply = () => {
                const { status = 200, headers = {}, chunks } = replies.shift();
                const response = Readable.from(chunks);
                response.statusCode = status;
                response.headers = headers;
                onResponse(response);
            };
            if (!options.lookup) return reply();
            const all = requests.length === 1;
            options.lookup(options.hostname, { all }, (error, result, family) => {
                if (error) return request.emit("error", error);
                assert.deepEqual(all ? result : [{ address: result, family }], all
                    ? [{ address: v4, family: 4 }]
                    : [{ address: v6, family: 6 }]);
                reply();
            });
        };
        return request;
    });
    return requests;
}

test("uses anonymous, fixed HTTPS requests and one deadline for both documents", async t => {
    const body = json(example);
    const requests = simulate(t, [
        { chunks: [body, Buffer.alloc(16384 - body.length, " ")] },
        { chunks: [json(metadata)] }
    ]);
    assert.deepEqual(await discover(null, "GAMES.EXAMPLE/retro"), {
        domain: "games.example", origin: example.origin, ...metadata, aliases: ["games.example/retro", "games.example"]
    });
    assert.deepEqual(requests.map(({ hostname, path }) => [hostname, path]), [
        ["games.example", "/.well-known/communities"],
        ["chat.host.example", `/v1/communities/${id}`]
    ]);
    for (const options of requests) {
        assert.equal(options.port, 443);
        assert.equal(options.agent, false);
        assert.equal(options.rejectUnauthorized, true);
        assert.deepEqual(options.headers, { Accept: "application/json" });
        assert.equal(options.signal, requests[0].signal);
    }
});

test("discovery accepts search only from a member host with the exact capability", async t => {
    const advertised = { memberSearch: { version: 1 } }, member = { membership: { version: 1, direct: true } };
    simulate(t, [{ ...member, ...advertised }, advertised, { ...member, memberSearch: { version: 2 } }]
        .flatMap(fields => [{ chunks: [json(example)] }, { chunks: [json({ ...metadata, ...fields })] }]));
    assert.deepEqual((await discover(null, "games.example")).memberSearch, advertised.memberSearch);
    assert.equal((await discover(null, "games.example")).memberSearch, undefined);
    assert.equal((await discover(null, "games.example")).memberSearch, undefined);
});

test("pins require the exact member capability and member history pages", async t => {
    const member = { membership: { version: 1, direct: true }, historyPagination: { version: 1 }, memberMessageActions: { version: 1 } };
    const shapes = [
        { ...member, memberPins: { version: 1 } },
        { ...member, memberPins: { version: 2 } },
        { ...member, memberPins: { version: "1" } },
        { ...member, memberPins: { version: 1, other: true } },
        { ...member, memberMessageActions: undefined, memberPins: { version: 1 } },
        { memberPins: { version: 1 } }
    ];
    simulate(t, shapes.flatMap(fields => [{ chunks: [json(example)] }, { chunks: [json({ ...metadata, ...fields })] }]));
    assert.deepEqual((await discover(null, "games.example")).memberPins, { version: 1 });
    for (const shape of shapes.slice(1)) {
        assert.equal((await discover(null, "games.example")).memberPins, undefined, JSON.stringify(shape));
    }
});

test("polls require the exact capability and member history pages", async t => {
    const member = { membership: { version: 1, direct: true }, historyPagination: { version: 1 }, memberMessageActions: { version: 1 }, memberPolls: { version: 1 } };
    const shapes = [member, { ...member, memberPolls: { version: 2 } }, { ...member, memberPolls: { version: 1, more: true } }, { ...member, memberPolls: undefined },
        { ...member, memberMessageActions: undefined }];
    simulate(t, shapes.flatMap(fields => [{ chunks: [json(example)] }, { chunks: [json({ ...metadata, ...fields })] }]));
    assert.deepEqual((await discover(null, "games.example")).memberPolls, { version: 1 });
    for (const shape of shapes.slice(1)) assert.equal((await discover(null, "games.example")).memberPolls, undefined, JSON.stringify(shape));
});

test("mentions require the exact capability, member history pages and the member directory", async t => {
    const member = {
        membership: { version: 1, direct: true }, historyPagination: { version: 1 }, memberMessageActions: { version: 1 }, memberDirectory: { version: 1 },
        memberMentions: { version: 1 }
    };
    const shapes = [member, { ...member, memberMentions: { version: 2 } }, { ...member, memberMentions: { version: 1, more: true } }, { ...member, memberMentions: undefined },
        { ...member, memberMessageActions: undefined }, { ...member, memberDirectory: undefined }];
    simulate(t, shapes.flatMap(fields => [{ chunks: [json(example)] }, { chunks: [json({ ...metadata, ...fields })] }]));
    assert.deepEqual((await discover(null, "games.example")).memberMentions, { version: 1 });
    for (const shape of shapes.slice(1)) assert.equal((await discover(null, "games.example")).memberMentions, undefined, JSON.stringify(shape));
});

test("an empty pin write acknowledgement requires authenticated member transport", async t => {
    const cases = [
        ["PUT", token, true, true], ["DELETE", token, true, true],
        ["PUT", undefined, true, false], ["DELETE", token, false, false], ["GET", token, true, false]
    ];
    simulate(t, cases.map(() => ({ status: 204, chunks: [] })));
    const path = "/v1/communities/retro/channels/general/pins/msg-1";
    for (const [method, credential, member, accepted] of cases) {
        const result = requestJson({ path, method }, AbortSignal.timeout(1000), 1024, undefined, credential, member);
        if (accepted) assert.equal(await result, undefined);
        else await assert.rejects(result, /204/);
    }
});

test("only the specific search HTTP refusal becomes a word limit", async t => {
    simulate(t, ["search_too_many_words", "invalid"].map(code => ({ status: 422, chunks: [json({ code })] })));
    const search = () => requestJson({ path: "/v1/communities/retro/search" }, AbortSignal.timeout(1000), 1024, "{}", token, true);
    await assert.rejects(search(), SearchWordsResponse);
    await assert.rejects(search(), InvalidResponse);
});

test("rejects mixed DNS answers with private, reserved or mapped addresses", async t => {
    const blocked = [
        "0.0.0.0", "10.0.0.1", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.31.0.1",
        "192.0.0.1", "192.0.2.1", "192.168.0.1", "198.18.0.1", "198.51.100.1", "203.0.113.1",
        "224.0.0.1", "255.255.255.255", "::", "::1", "::ffff:127.0.0.1", "64:ff9b::a00:1",
        "2001::1", "2001:db8::1", "2002:7f00:1::1", "3fff::1", "fd00::1", "fe80::1", "ff02::1"
    ];
    simulate(t, [], blocked.map(ip => ["1.1.1.1", ip]));
    for (const ip of blocked) await assert.rejects(discover(null, "games.example"), /public HTTPS/, ip);
});

test("checks DNS again for metadata even when the domain is unchanged", async t => {
    simulate(t, [{ chunks: [json(example)] }], [["1.1.1.1"], ["127.0.0.1"]]);
    await assert.rejects(discover(null, "chat.host.example"), /public HTTPS/);
});

test("stops at redirects and malformed responses, and counts streamed bytes", async t => {
    const requests = simulate(t, [
        { status: 302, chunks: [json(example)] },
        { chunks: [Buffer.from("{")] },
        { headers: { "content-length": "16385" }, chunks: [] },
        { chunks: [json(example)] },
        { chunks: [json(metadata), Buffer.alloc(16384, " ")] }
    ]);
    await assert.rejects(discover(null, "games.example"), /302/);
    await assert.rejects(discover(null, "games.example"), /Invalid JSON/);
    await assert.rejects(discover(null, "games.example"), /16 KiB/);
    await assert.rejects(discover(null, "games.example"), /16 KiB/);
    assert.equal(requests.length, 5);
});

test("aborts a stalled lookup", async t => {
    const controller = new AbortController();
    t.mock.method(AbortSignal, "timeout", ms => {
        assert.equal(ms, 5000);
        return controller.signal;
    });
    t.mock.method(dns, "lookup", () => {});
    const pending = discover(null, "games.example");
    controller.abort();
    await assert.rejects(pending, /timed out/);
});

const text = { id: "general", name: "general", category: "Games", topic: "", type: "text" };
const news = { ...text, id: "news", name: "news", type: "announcement" };
const member = { id: "guest", name: "Lab guest", role: "Guest", color: "#C0C5CE" };
const directory = { channels: [text, news], members: [member] };
const message = { id: "guest-1", authorId: "guest", content: "hola!\n🎮", createdAt: "2026-01-01T00:00:00.123Z" };
const local = { ...example, origin: "https://intercord.test" };
const reply = data => ({ chunks: [json(data)] });
const opening = doc => [doc, metadata, directory].map(reply);
const args = [null, "intercord.test/retro", local.origin, id, text.id];

test("a reconnect refreshes permissions and history even during a burst of events", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let handlers;
    const bridge = liveBridge((_query, callbacks) => {
        handlers = callbacks;
        return { close() {}, send() {} };
    });
    t.after(bridge.stop);
    handlers.message('{"op":"ready","epoch":"first","seq":0}');
    assert.equal(await bridge.wait(), "refresh");
    const waiting = bridge.wait();
    handlers.close();
    assert.equal(await waiting, "offline");
    t.mock.timers.tick(1000);
    handlers.message('{"op":"reset","epoch":"second","seq":0}');
    handlers.message('{"op":"ready","epoch":"second","seq":0}');
    assert.equal(await bridge.wait(), "resync");
    const pending = bridge.wait();
    handlers.message('{"op":"event","epoch":"second","seq":1,"kind":"update"}');
    assert.equal(await pending, "refresh");
    const closed = bridge.wait();
    bridge.stop();
    assert.equal(await closed, "closed");
});

test("clients that heard the same notice do not go on in step", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const luck = [0, 0.5, 0.999];
    t.mock.method(Math, "random", () => luck.shift());
    const waits = [];
    for (let i = 0; i < 3; i++) {
        let handlers;
        const bridge = liveBridge((_query, callbacks) => {
            handlers = callbacks;
            return { close() {}, send() {} };
        });
        t.after(bridge.stop);
        handlers.message('{"op":"ready","epoch":"first","seq":0}');
        assert.equal(await bridge.wait(), "refresh");
        void bridge.wait().then(notice => waits.push([i, notice]));
    }
    const after = async ms => {
        t.mock.timers.tick(ms);
        await setImmediate();
        return waits.splice(0);
    };
    assert.deepEqual(await after(15_999), []);
    assert.deepEqual(await after(1), [[0, "idle"]]);
    assert.deepEqual(await after(4000), [[1, "idle"]]);
    assert.deepEqual(await after(4000), [[2, "idle"]]);
});

test("a read notice is kept beside a refresh, and neither replaces the other", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(Math, "random", () => 0);
    let handlers;
    const bridge = liveBridge((_query, callbacks) => {
        handlers = callbacks;
        return { close() {}, send() {} };
    }, { reads: true });
    t.after(bridge.stop);
    // A lost notice fails here instead of waiting for ever.
    const next = () => Promise.race([bridge.wait(), setImmediate("nothing")]);
    handlers.message('{"op":"ready","epoch":"first","seq":0}');
    for (let i = 0; i < 2; i++) handlers.message('{"op":"reads"}');
    assert.equal(await next(), "refresh");
    assert.equal(await next(), "reads");
    const waiting = bridge.wait();
    handlers.message('{"op":"reads"}');
    assert.equal(await waiting, "reads");
    const idle = bridge.wait();
    t.mock.timers.tick(16_000);
    assert.equal(await idle, "idle");
    handlers.message('{"op":"reads"}');
    handlers.close();
    await setImmediate();
    assert.equal(await next(), "offline", "a lost socket is news of its own");
    assert.equal(await next(), "reads");
});

test("an open directory socket that misses a pong reports offline", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let handlers;
    const sent = [];
    const bridge = liveBridge((_query, callbacks) => {
        handlers = callbacks;
        return { close() {}, send: text => sent.push(JSON.parse(text)) };
    });
    t.after(bridge.stop);
    handlers.message('{"op":"ready","epoch":"first","seq":0}');
    await bridge.wait();
    t.mock.timers.tick(15_000);
    assert.deepEqual(sent, [{ op: "ping" }]);
    t.mock.timers.tick(10_000);
    await setImmediate();
    assert.equal(await bridge.wait(), "offline");
    const waiting = bridge.wait();
    t.mock.timers.tick(1000);
    handlers.message('{"op":"ready","epoch":"first","seq":0}');
    assert.equal(await waiting, "resync");
});

function simulateSockets(t) {
    const sockets = [];
    globalThis.testLiveSocket = (url, options) => {
        const socket = Object.assign(new EventEmitter(), {
            url, options, terminate() { this.closed = true; },
            frame(op, seq, kind) {
                this.emit("message", JSON.stringify({ op, epoch: "boot", seq, kind }), false);
            }
        });
        sockets.push(socket);
        return socket;
    };
    t.after(() => { delete globalThis.testLiveSocket; });
    return sockets;
}

test("desktop watches one verified channel per window without sending credentials", async t => {
    const event = { sender: new EventEmitter() };
    const key = crypto.randomUUID();
    const live = { ...metadata, liveDelivery: { version: 1 } };
    const requests = simulate(t, [
        ...opening(local), reply(local), reply({ ...metadata, liveDelivery: { version: 2 } }),
        ...[local, live, directory].map(reply)
    ]);
    const sockets = simulateSockets(t);
    t.after(() => lab.unwatch(event, key));
    const watch = (...params) => lab.watch(event, key, ...params);
    await lab.community(null, args[1]);
    assert.throws(() => watch(...args.slice(1)), /Unverified/);
    await assert.rejects(lab.community(null, args[1]), /Unsupported live/);
    await lab.community(null, args[1]);
    assert.throws(() => watch(...args.slice(1, -1), "../other"), /Unverified/);
    assert.throws(() => watch(args[1], example.origin, id, text.id), /Unverified/);
    assert.equal(sockets.length, 0);
    const first = watch(...args.slice(1));
    const [socket] = sockets;
    assert.equal(socket.url, "wss://" + route.ip + "/v1/channels/general/live");
    assert.equal(socket.options.followRedirects, false);
    assert.equal(socket.options.ca, route.ca);
    assert.equal(socket.options.servername, "intercord.test");
    assert.deepEqual(socket.options.headers, { Host: "intercord.test" });
    assert.equal(requests.length, 8);
    socket.frame("ready", 0);
    assert.equal(await first, "refresh");
    socket.frame("event", 1, "update");
    socket.frame("event", 2, "update");
    assert.equal(await lab.nextUpdate(event, key), "refresh");
    const pending = lab.nextUpdate(event, key);
    const replacement = crypto.randomUUID();
    const next = lab.watch(event, replacement, ...args.slice(1));
    assert.equal(await pending, "closed");
    assert.equal(socket.closed, true);
    lab.unwatch(event, key);
    assert.equal(sockets[1].closed, undefined);
    sockets[1].emit("close", 1008);
    assert.equal(await next, "revoked");
    event.sender.emit("destroyed");
    assert.equal(await lab.nextUpdate(event, replacement), "closed");
    assert.equal(event.sender.listenerCount("destroyed"), 0);
});

test("a missed delete waits for ready and a refused upgrade stops only that window's watch", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const sockets = simulateSockets(t);
    const openingLive = [local, { ...metadata, liveDelivery: { version: 1 } }, directory];
    simulate(t, [...openingLive, [message], [], ...openingLive, []].map(reply));
    const a = { sender: new EventEmitter() };
    const b = { sender: new EventEmitter() };
    // Even matching keys belong to separate windows.
    const key = crypto.randomUUID();
    const channel = args.slice(1);
    const next = event => lab.nextUpdate(event, key);
    t.after(() => { lab.unwatch(a, key); lab.unwatch(b, key); });

    await lab.community(b, channel[0]);
    assert.deepEqual(await lab.history(b, ...channel), [message]);
    const watches = [a, b].map(event => lab.watch(event, key, ...channel));
    const [online, offline] = sockets;
    online.frame("ready", 5);
    offline.frame("ready", 5);
    assert.deepEqual(await Promise.all(watches), ["refresh", "refresh"]);

    offline.emit("close");
    assert.equal(await next(b), "offline");
    online.frame("event", 6, "delete");
    assert.equal(await next(a), "refresh");
    assert.deepEqual(await lab.history(a, ...channel), []);

    async function replay(delay) {
        t.mock.timers.tick(delay);
        const socket = sockets.at(-1);
        assert.equal(socket.url, offline.url + "?epoch=boot&seq=5");
        const pending = next(b);
        socket.frame("event", 6, "delete");
        assert.equal(await Promise.race([pending, setImmediate("waiting")]), "waiting");
        return { socket, pending };
    }
    const interrupted = await replay(1000);
    interrupted.socket.emit("close");
    assert.equal(await interrupted.pending, "offline");
    const resumed = await replay(2000);
    resumed.socket.frame("ready", 6);
    assert.equal(await resumed.pending, "resync");
    await lab.community(b, channel[0]);
    assert.deepEqual(await lab.history(b, ...channel), []);

    // A denied upgrade must supersede the queued offline refresh, even before B waits.
    resumed.socket.emit("close");
    await setImmediate();
    t.mock.timers.tick(4000);
    const denied = sockets[4];
    assert.equal(denied.url, offline.url + "?epoch=boot&seq=6");
    const response = Object.assign(Readable.from([]), { statusCode: 403 });
    denied.emit("unexpected-response", null, response);
    assert.equal(response.destroyed, true);
    assert.equal(await next(b), "revoked");
    const active = next(a);
    assert.equal(await Promise.race([active, setImmediate("waiting")]), "waiting");
    online.frame("event", 7, "create");
    assert.equal(await active, "refresh");
    a.sender.emit("destroyed");
    assert.equal(await next(a), "closed");
    t.mock.timers.tick(30_000);
    assert.equal(sockets.length, 5);
    assert.equal(await next(b), "revoked");
    lab.unwatch(b, key);
    assert.equal(await next(b), "closed");
    assert.ok(sockets.every(socket => socket.closed));
    for (const event of [a, b]) assert.equal(event.sender.listenerCount("destroyed"), 0);
});

test("polls the verified channel anonymously without repeating discovery", async t => {
    const requests = simulate(t, [
        ...opening(example), reply([{ ...message, extra: "ignored" }]), reply([]),
        { chunks: [json([]), Buffer.alloc(1024 * 1024)] }
    ]);
    const address = "games.example/retro";
    const read = [null, address, example.origin, id, text.id];
    await assert.rejects(history(...read), /Unverified/);
    assert.deepEqual(await community(null, address), {
        domain: "games.example", origin: example.origin, ...metadata, aliases: [address, "games.example"], ...directory, canSend: false
    });
    await assert.rejects(history(null, address, local.origin, id, text.id), /Unverified/);
    await assert.rejects(history(null, address, example.origin, "other", text.id), /Unverified/);
    await assert.rejects(history(null, address, example.origin, id, "../other"), /Unknown channel/);
    await assert.rejects(send(...read, "message", "nonce"), /Read-only/);
    await assert.rejects(edit(...read, message.id, "edited"), /Read-only/);
    await assert.rejects(remove(...read, message.id), /Read-only/);
    assert.deepEqual(await history(...read), [message]);
    assert.deepEqual(await history(...read), []);
    await assert.rejects(history(...read), /1024 KiB/);
    assert.deepEqual(requests.map(r => r.path), [
        "/.well-known/communities", `/v1/communities/${id}`, `/v1/communities/${id}/channels`,
        ...Array(3).fill("/v1/channels/general/messages")
    ]);
    assert.equal(requests[0].signal, requests[2].signal);
    assert.notEqual(requests[2].signal, requests[3].signal);
    for (const request of requests) {
        assert.equal(request.method, "GET");
        assert.equal(request.body, undefined);
        assert.equal(typeof request.lookup, "function");
        assert.deepEqual(request.headers, { Accept: "application/json" });
    }
});

test("desktop passes a history 403 through IPC without treating lookup failures or other statuses as revocation", async t => {
    const address = "poll.example/retro";
    const read = [null, address, example.origin, id];
    const failures = [401, 404, 429, 500];
    const denied = { status: 403, chunks: [] };
    const requests = simulate(t, [
        reply(example), reply(metadata),
        reply({ channels: [{ ...text, discordId: "21" }, news], members: [{ ...member, discordId: "22" }] }),
        reply([]), ...failures.map(status => ({ status, chunks: [] })), denied, reply([message]), denied
    ]);
    await community(null, address);
    assert.deepEqual(await history(...read, text.id), []);
    for (const status of failures) await assert.rejects(history(...read, text.id), new RegExp(String(status)));
    assert.equal(structuredClone(await history(...read, text.id)), "revoked");
    assert.deepEqual(await history(...read, news.id), [message]);
    assert.deepEqual(requests.slice(3).map(r => r.path), [
        ...Array(failures.length + 2).fill("/api/v10/channels/21/messages?limit=50"), "/v1/channels/news/messages"
    ]);

    const expired = Date.now() + 310_000;
    t.mock.method(Date, "now", () => expired);
    await assert.rejects(history(...read, news.id), /403/);
    assert.equal(requests.at(-1).path, "/.well-known/communities");
    assert.ok(requests.every(r => r.method === "GET" && !r.headers.Authorization));
});

test("only lab text writes use the guest token, with TLS to the configured host and no redirects", async t => {
    const requests = simulate(t, [
        ...opening(local), reply([]), reply(message),
        { status: 307, headers: { location: example.origin }, chunks: [] },
        reply({ ...message, content: token })
    ]);
    const info = await lab.community(null, args[1]);
    assert.deepEqual(info, {
        domain: "intercord.test", origin: local.origin, ...metadata, aliases: [args[1], "intercord.test"], ...directory, canSend: true
    });
    info.channels[1].type = "text";
    await assert.rejects(lab.send(null, args[1], local.origin, id, news.id, "hi", "n"), /Read-only/);
    await assert.rejects(lab.send(...args, " ", "n"), /content/);
    await assert.rejects(lab.send(...args, "hi", "../bad"), /identifier/);
    assert.deepEqual(await lab.history(...args), []);
    assert.deepEqual(await lab.send(...args, message.content, "n"), message);
    await assert.rejects(lab.send(...args, message.content, "n"), /307/);
    await assert.rejects(lab.send(...args, message.content, "n"), /Invalid JSON/);
    assert.equal(requests.length, 7);
    for (const [i, options] of requests.entries()) {
        assert.equal(options.hostname, route.ip);
        assert.equal(options.ca, route.ca);
        assert.equal(options.servername, "intercord.test");
        assert.equal(options.headers.Host, options.servername);
        assert.equal(options.rejectUnauthorized, true);
        assert.equal(options.agent, false);
        if (i < 4) {
            assert.equal(options.method, "GET");
            assert.equal(options.headers.Authorization, undefined);
        } else {
            assert.equal(options.method, "POST");
            assert.equal(options.path, "/v1/channels/general/messages");
            assert.equal(options.headers.Authorization, "Bearer " + token);
            assert.equal(options.headers["Content-Type"], "application/json");
            assert.deepEqual(JSON.parse(options.body), { content: message.content, nonce: "n" });
        }
    }
});

test("sends replies, edits, and deletes through the same authenticated channel", async t => {
    const original = { ...message, replyTo: "general-1" };
    const edited = { ...original, content: "New text", editedAt: "2026-01-02T00:00:00Z" };
    const requests = simulate(t, [
        ...opening(local), reply(original), reply(edited), reply([edited]), reply(edited),
        reply({ id: message.id, extra: "ignore" }), { status: 410, chunks: [] }, { status: 409, chunks: [] }
    ]);
    await lab.community(null, args[1]);
    const post = [...args, message.content, "nonce", original.replyTo];
    assert.deepEqual(await lab.send(...post), original);
    assert.deepEqual(await lab.edit(...args, message.id, edited.content), edited);
    assert.deepEqual(await lab.history(...args), [edited]);
    assert.deepEqual(await lab.send(...post), edited);
    assert.deepEqual(await lab.remove(...args, message.id), { id: message.id });
    await assert.rejects(lab.send(...post), /410/);
    await assert.rejects(lab.send(...args, "different", "nonce", original.replyTo), /409/);
    const path = "/v1/channels/general/messages";
    assert.deepEqual(requests.slice(3, 8).map(r => [r.method, r.path]), [
        ["POST", path], ["PATCH", path + "/guest-1"], ["GET", path], ["POST", path], ["DELETE", path + "/guest-1"]
    ]);
    for (const { method, headers, hostname, servername } of requests) {
        assert.equal(hostname, route.ip);
        assert.equal(servername, "intercord.test");
        assert.equal(headers.Authorization, method === "GET" ? undefined : "Bearer " + token);
    }
    assert.deepEqual(JSON.parse(requests[3].body), { content: message.content, nonce: "nonce", replyTo: original.replyTo });
    assert.deepEqual(JSON.parse(requests[4].body), { content: edited.content });
    assert.equal(requests[4].headers["Content-Type"], "application/json");
    assert.equal(requests[7].body, undefined);
    assert.equal(requests[7].headers["Content-Type"], undefined);
});

const wire = {
    id: "9007199254740993", intercord_id: message.id, channel_id: "21",
    author: { id: "22", username: member.id, global_name: member.name, discriminator: "0", avatar: null },
    flags: 0, mentions: [], mention_roles: [], attachments: [], embeds: [], mention_everyone: false,
    content: message.content, timestamp: message.createdAt, edited_timestamp: null, type: 0
};

test("a lost native reply keeps its nonce through deletion and denial, not the next post", async t => {
    const reference = { channel_id: wire.channel_id, message_id: wire.id };
    const replay = {
        ...wire, id: "9007199254740994", intercord_id: "guest-2", type: 19, content: "Reply",
        message_reference: { ...reference, intercord_id: wire.intercord_id }, referenced_message: null
    };
    const next = { ...wire, id: "9007199254740995", intercord_id: "guest-3", content: "Next" };
    const requests = simulate(t, [
        reply(local), reply({ ...metadata, messageActions: { version: 1 } }),
        reply({ channels: [{ ...text, discordId: wire.channel_id }], members: [{ ...member, discordId: wire.author.id }] }),
        reply([wire]), { chunks: [] }, { status: 204, chunks: [] }, { status: 403, chunks: [] }, reply(replay), reply(next)
    ]);
    await lab.community(null, args[1]);
    const [parent] = await lab.history(...args);
    let drafts = new Map([[text.id, { text: "Reply", reply: parent }]]);
    const current = () => drafts.get(text.id);
    const update = change => { drafts = updateChannelDraft(drafts, text.id, change); };
    const saved = [];
    const submit = () => deliverDraft(current(), update, async ({ text, reply }, nonce) => {
        saved.push(await lab.send(...args, text, nonce, reply?.id, reply?.discordId));
    });

    assert.equal(await submit(), false); // Empty response: the write may already have committed.
    const nonce = current().failedNonce;
    assert.equal(requests.at(-1).method, "POST");
    assert.ok(nonce);
    await lab.remove(...args, parent.id, parent.discordId);
    assert.equal(await submit(), false); // Permission denied, without a fallback write.
    assert.equal(requests.at(-1).method, "POST");
    assert.equal(current().failedNonce, nonce);
    assert.equal(saved.length, 0);
    assert.equal(await submit(), true);
    assert.equal(saved[0].parentDeleted, true);
    assert.equal(saved[0].replyTo, parent.id);
    assert.equal(current().text, "");
    assert.equal(current().failedNonce, undefined);
    update(changeDraft(current(), "Next", current().reply));
    assert.equal(await submit(), true);
    assert.equal(saved[1].id, next.intercord_id);

    const path = `/api/v10/channels/${wire.channel_id}/messages`;
    assert.deepEqual(requests.slice(4).map(r => [r.method, r.path]), [
        ["POST", path], ["DELETE", path + "/" + wire.id], ["POST", path], ["POST", path], ["POST", path]
    ]);
    for (const r of requests.slice(4)) assert.equal(r.headers.Authorization, "Bearer " + token);
    const posts = requests.filter(r => r.method === "POST").map(r => JSON.parse(r.body));
    const body = { content: "Reply", nonce, enforce_nonce: true, message_reference: reference };
    assert.deepEqual(posts.slice(0, 3), [body, body, body]);
    assert.ok(posts[3].nonce);
    assert.notEqual(posts[3].nonce, nonce);
    assert.deepEqual(posts[3], { content: "Next", nonce: posts[3].nonce, enforce_nonce: true });
});

test("only a negotiated Discord delete accepts an empty 204 response", async t => {
    const empty = { status: 204, chunks: [] };
    const requests = simulate(t, [
        ...opening(local), empty,
        reply(local), reply({ ...metadata, messageActions: { version: 1 } }),
        reply({ channels: [{ ...text, discordId: "21" }], members: [{ ...member, discordId: "22" }] }),
        reply([wire]), empty, empty
    ]);
    await lab.community(null, args[1]);
    await assert.rejects(lab.remove(...args, message.id), /204/);
    await lab.community(null, args[1]);
    const [target] = await lab.history(...args);
    await assert.rejects(lab.edit(...args, target.id, "new", target.discordId), /204/);
    assert.deepEqual(await lab.remove(...args, target.id, target.discordId), { id: message.id });
    const last = requests.at(-1);
    assert.equal(last.method, "DELETE");
    assert.equal(last.path, "/api/v10/channels/21/messages/" + wire.id);
    assert.equal(last.headers.Authorization, "Bearer " + token);
    assert.equal(last.body, undefined);
});

test("rejects invalid write targets, read-only channels and mismatched acknowledgements", async t => {
    const requests = simulate(t, [
        ...opening(local), reply(message), reply({ ...message, id: "other" }), reply({ id: "other" })
    ]);
    await lab.community(null, args[1]);
    const announcements = [...args.slice(0, -1), news.id];
    await assert.rejects(lab.edit(...announcements, message.id, "new"), /Read-only/);
    await assert.rejects(lab.remove(...announcements, message.id), /Read-only/);
    await assert.rejects(lab.edit(...args, message.id, " "), /content/);
    for (const target of [null, "", "a/b", "../other", "a?b", "x".repeat(129)]) {
        await assert.rejects(lab.edit(...args, target, "new"), /identifier/);
        await assert.rejects(lab.remove(...args, target), /identifier/);
        await assert.rejects(lab.send(...args, "new", "n", target), /identifier/);
        assert.throws(() => parseHistory([{ ...message, replyTo: target }], directory.members));
    }
    for (const editedAt of [null, 1, "", "2026-02-31T02:03:04Z"]) {
        assert.throws(() => parseHistory([{ ...message, editedAt }], directory.members));
    }
    assert.equal(requests.length, 3);
    await assert.rejects(lab.send(...args, message.content, "n", "other"), /acknowledgement/);
    await assert.rejects(lab.edit(...args, message.id, message.content), /acknowledgement/);
    await assert.rejects(lab.remove(...args, message.id), /acknowledgement/);
});

test("an advertised lab origin never enables a public site's lab route, or vice versa", async t => {
    const requests = simulate(t, [...opening(local), reply(example), ...opening(local)]);
    const publicSite = "games.example";
    assert.equal((await lab.community(null, publicSite)).canSend, false);
    await assert.rejects(lab.send(null, publicSite, local.origin, id, text.id, "hi", "n"), /Read-only/);
    await assert.rejects(lab.community(null, args[1]), /Unexpected lab origin/);
    await assert.rejects(invalid.community(null, args[1]), /Invalid lab route/);
    assert.equal((await readonly.community(null, args[1])).canSend, false);
    await assert.rejects(readonly.send(...args, "hi", "n"), /Read-only/);
    assert.equal(requests.length, 7);
    assert.ok(requests.every(r => r.headers.Authorization === undefined));
    assert.ok(requests.slice(0, 3).every(r => r.lookup && !r.ca && r.hostname !== route.ip));
});

test("refreshes expired discovery and stops before sending to a different community", async t => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const changed = { ...local, communities: { retro: "changed" } };
    const requests = simulate(t, [
        ...opening(local), ...opening(local), reply([]), reply(changed), reply({ ...metadata, id: "changed" })
    ]);
    await lab.community(null, args[1]);
    now += 300_000;
    assert.deepEqual(await lab.history(...args), []);
    now += 300_000;
    await assert.rejects(lab.send(...args, "hello", "nonce"), /identity changed/);
    await assert.rejects(lab.history(...args), /Unverified/);
    assert.equal(requests.length, 9);
    assert.ok(requests.every(r => r.method === "GET"));
});

test("preserves optional latest message IDs only when valid", () => {
    const channels = [{ ...text, latestMessageId: "guest-17" }, news];
    assert.deepEqual(parseChannels({ ...directory, channels }).channels, channels);
    for (const latestMessageId of [null, false, "", 3, "x".repeat(129), "../msg"]) {
        assert.throws(() => parseChannels({ ...directory, channels: [{ ...text, latestMessageId }] }));
    }
});

test("preserves a safe catalog revision and rejects regressions", () => {
    assert.equal(parseChannels({ ...directory, catalogRevision: 7 }).catalogRevision, 7);
    for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "7", null]) {
        assert.throws(() => parseChannels({ ...directory, catalogRevision: value }));
    }
});

test("bounds directory and message fields and discards unknown properties", () => {
    assert.deepEqual(parseChannels({ ...directory, channels: [{ ...text, extra: 1 }, news] }), directory);
    const voice = { ...text, id: "voice", type: "voice", canSend: false, canConnect: true, canSpeak: false };
    assert.deepEqual(parseChannels({ ...directory, channels: [text, news, voice] }).channels.at(-1), voice);
    for (const channel of [{ id: "../oops" }, { topic: "x".repeat(1025) }, { name: "a\u202Eb" }]) {
        assert.throws(() => parseChannels({ ...directory, channels: [{ ...text, ...channel }] }));
    }
    assert.throws(() => parseChannels({ ...directory, channels: [text, text] }));
    assert.throws(() => parseChannels({ ...directory, members: [{ ...member, color: "url(x)" }] }));
    assert.throws(() => parseChannels({ ...directory, members: [member, member] }));
    for (const value of [null, {}, [message, message], [{ ...message, authorId: "other" }],
        [{ ...message, createdAt: "2026-02-30T00:00:00Z" }], [{ ...message, content: " " }]]) {
        assert.throws(() => parseHistory(value, directory.members));
    }
    const page = Array.from({ length: 50 }, (_, i) => ({ ...message, id: String(i), createdAt: "2026-01-01T00:00:00Z" }));
    assert.deepEqual(parseHistory(page, directory.members), page);
    assert.throws(() => parseHistory([...page, message], directory.members));
    assert.equal(parseSend("🎮".repeat(2000), "n").content.length, 4000);
    for (const content of ["🎮".repeat(2001), "\ud800", "\0", [], null, "\t "]) {
        assert.throws(() => parseSend(content, "n"));
    }
});

test("unread notices wait together, and a host that was not asked cannot send any", async t => {
    let handlers;
    const open = follow => {
        const bridge = liveBridge((_query, callbacks) => {
            handlers = callbacks;
            return { close() {}, send() {} };
        }, follow);
        t.after(bridge.stop);
        handlers.message('{"op":"ready","epoch":"first","seq":0}');
        return bridge;
    };
    const say = (channel, number) => handlers.message(JSON.stringify({ op: "unread", channel, message: "msg-" + number }));
    const bridge = open({ unread: true });
    say("news", 4);
    say("general", 7);
    say("news", 5);
    assert.equal(await bridge.wait(), "refresh");
    assert.deepEqual(await bridge.wait(), { unread: [["news", "msg-5"], ["general", "msg-7"]] });
    const waiting = bridge.wait();
    say("news", 6);
    assert.deepEqual(await waiting, { unread: [["news", "msg-6"]] });
    for (let n = 0; n < 250; n++) say("c" + n, 1);
    assert.equal((await bridge.wait()).unread.length, 200);

    const older = open({ reads: true });
    assert.equal(await older.wait(), "refresh");
    const next = older.wait();
    say("news", 7);
    await setImmediate();
    assert.equal(await next, "offline");
});

test("an open forum is still read again while other channels are busy", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(Math, "random", () => 0);
    for (const frame of [number => ({ op: "unread", channel: "news", message: "msg-" + number }), () => ({ op: "reads" })]) {
        let handlers, idle = 0, number = 0;
        const bridge = liveBridge((_query, callbacks) => {
            handlers = callbacks;
            return { close() {}, send: text => { if (text === '{"op":"ping"}') queueMicrotask(() => handlers.message('{"op":"pong","epoch":"first","seq":0}')); } };
        }, { reads: true, unread: true });
        handlers.message('{"op":"ready","epoch":"first","seq":0}');
        assert.equal(await bridge.wait(), "refresh");
        void (async () => {
            for (let notice; notice !== "closed";) {
                notice = await bridge.wait();
                if (notice === "idle") idle++;
            }
        })();
        // One notice a second, for four times the shortest quiet wait.
        for (let second = 0; second < 64; second++) {
            t.mock.timers.tick(1000);
            await setImmediate();
            handlers.message(JSON.stringify(frame(++number)));
            await setImmediate();
        }
        bridge.stop();
        assert.equal(idle, 4);
    }
});
