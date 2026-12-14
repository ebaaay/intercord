import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { createChat } = await import("../plugin/chat.ts");
hooks.deregister();

const pin = "pinned.example";
const address = pin + "/games";
const operator = "operator.example";
const other = "other.example";
const general = { id: "general", discordId: "2001", name: "general", type: "text", category: "Games", topic: "" };
const lobby = { ...general, id: "lobby", discordId: "2002", name: "lobby" };
const guest = { id: "guest", discordId: "3001", name: "Guest", role: "Guest", color: "#123456" };
const directoryPath = "/v1/communities/main/channels";
const metadataPath = "/v1/communities/main";
const historyPath = channel => "/api/v10/channels/" + channel.discordId + "/messages?limit=50";
const directory = (...channels) => ({ channels, members: [guest] });
const args = (channel, host = operator) => [address, "https://" + host, "main", channel.id];
const live = (channel, host = operator) => ({ host, path: "/v1/channels/" + channel.id + "/live" });

const row = (id, discordId) => ({
    id: discordId, intercord_id: id, channel_id: general.discordId,
    author: { id: guest.discordId, username: guest.id, global_name: guest.name, discriminator: "0", avatar: null },
    flags: 0, mentions: [], mention_roles: [], attachments: [], embeds: [], mention_everyone: false,
    timestamp: "2026-01-01T00:00:00Z", edited_timestamp: null, content: id, type: 0
});

function fixture() {
    const requests = [];
    const replies = new Map();
    const key = (host, path) => host + path;
    function respond(host, path, doc) {
        const id = key(host, path);
        if (!replies.has(id)) replies.set(id, []);
        replies.get(id).push(doc);
    }
    function lookup(host, metadata = { id: "main", name: "Games", liveDelivery: { version: 1 }, messageActions: { version: 1 } }) {
        respond(pin, "/.well-known/communities", {
            version: 1, origin: "https://" + host, default: "games", communities: { games: "main" }
        });
        respond(host, metadataPath, metadata);
    }
    function pause(doc) {
        const started = Promise.withResolvers();
        const done = Promise.withResolvers();
        return {
            response() {
                started.resolve();
                return done.promise;
            },
            async waitFor(read) {
                await Promise.race([started.promise, read.then(() => assert.fail("Expected a pending request"))]);
            },
            finish: () => done.resolve(doc)
        };
    }
    const chat = createChat(canonical => {
        assert.equal(canonical, address);
        return {
            canSend: true,
            async request(host, path, _limit, write) {
                requests.push({ host, path, write });
                const queued = replies.get(key(host, path));
                if (queued?.length) {
                    const doc = queued.shift();
                    return typeof doc === "function" ? doc() : doc;
                }
                if (!write && [historyPath(general), historyPath(lobby)].includes(path)) return [];
                if (write?.method === "DELETE" && path.startsWith("/api/v10/channels/2001/messages/")) return;
                assert.fail("Unexpected request: " + host + path);
            }
        };
    });
    return { chat, requests, respond, lookup, pause };
}

for (const olderFirst of [true, false]) {
    test("concurrent directories keep the new channel when the " + (olderFirst ? "older" : "newer") + " response arrives first", async () => {
        const { chat, requests, respond, lookup, pause } = fixture();
        const older = pause(directory(general));
        const newer = pause(directory(general, lobby));
        lookup(operator);
        respond(operator, directoryPath, older.response);
        const first = chat.community("PINNED.example/games");
        await older.waitFor(first);
        lookup(operator);
        respond(operator, directoryPath, newer.response);
        const second = chat.community(address);
        await newer.waitFor(second);

        async function finishOld() {
            older.finish();
            assert.deepEqual((await first).channels.map(channel => channel.id), [general.id]);
        }
        if (olderFirst) {
            await finishOld();
            assert.deepEqual(chat.liveTarget(...args(general)), live(general));
        }
        newer.finish();
        assert.deepEqual((await second).channels.map(channel => channel.id), [general.id, lobby.id]);
        assert.deepEqual(await chat.history(...args(lobby)), []);
        if (!olderFirst) await finishOld();
        assert.deepEqual(chat.liveTarget(...args(lobby)), live(lobby));
        assert.deepEqual(await chat.history(...args(lobby)), []);
        assert.equal(requests.filter(request => request.path === historyPath(lobby)).length, 2);
    });
}

for (const method of ["discover", "community"]) {
    test("a late " + method + " lookup cannot invalidate a newer operator with overlapping IDs", async () => {
        const { chat, requests, respond, lookup, pause } = fixture();
        lookup(operator);
        respond(operator, directoryPath, directory(general));
        await chat.community(address);
        const old = pause({ id: "main", name: "Old Games", liveDelivery: { version: 1 }, messageActions: { version: 1 } });
        lookup(other, old.response);
        if (method === "community") respond(other, directoryPath, directory(general));
        const pending = chat[method](address);
        await old.waitFor(pending);

        const fresh = pause(directory(general));
        lookup(operator);
        respond(operator, directoryPath, fresh.response);
        const current = chat.community(address);
        await fresh.waitFor(current);
        // Cover both a newer directory already committed and one still being fetched.
        if (method === "community") {
            fresh.finish();
            await current;
        }
        old.finish();
        assert.equal((await pending).origin, "https://" + other);
        assert.deepEqual(chat.liveTarget(...args(general)), live(general));
        assert.deepEqual(await chat.history(...args(general)), []);
        if (method === "discover") {
            fresh.finish();
            await current;
        }
        assert.deepEqual(requests.filter(request => request.path.includes("/messages")).map(request => request.host), [operator]);
    });
}

