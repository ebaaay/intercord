import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import test from "node:test";
import { gzipSync } from "node:zlib";

import example from "../../protocol/examples/discovery.json" with { type: "json" };
import { connect, HostError, InvalidAnswerError, RateLimitedError, RefusedError, UnreachableError } from "../client.ts";

const id = example.communities.retro;
const wire = "18446744073709551615";
const paths = {
    discovery: "/.well-known/communities", community: `/v1/communities/${id}`, channels: `/v1/communities/${id}/channels`,
    v10: `/api/v10/channels/${wire}/messages`, v1: "/v1/channels/general/messages", old: "/v1/channels/old/messages"
};
const guest = { id: "guest", name: "Guest", discordId: "9007199254740993" };
const directory = {
    channels: [
        { id: "general", name: "general", category: "Community", topic: "Hi", type: "text", discordId: wire },
        { id: "old", name: "old", category: "Community", topic: "", type: "text" }
    ],
    members: [guest]
};
// Above 2^53, where numbers next to each other become the same.
const wireId = number => String(9_007_199_254_740_992n + BigInt(number));
const row = (number, more) => ({
    id: wireId(number), intercord_id: "m" + number, channel_id: wire, type: 0, content: "Message " + number,
    author: { id: guest.discordId, username: guest.id, global_name: guest.name, discriminator: "0", avatar: null },
    timestamp: "2026-01-01T00:00:00Z", edited_timestamp: null, ...more
});
const reference = (number, more) => ({ type: 19, message_reference: { channel_id: wire, message_id: wireId(number), intercord_id: "m" + number, ...more } });
const local = { id: "a", authorId: "guest", content: "Old", createdAt: "2026-01-01T00:00:00.123456Z" };

// Each path has a JSON answer or a function that answers itself.
async function serve(t, answers = {}) {
    const all = { [paths.discovery]: example, [paths.community]: { id, name: "Retro Games" }, [paths.channels]: directory, ...answers };
    const requests = [];
    const server = createServer((request, response) => {
        requests.push(request);
        const answer = all[request.url.split("?")[0]];
        if (typeof answer === "function") return answer(response, request);
        response.statusCode = answer === undefined ? 404 : 200;
        response.end(JSON.stringify(answer ?? { error: "Not Found" }));
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    return { origin: `http://127.0.0.1:${server.address().port}`, requests, urls: () => requests.map(request => request.url) };
}

const status = (code, body = {}, headers = {}) => response => response.writeHead(code, headers).end(JSON.stringify(body));
async function collect(messages) {
    const all = [];
    for await (const message of messages) all.push(message);
    return all;
}
async function open(host, channel, options) {
    const channels = await (await (await connect(host.origin, options)).community()).channels();
    host.requests.length = 0;
    return channels.find(item => item.id === channel);
}

test("reads discovery, a community, its channels and three pages of history", async t => {
    const rows = Array.from({ length: 120 }, (_, index) => row(120 - index));
    rows[0] = row(120, { ...reference(3), edited_timestamp: "2026-01-01T00:00:01.123Z", from_a_newer_host: 1 });
    rows[1] = row(119, { ...reference(2), referenced_message: null });
    const host = await serve(t, {
        [paths.discovery]: { ...example, communities: { ...example.communities, "old-name": id, other: "other_1" }, more: true },
        [paths.v10]: (response, { url }) => {
            const query = new URL(url, "http://x").searchParams;
            const before = query.get("before");
            const older = before ? rows.filter(item => BigInt(item.id) < BigInt(before)) : rows;
            response.end(JSON.stringify(older.slice(0, Number(query.get("limit")))));
        }
    });
    const connected = await connect(host.origin);
    assert.equal(connected.origin, host.origin);
    assert.deepEqual(connected.communities, [
        { id, slugs: ["retro", "old-name"], isDefault: true }, { id: "other_1", slugs: ["other"], isDefault: false }
    ]);
    await assert.rejects(connected.community("constructor"), RangeError);
    const community = await connected.community("old-name");
    assert.deepEqual([community.id, community.name], [id, "Retro Games"]);
    const [general] = await community.channels();
    const { messages, ...info } = general;
    assert.deepEqual(info, directory.channels[0]);

    host.requests.length = 0;
    const read = await collect(messages());
    assert.deepEqual(read.map(message => message.discordId), rows.map(item => item.id));
    const plain = { author: { id: "guest", name: "Guest" }, createdAt: "2026-01-01T00:00:00Z" };
    assert.deepEqual(read.slice(0, 3), [
        { ...plain, id: "m120", discordId: wireId(120), content: "Message 120", editedAt: "2026-01-01T00:00:01.123Z", replyTo: "m3" },
        { ...plain, id: "m119", discordId: wireId(119), content: "Message 119", replyTo: "m2", replyToDeleted: true },
        { ...plain, id: "m118", discordId: wireId(118), content: "Message 118" }
    ]);
    // The last page is short, and still only an empty one is the end.
    assert.deepEqual(host.urls(), ["", 71, 21, 1].map(last => `${paths.v10}?limit=50${last && "&before=" + wireId(last)}`));
    for (const { headers } of host.requests) {
        for (const name of ["cookie", "authorization", "referer", "origin"]) assert.equal(headers[name], undefined);
    }

    // A caller that stops early causes no further request.
    host.requests.length = 0;
    for await (const message of general.messages()) if (message.id === "m100") break;
    assert.equal(host.requests.length, 1);
});

test("a channel without a Discord ID uses v1, newest first", async t => {
    const rows = [local, { ...local, id: "b", authorId: "left", replyTo: "a", editedAt: "2026-01-01T00:00:02Z" }];
    const host = await serve(t, { [paths.old]: rows });
    const old = await open(host, "old");
    assert.deepEqual(await collect(old.messages()), [
        { id: "b", author: { id: "left" }, content: "Old", createdAt: local.createdAt, editedAt: "2026-01-01T00:00:02Z", replyTo: "a" },
        { id: "a", author: { id: "guest", name: "Guest" }, content: "Old", createdAt: local.createdAt }
    ]);
    assert.deepEqual(host.urls(), [paths.old]);
});

test("a failed v10 read never falls back to v1", async t => {
    for (const [answer, kind] of [
        [status(403), RefusedError], [status(404), RefusedError], [status(401), RefusedError], [status(400), RefusedError],
        [status(429), RateLimitedError], [status(503), UnreachableError], [{}, InvalidAnswerError]
    ]) {
        const host = await serve(t, { [paths.v10]: answer, [paths.v1]: [local] });
        const general = await open(host, "general");
        await assert.rejects(collect(general.messages()), kind);
        assert.deepEqual(host.urls(), [paths.v10 + "?limit=50"]);
    }
});

test("reads messages of a member whom the directory lists without a Discord-shaped ID", async t => {
    const read = async members => {
        const host = await serve(t, {
            [paths.channels]: { ...directory, members },
            [paths.v10]: (response, { url }) => response.end(JSON.stringify(url.includes("before") ? [] : [row(1)]))
        });
        return collect((await open(host, "general")).messages());
    };
    const listed = { id: "guest", name: "Guest" };
    const [message] = await read([listed, { id: "other", name: "Other" }]);
    assert.deepEqual(message.author, listed);
    // The ID that the message has belongs to somebody else in the directory.
    await assert.rejects(read([listed, { id: "other", name: "Other", discordId: guest.discordId }]), InvalidAnswerError);
    await assert.rejects(read([{ ...listed, discordId: "1" }]), InvalidAnswerError);
});

test("says how a host refused, and how long to wait", async t => {
    const refused = await serve(t, { [paths.community]: status(403, { error: "secret text" }) });
    await assert.rejects((await connect(refused.origin)).community(), error =>
        error instanceof RefusedError && error instanceof HostError && error.status === 403 && !error.message.includes("secret"));
    for (const [body, headers, wait] of [
        [{ retryAfterMs: 1500, reason: "burst" }, { "retry-after": "2" }, 1500],
        [{ message: "You are being rate limited.", retry_after: 0.25, global: false }, { "retry-after": "1" }, 250],
        [{}, { "retry-after": "3" }, 3000],
        [null, {}, undefined],
        [{ retryAfterMs: -1 }, {}, undefined],
        [{ retryAfterMs: "5" }, {}, undefined],
        [{ retry_after: 1e300 }, { "retry-after": "999999999" }, undefined],
        ["x".repeat(20_000), { "retry-after": "3" }, 3000]
    ]) {
        const host = await serve(t, { [paths.discovery]: status(429, body, headers) });
        await assert.rejects(connect(host.origin), error => {
            assert.ok(error instanceof RateLimitedError);
            assert.equal(error.retryAfterMs, wait);
            return true;
        });
    }
});

test("follows no redirect", async t => {
    const target = await serve(t);
    for (const code of [301, 302, 307, 308]) {
        const host = await serve(t, { [paths.discovery]: status(code, example, { location: target.origin + paths.discovery }) });
        await assert.rejects(connect(host.origin), InvalidAnswerError);
        // Nor one within the same host.
        const same = await serve(t, { [paths.community]: status(code, {}, { location: paths.discovery }) });
        await assert.rejects((await connect(same.origin)).community(), InvalidAnswerError);
        assert.equal(same.requests.length, 2);
    }
    assert.equal(target.requests.length, 0);
});

test("bounds the size of an answer, also of a packed or endless one", async t => {
    const large = JSON.stringify({ ...example, more: "x".repeat(16 * 1024) });
    const packed = gzipSync(large);
    assert.ok(packed.length < 1024);
    let closed;
    const ended = new Promise(resolve => { closed = resolve; });
    for (const answer of [
        response => response.end(large),
        response => response.writeHead(200, { "content-encoding": "gzip" }).end(packed),
        response => {
            const timer = setInterval(() => response.write(" ".repeat(4096)), 1);
            response.on("close", () => {
                clearInterval(timer);
                closed();
            });
        }
    ]) {
        const host = await serve(t, { [paths.discovery]: answer });
        await assert.rejects(connect(host.origin), error => error instanceof InvalidAnswerError && /exceeds 16 KiB/.test(error.message));
    }
    await ended;
    const history = await serve(t, { [paths.v10]: response => response.end(" ".repeat(1024 * 1024) + "[]") });
    await assert.rejects(collect((await open(history, "general")).messages()), /exceeds 1024 KiB/);
});

test("bounds the time of the whole answer and reports a lost connection", async t => {
    for (const answer of [
        () => {},
        // Each byte arrives in time, the whole answer never does.
        response => {
            const timer = setInterval(() => response.write(" "), 20);
            response.on("close", () => clearInterval(timer));
        }
    ]) {
        const host = await serve(t, { [paths.discovery]: answer });
        await assert.rejects(connect(host.origin, { timeoutMs: 200 }), UnreachableError);
    }
    const cut = await serve(t, { [paths.discovery]: response => {
        response.writeHead(200, { "content-length": "500" }).write("{");
        setTimeout(() => response.destroy(), 20);
    } });
    await assert.rejects(connect(cut.origin), UnreachableError);
    const gone = createServer().listen(0, "127.0.0.1");
    await once(gone, "listening");
    const { port } = gone.address();
    gone.close();
    await once(gone, "close");
    await assert.rejects(connect(`http://127.0.0.1:${port}`), UnreachableError);
});

test("accepts only origins that it may read, before any request", async t => {
    const asked = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
        asked.push([url, options]);
        const answer = url.endsWith("/communities") ? example : { id, name: "Retro Games" };
        return new Response(JSON.stringify(answer));
    });
    for (const address of [
        "games.example", "http://games.example", "ftp://games.example", "https://user:pass@games.example", "https://games.example/retro",
        "https://games.example?x", "https://games.example#x", "https://games.example:8443", "https://localhost", "https://192.0.2.1",
        "https://0x7f.1", "https://[::1]", "https://games.example.", "http://127.0.0.2", "http://localhost.example"
    ]) await assert.rejects(connect(address), TypeError, address);
    assert.equal(asked.length, 0);

    // Discovery may be a file on another domain than the gateway.
    const host = await connect("https://GAMES.example/");
    assert.equal(host.origin, example.origin);
    await host.community();
    assert.deepEqual(asked.map(([url]) => url), ["https://games.example" + paths.discovery, example.origin + paths.community]);
    for (const [, { cache, credentials, redirect, referrerPolicy }] of asked) {
        assert.deepEqual([cache, credentials, redirect, referrerPolicy], ["no-store", "omit", "manual", "no-referrer"]);
    }
});