test("a new operator lookup invalidates the cache even if an older directory arrives after it", async () => {
    const { chat, requests, respond, lookup, pause } = fixture();
    const old = pause(directory(general));
    lookup(operator);
    respond(operator, directoryPath, directory(general));
    await chat.community(address);
    lookup(operator);
    respond(operator, directoryPath, old.response);
    const pending = chat.community(address);
    await old.waitFor(pending);

    lookup(other);
    assert.equal((await chat.discover(address)).origin, "https://" + other);
    assert.throws(() => chat.liveTarget(...args(general)), /Unverified live channel/);
    old.finish();
    await pending;
    assert.throws(() => chat.liveTarget(...args(general)), /Unverified live channel/);
    await assert.rejects(chat.history(...args(general)), /Unverified community/);
    assert.ok(requests.every(request => !request.path.includes("/messages")));
});

test("a matching discovery does not replace a directory still being fetched", async () => {
    const { chat, respond, lookup, pause } = fixture();
    const channels = pause(directory(general));
    lookup(operator);
    respond(operator, directoryPath, channels.response);
    const pending = chat.community(address);
    await channels.waitFor(pending);
    lookup(operator);
    await chat.discover(address);
    channels.finish();
    await pending;
    assert.deepEqual(await chat.history(...args(general)), []);
    assert.deepEqual(chat.liveTarget(...args(general)), live(general));
});

test("a pin returning to its earlier operator still needs a fresh directory", async () => {
    const { chat, respond, lookup, pause } = fixture();
    const old = pause(directory(general));
    lookup(operator);
    respond(operator, directoryPath, old.response);
    const pending = chat.community(address);
    await old.waitFor(pending);
    for (const host of [other, operator]) {
        lookup(host);
        assert.equal((await chat.discover(address)).origin, "https://" + host);
    }
    old.finish();
    await pending;
    await assert.rejects(chat.history(...args(general)), /Unverified community/);
    assert.throws(() => chat.liveTarget(...args(general)), /Unverified live channel/);

    lookup(operator);
    respond(operator, directoryPath, directory(general));
    await chat.community(address);
    assert.deepEqual(await chat.history(...args(general)), []);
    assert.deepEqual(chat.liveTarget(...args(general)), live(general));
});

test("an expired history lookup must use the winning directory, not a removed channel", async t => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const { chat, requests, respond, lookup, pause } = fixture();
    lookup(operator);
    respond(operator, directoryPath, directory(general));
    await chat.community(address);
    now += 300_000;
    const old = pause(directory(general));
    lookup(operator);
    respond(operator, directoryPath, old.response);
    const pending = chat.history(...args(general));
    await old.waitFor(pending);

    lookup(operator);
    respond(operator, directoryPath, directory(lobby));
    await chat.community(address);
    old.finish();
    await assert.rejects(pending, /Unknown channel/);
    assert.ok(requests.every(request => !request.path.includes("/messages")));
    assert.deepEqual(await chat.history(...args(lobby)), []);
    assert.deepEqual(chat.liveTarget(...args(lobby)), live(lobby));
});

for (const method of ["history", "send"]) {
    test("an equivalent directory refresh keeps a pending " + method + " response targetable", async () => {
        const { chat, requests, respond, lookup, pause } = fixture();
        const delayedRow = row("delayed", "5001");
        const currentRow = row("current", "5002");
        const delayed = pause(method === "history" ? [delayedRow] : delayedRow);
        lookup(operator);
        respond(operator, directoryPath, directory(general));
        await chat.community(address);
        const path = historyPath(general);
        respond(operator, method === "history" ? path : path.split("?")[0], delayed.response);
        // The optional write exercises existing synthetic guest behaviour, never a live account.
        const pending = method === "history" ? chat.history(...args(general)) : chat.send(...args(general), "delayed", "nonce");
        await delayed.waitFor(pending);

        lookup(operator);
        respond(operator, directoryPath, directory(general));
        await chat.community(address);
        respond(operator, path, [currentRow]);
        await chat.history(...args(general));
        delayed.finish();
        const result = await pending;
        assert.equal((method === "history" ? result[0] : result).discordId, delayedRow.id);
        await chat.remove(...args(general), delayedRow.intercord_id, delayedRow.id);
        await chat.remove(...args(general), currentRow.intercord_id, currentRow.id);
        assert.deepEqual(requests.filter(request => request.write?.method === "DELETE").map(request => request.path),
            ["/api/v10/channels/2001/messages/5001", "/api/v10/channels/2001/messages/5002"]);
    });
}