test("rejects malformed discovery, communities and directories", async t => {
    const [general, old] = directory.channels;
    const withChannel = more => ({ ...directory, channels: [{ ...general, ...more }] });
    const cases = {
        discovery: [
            [], null, { ...example, version: 2 }, { ...example, version: "1" }, { ...example, default: "missing" }, { ...example, default: "constructor" },
            { ...example, communities: [] }, { ...example, communities: { retro: 5 } }, { ...example, communities: { retro: "../x" } },
            { ...example, communities: { ...example.communities, "Not a slug": id } },
            ...["http://chat.host.example", "https://192.0.2.1", "https://chat.host.example/", "https://CHAT.host.example", "https://chat.host.example:444",
                "https://a@chat.host.example", "http://127.0.0.1", "", 5].map(origin => ({ ...example, origin }))
        ],
        community: [[], { id: "another", name: "Retro Games" }, { name: "Retro Games" }, { id, name: "" }, { id, name: 5 },
            { id, name: "x".repeat(101) }, { id, name: "a\u202eb" }],
        channels: [
            [], { channels: [] }, { ...directory, channels: {} }, { ...directory, channels: [general, { ...old, id: general.id }] },
            { ...directory, channels: [general, { ...old, discordId: wire }] }, { ...directory, members: [{ ...guest, discordId: wire }] },
            { ...directory, members: [guest, { ...guest, discordId: "1" }] }, { ...directory, channels: Array(201).fill(general) },
            // A bad ID must not turn a v10 channel into a v1 channel.
            ...[Number(wire), 5, null, "", "0", "01", "18446744073709551616", "1&after=2"].map(discordId => withChannel({ discordId })),
            withChannel({ id: "../general" }), withChannel({ name: "a\nb" }), withChannel({ type: 0 }), withChannel({ topic: "x".repeat(1025) })
        ]
    };
    for (const [name, documents] of Object.entries(cases)) for (const document of documents) {
        const host = await serve(t, { [paths[name]]: status(200, document) });
        await assert.rejects(async () => (await (await connect(host.origin)).community()).channels(), InvalidAnswerError, JSON.stringify(document).slice(0, 300));
        assert.equal(host.urls().at(-1), paths[name]);
    }
    for (const body of ["", "{", "<html>", Buffer.from([0x22, 0xff, 0x22])]) {
        const host = await serve(t, { [paths.discovery]: response => response.end(body) });
        await assert.rejects(connect(host.origin), InvalidAnswerError);
    }
    // A type from a newer host does not hide the other channels.
    const newer = await serve(t, { [paths.channels]: { ...directory, channels: [{ id: "s", name: "s", type: "stage", more: {} }, general] } });
    assert.equal((await open(newer, "s")).type, "stage");
});

test("rejects malformed, foreign and repeated messages", async t => {
    const author = more => ({ author: { ...row(1).author, ...more } });
    const pages = [
        {}, Array.from({ length: 51 }, (_, index) => row(60 - index)), [row(1), row(2)], [row(1), row(1)], [row(2), row(1, { intercord_id: "m2" })],
        ...[{ channel_id: "5" }, { channel_id: Number(wire) }, { id: 5 }, { id: Number(wireId(1)) }, { intercord_id: undefined }, { content: null },
            { content: "x".repeat(2001) }, { content: "a\0b" }, { timestamp: "yesterday" }, { timestamp: "2026-13-01T00:00:00Z" }, { edited_timestamp: 5 },
            { author: null }, author({ id: 5 }), author({ id: "5" }), author({ username: "mina" }), author({ global_name: "a\u202eb" }),
            { type: 19 }, { type: undefined }, { ...reference(0), type: "19" }, { ...reference(0), type: undefined },
            { ...reference(0), referenced_message: 5 }, reference(0, { intercord_id: "m1" }), { timestamp: "2026-02-30T00:00:00Z" }, reference(1), reference(2), reference(0, { channel_id: "5" }), reference(0, { intercord_id: 5 })
        ].map(more => [row(1, more)]),
        // The two IDs of the parent name different messages of the page, or only one of them does.
        ...[{ message_id: wireId(2), intercord_id: "m1" }, { message_id: wireId(2), intercord_id: "m9" }, { message_id: wireId(0), intercord_id: "m2" }]
            .map(parent => [row(3, reference(0, parent)), row(2), row(1)])
    ];
    for (const page of pages) {
        // The end of the history follows, so only the page itself can be the reason.
        const host = await serve(t, { [paths.v10]: (response, { url }) => response.end(JSON.stringify(url.includes("before") ? [] : page)) });
        await assert.rejects(collect((await open(host, "general")).messages()), InvalidAnswerError, JSON.stringify(page).slice(0, 300));
    }
    // A host that sends the same page again would never come to an end.
    const loop = await serve(t, { [paths.v10]: [row(2), row(1)] });
    const messages = (await open(loop, "general")).messages();
    assert.deepEqual([(await messages.next()).value.id, (await messages.next()).value.id], ["m2", "m1"]);
    await assert.rejects(messages.next(), InvalidAnswerError);
    assert.equal(loop.requests.length, 2);

    for (const page of [{}, [local, local], Array(51).fill(local), [{ ...local, id: 1 }], [{ ...local, authorId: null }], [{ ...local, createdAt: 0 }]]) {
        const host = await serve(t, { [paths.old]: page });
        await assert.rejects(collect((await open(host, "old")).messages()), InvalidAnswerError);
    }
    // The longest message counts characters, not UTF-16 units. Its author joined after the directory was read.
    const long = row(1, { type: 7, content: "🎮".repeat(1999) + "\n", ...author({ id: "77", username: "new", global_name: "New" }) });
    const host = await serve(t, { [paths.v10]: (response, { url }) => response.end(JSON.stringify(url.includes("before") ? [] : [long])) });
    const [message] = await collect((await open(host, "general")).messages());
    assert.deepEqual([message.content, message.author], [long.content, { id: "new", name: "New" }]);
});

test("the example in the README works", async t => {
    const host = await serve(t, { [paths.v10]: (response, { url }) => response.end(JSON.stringify(url.includes("before") ? [] : [row(1)])) });
    const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
    const [, statement, code] = /```js\n(import .* from "@intercord\/client";)\n([^]*?)```/.exec(readme);
    assert.equal(statement, 'import { connect, RateLimitedError } from "@intercord/client";');
    assert.ok(code.includes('"https://games.example"'));
    const lines = [];
    const AsyncFunction = (async () => {}).constructor;
    await new AsyncFunction("connect", "RateLimitedError", "console", code.replace("https://games.example", host.origin))(
        connect, RateLimitedError, { log: (...line) => lines.push(line) });
    assert.deepEqual(lines, [
        [host.origin, [{ id, slugs: ["retro"], isDefault: true }]], ["2026-01-01T00:00:00Z", "Guest", "Message 1"]
    ]);
});
