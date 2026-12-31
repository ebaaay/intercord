import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import https from "node:https";
import { registerHooks } from "node:module";
import { Readable } from "node:stream";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

const hooks = registerHooks({
    resolve: (specifier, context, next) =>
        next(context.parentURL?.includes("/vencord/plugin/") && /^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context)
});
const { MAX_ICON_BYTES, createIconCache } = await import("../plugin/communityIconCache.ts");
const { checkedIcon } = await import("../plugin/nativeCommunityIcon.ts");
const { communityIcon } = await import("../plugin/native.ts");
const { resolveCommunity } = await import("../plugin/discover.ts");
hooks.deregister();

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQSPkAAAI0AX0gepOJAAAAAElFTkSuQmCC", "base64");
const digest = bytes => createHash("sha256").update(bytes).digest("hex").slice(0, 32);
const hash = digest(png);
const value = { type: "image/png", data: png.toString("base64") };
const address = "one.example/retro", origin = "https://operator.example";
const server = { origin, id: "retro", communityIcon: { version: 1, hash, change: false } };
const source = "data:image/png;base64," + value.data;
const response = (bytes, { statusCode = 200, type = "image/png", length } = {}) =>
    Object.assign(Readable.from([bytes]), { statusCode, headers: { "content-type": type, "content-length": length } });

test("native icon GET is pinned to the operator and sends no credentials or referrer", async t => {
    const get = t.mock.method(https, "get", (options, reply) => {
        assert.equal(options.hostname, "operator.example");
        assert.equal(options.path, "/v1/communities/retro/icon/" + hash);
        assert.equal(options.agent, false);
        assert.equal(options.rejectUnauthorized, true);
        assert.equal(typeof options.lookup, "function");
        assert.deepEqual(options.headers, undefined);
        reply(response(png));
        return new EventEmitter();
    });
    assert.deepEqual(await communityIcon({}, address, origin, "retro", hash), value);
    await assert.rejects(communityIcon({}, address, origin + "/wrong", "retro", hash));
    await assert.rejects(communityIcon({}, address, origin, "../retro", hash));
    await assert.rejects(communityIcon({}, address, origin, "retro", hash.slice(1)));
    assert.equal(get.mock.callCount(), 1);
});

test("a host that never answers gives up its place when the time limit ends", async t => {
    const limit = new AbortController();
    const timeout = t.mock.method(AbortSignal, "timeout", () => limit.signal);
    t.mock.method(https, "get", ({ signal }) => {
        const request = new EventEmitter();
        signal?.addEventListener("abort", () => request.emit("error", signal.reason));
        return request;
    });
    let result = "waiting";
    communityIcon({}, address, origin, "retro", hash).then(() => { result = "loaded"; }, () => { result = "refused"; });
    await setImmediate();
    assert.equal(result, "waiting");
    limit.abort(new Error("Too slow"));
    await setImmediate();
    assert.equal(result, "refused");
    assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[5000]]);
});

test("native reader rejects redirects, wrong hashes, types, dimensions and oversized streams", async () => {
    const wide = Buffer.from(png);
    wide.writeUInt32BE(513, 16);
    const animated = Buffer.concat([png.subarray(0, 33), Buffer.from("000000006163544c00000000", "hex"), png.subarray(33)]);
    for (const [bytes, headers, expected, error] of [
        [png, { statusCode: 302 }, hash, /response/],
        [png, { statusCode: 429 }, hash, /response/],
        [png, { statusCode: 503 }, hash, /response/],
        [png, { length: MAX_ICON_BYTES + 1 }, hash, /response/],
        [png, {}, "0".repeat(32), /hash/],
        [png, { type: "image/jpeg" }, hash, /preview/],
        [png, { type: "image/svg+xml" }, hash, /response/],
        [Buffer.from("<svg/>"), {}, digest(Buffer.from("<svg/>")), /preview/],
        [wide, {}, digest(wide), /large/],
        [animated, {}, digest(animated), /preview/],
        [Buffer.alloc(MAX_ICON_BYTES + 1), {}, hash, /large/]
    ]) await assert.rejects(checkedIcon(response(bytes, headers), expected), error);
    assert.equal(await checkedIcon(response(png, { statusCode: 404 }), hash), "missing");
});

test("discovery preserves the versioned hash and legacy URLs never become icon targets", async () => {
    const get = communityIcon => resolveCommunity(address, (_host, path) => Promise.resolve(path.startsWith("/.well-known") ?
        { version: 1, origin, default: "retro", communities: { retro: "retro" } } :
        { id: "retro", name: "Retro", branding: { version: 1, icon: "https://tracker.example/foo.png" }, communityIcon }));
    assert.deepEqual((await get(server.communityIcon)).communityIcon, server.communityIcon);
    for (const metadata of [undefined, { ...server.communityIcon, hash: "a_" + hash }, { ...server.communityIcon, version: 2 }]) {
        assert.equal((await get(metadata)).communityIcon, undefined);
    }
});

const storage = () => {
    const rows = new Map();
    return { rows, get: async key => rows.get(key), set: async (key, image) => rows.set(key, image),
        del: async key => { rows.delete(key); }, keys: async () => [...rows.keys()] };
};
const offline = async () => { throw new Error("offline"); };
const second = "b".repeat(32), third = "c".repeat(32);
const withHash = value => ({ ...server, communityIcon: { version: 1, hash: value, change: false } });
const picture = letter => ({ type: "image/png", data: letter.repeat(4) });
const shown = letter => "data:image/png;base64," + letter.repeat(4);

// The clock stands still until the test moves it. `random` is what every wait draws.
function clock(t, random = 0) {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    t.mock.method(Math, "random", () => random);
    return async ms => { t.mock.timers.tick(ms); await setImmediate(); };
}

test("an unchanged hash loads once across listeners and restarts, with account and host isolation", async () => {
    const store = storage(), calls = [];
    const load = async (...args) => { calls.push(args); return value; };
    const cache = createIconCache(store, load, offline);
    await Promise.all([cache.update("1", address, server), cache.update("1", address, server)]);
    assert.equal(cache.source("1", address), source);
    assert.equal(cache.source("2", address), undefined);
    assert.equal(cache.source("1", address, { ...server, id: "other" }), undefined);
    assert.equal(cache.source("1", "another.example"), undefined);
    const restarted = createIconCache(store, load, offline);
    await restarted.update("1", address);
    await restarted.update("1", address, server);
    assert.equal(restarted.source("1", address), source);
    assert.deepEqual(calls, [[address, origin, "retro", hash]]);
    await restarted.update("1", address, { ...server, communityIcon: undefined });
    assert.equal(restarted.source("1", address), undefined);
    assert.equal(store.rows.size, 0);
});

test("a replaced origin or a departure drops pending results, and a failed load is not repeated at once", async t => {
    clock(t);
    const store = storage(), calls = [], writes = [];
    const set = store.set;
    store.set = (...args) => { writes.push(args); return set(...args); };
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const cache = createIconCache(store, async (_address, host) => {
        calls.push(host);
        if (host !== origin) throw new Error("offline");
        started.resolve();
        return release.promise;
    }, offline);
    const loading = cache.update("1", address, server);
    await started.promise;
    const moved = { ...server, origin: "https://other.example" };
    const next = cache.update("1", address, moved);
    await setImmediate();
    assert.deepEqual(calls, [origin]);
    release.resolve(value);
    await Promise.all([loading, next, cache.update("1", address, moved)]);
    assert.deepEqual(calls, [origin, moved.origin]);
    assert.deepEqual(writes, []);
    assert.equal(cache.source("1", address), undefined);
    const pending = cache.update("1", address, server);
    await cache.forget(address, "1");
    await pending;
    assert.equal(store.rows.size, 0);
});

test("a failed load is tried three more times, later each time, and never by drawing", async t => {
    const pass = clock(t, 0.5);
    let calls = 0;
    const cache = createIconCache(storage(), async () => { calls++; throw new Error("503"); }, offline);
    await cache.update("1", address, server);
    for (const [wait, expected] of [[7_499, 1], [1, 2], [44_999, 2], [1, 3], [179_999, 3], [1, 4], [10_000_000, 4]]) {
        await pass(wait);
        cache.update("1", address);
        await setImmediate();
        assert.equal(calls, expected);
    }
});

test("after a failure the community asks again when it is opened, at most every 30 seconds", async t => {
    const pass = clock(t, 0.9);
    let calls = 0, up = false;
    const cache = createIconCache(storage(), async () => { calls++; return up ? value : undefined; }, offline);
    await cache.update("1", address, server);
    await pass(9_500);
    assert.equal(calls, 2);
    await pass(29_999);
    await cache.update("1", address, server);
    assert.equal(calls, 2);
    await pass(1);
    up = true;
    await Promise.all([cache.update("1", address, server), cache.update("1", address, server)]);
    assert.equal(calls, 3);
    assert.equal(cache.source("1", address), source);
    await pass(10_000_000);
    await cache.update("1", address, server);
    assert.equal(calls, 3, "a loaded picture ends the timer");
});

test("forgetting a community or a newer hash ends the waiting try", async t => {
    const pass = clock(t);
    const calls = [];
    const cache = createIconCache(storage(), async (_address, _origin, _id, wanted) => { calls.push(wanted); return undefined; }, offline);
    await cache.update("1", address, server);
    await cache.forget(address, "1");
    await pass(10_000_000);
    assert.deepEqual(calls, [hash]);
    await cache.update("1", address, server);
    await cache.update("1", address, withHash(null));
    await pass(10_000_000);
    assert.deepEqual(calls, [hash, hash]);
});

test("a try that still waits for its turn asks nothing once the community is forgotten", async t => {
    const pass = clock(t);
    const release = Promise.withResolvers(), calls = [];
    const cache = createIconCache(storage(), async place => {
        calls.push(place);
        return place === "slow.example" ? release.promise : undefined;
    }, offline);
    await cache.update("1", address, server);
    const slow = cache.update("1", "slow.example", server);
    await setImmediate();
    await pass(5_000);
    const forgotten = cache.forget(address, "1");
    release.resolve(value);
    await Promise.all([slow, forgotten]);
    await setImmediate();
    assert.deepEqual(calls, [address, "slow.example"]);
});

test("another account, a logout or switching the plugin off ends every try and wait", async t => {
    const pass = clock(t, 0.5);
    const calls = [], store = storage();
    let up = true;
    const cache = createIconCache(store, async (place, _origin, _id, wanted) => { calls.push([place, wanted]); return up ? picture("A") : undefined; }, offline);
    await cache.update("1", address, server);
    await cache.update("2", "two.example", server);
    await cache.update("22", "third.example", server);
    up = false;
    await cache.update("1", "failed.example", server);
    // One waits its random moment, one for its next try, and one stays.
    await cache.update("1", address, withHash(second));
    await cache.update("2", "two.example", withHash(second));
    calls.length = 0;
    // An account whose ID only begins the same is another one.
    await cache.update("22", "third.example", withHash(second));
    calls.length = 0;
    cache.keepOnly("2");
    await pass(4_000);
    assert.deepEqual(calls, [["two.example", second]]);
    cache.keepOnly();
    await pass(10_000_000);
    assert.equal(calls.length, 1);
    // Back again: the stored picture at once, then the newer one.
    up = true;
    await cache.update("1", address, withHash(second));
    assert.deepEqual(calls.at(-1), [address, second]);
    assert.equal(cache.loaded("1", address), second);
});

test("the old picture stays on screen and on disk until the new one is there", async t => {
    const pass = clock(t, 0.5);
    const store = storage(), seen = [];
    let up = true;
    const cache = createIconCache(store, async (_address, _origin, _id, wanted) => up ? picture(wanted === hash ? "A" : "B") : undefined, offline);
    cache.subscribe(() => seen.push(cache.source("1", address)));
    await cache.update("1", address, server);
    up = false;
    seen.length = 0;
    await cache.update("1", address, withHash(second));
    await pass(2_000);
    const row = () => [...store.rows.values()].map(image => image.hash);
    assert.deepEqual(row(), [hash]);
    // A restart in between shows the old picture too.
    const restarted = createIconCache(store, offline, offline);
    await restarted.update("1", address, withHash(second));
    assert.equal(restarted.source("1", address, server), shown("A"));
    up = true;
    await pass(7_500);
    assert.equal(cache.source("1", address), shown("B"));
    assert.deepEqual([...new Set(seen)], [shown("A"), shown("B")]);
    assert.deepEqual(row(), [second]);
    // Removed, or another community at this address: gone at once.
    await cache.update("1", address, withHash(null));
    assert.equal(cache.source("1", address), undefined);
    assert.deepEqual(row(), []);
    await cache.update("1", address, withHash(second));
    await pass(2_000);
    assert.equal(cache.source("1", address), shown("B"));
    up = false;
    const moved = cache.update("1", address, { ...withHash(second), id: "other" });
    assert.equal(cache.source("1", address), undefined);
    await moved;
    assert.deepEqual(row(), []);
});

test("a change in an open community loads within four seconds at random, a first opening at once", async t => {
    const pass = clock(t, 0.75);
    const calls = [];
    const cache = createIconCache(storage(), async (_address, _origin, _id, wanted) => { calls.push(wanted); return picture("A"); }, offline);
    await cache.update("1", address, server);
    assert.deepEqual(calls, [hash]);
    await cache.update("1", address, withHash(second));
    await pass(2_000);
    // Only the newest of several changes is loaded.
    await cache.update("1", address, withHash(third));
    await pass(2_999);
    assert.deepEqual(calls, [hash]);
    await pass(1);
    assert.deepEqual(calls, [hash, third]);
});

test("a picture that this member waits for skips the random wait, before and after the notice", async t => {
    clock(t, 0.75);
    const calls = [];
    const cache = createIconCache(storage(), async (_address, _origin, _id, wanted) => { calls.push(wanted); return picture("A"); }, offline);
    await cache.update("1", address, server);
    assert.equal(cache.loaded("1", address), hash);
    // The answer to the save came first, then the directory.
    cache.loadNow(second);
    await cache.update("1", address, withHash(second));
    assert.deepEqual(calls, [hash, second]);
    // The directory came first, and its wait has begun.
    await cache.update("1", address, withHash(third));
    assert.deepEqual([calls.length, cache.loaded("1", address)], [2, second]);
    cache.loadNow(third);
    await setImmediate();
    assert.deepEqual(calls, [hash, second, third]);
    assert.equal(cache.loaded("1", address), third);
    // Nothing is loaded twice.
    cache.loadNow(third);
    await setImmediate();
    assert.equal(calls.length, 3);
});

test("after a 404 the metadata is read again", async t => {
    const pass = clock(t);
    const store = storage(), calls = [], reads = [];
    let now = withHash(second);
    const cache = createIconCache(store, async (_address, _origin, _id, wanted) => {
        calls.push(wanted);
        return wanted === now.communityIcon.hash && wanted !== third ? picture("B") : "missing";
    }, async place => { reads.push(place); return now; });
    await cache.update("1", address, server);
    assert.deepEqual([calls, reads], [[hash, second], [address]]);
    assert.equal(cache.source("1", address), shown("B"));

    // The picture was removed meanwhile.
    now = withHash(null);
    await cache.update("1", address, withHash("d".repeat(32)));
    await pass(0);
    assert.equal(cache.source("1", address), undefined);
    assert.equal(store.rows.size, 0);
    await pass(10_000_000);
    assert.equal(reads.length, 2);

    // Still announced, or another community answers: an ordinary failure.
    for (const answer of [withHash(third), { ...withHash(second), origin: "https://other.example" }]) {
        now = answer;
        calls.length = 0;
        await cache.forget(address);
        await cache.update("1", address, withHash(third));
        assert.deepEqual(calls, [third]);
        await pass(5_000);
        assert.deepEqual(calls, [third, third]);
    }
});

test("removing a shortcut deletes the stored pictures of every account, and leaving only one", async () => {
    const store = storage(), cache = createIconCache(store, async () => value, offline);
    for (const account of ["1", "2"]) await cache.update(account, address, server);
    await cache.update("1", "one.example", server);
    assert.equal(store.rows.size, 3);
    await cache.forget(address, "1");
    assert.deepEqual([cache.source("1", address), cache.source("2", address), store.rows.size], [undefined, source, 2]);
    await cache.update("1", address, server);
    await cache.forget(address);
    const restarted = createIconCache(store, offline, offline);
    for (const account of ["1", "2"]) {
        await restarted.update(account, address);
        assert.equal(cache.source(account, address) ?? restarted.source(account, address), undefined);
    }
    assert.equal(cache.source("1", "one.example"), source);
    assert.equal(store.rows.size, 1);
});

test("a stored picture of another type is not shown", async () => {
    const store = storage();
    const cache = createIconCache(store, async () => value, offline);
    await cache.update("1", address, server);
    const [[key, row]] = store.rows;
    store.rows.set(key, { ...row, type: "image/svg+xml" });
    const restarted = createIconCache(store, offline, offline);
    await restarted.update("1", address);
    assert.equal(restarted.source("1", address), undefined);
    assert.equal(store.rows.size, 0);
});

test("a picture that is put back after a 404 told of a later one is shown again", async t => {
    const pass = clock(t);
    const { createDirectoryRefresh } = await import("../plugin/directoryRefresh.ts");
    const letters = new Map([[hash, "A"], [second, "B"], [third, "C"]]);
    let now = withHash(hash);
    const cache = createIconCache(storage(), async (_address, _origin, _id, wanted) =>
        wanted === now.communityIcon.hash ? picture(letters.get(wanted)) : "missing", async () => now);
    await cache.update("1", address, now);
    // The directory says B, but C has replaced it when the client asks for B.
    now = withHash(third);
    const directory = { ...withHash(second), channels: [] };
    await cache.update("1", address, directory);
    await pass(4_000);
    assert.equal(cache.source("1", address), shown("C"));
    // B is put back, so the next directory is the same as the one before.
    now = withHash(second);
    const { refresh } = createDirectoryRefresh(directory, async () => structuredClone(directory), () => assert.fail("Nothing changed"),
        () => false, { current: undefined }, () => directory, same => { cache.update("1", address, same, false); });
    await refresh();
    await setImmediate();
    await pass(4_000);
    assert.equal(cache.source("1", address), shown("B"));
});

test("a directory that has not changed starts no more tries for a picture that always fails", async t => {
    const pass = clock(t);
    let asked = 0;
    const cache = createIconCache(storage(), async () => { asked++; return undefined; }, async () => withHash(hash));
    await cache.update("1", address, withHash(hash));
    for (let minute = 0; minute < 60; minute++) {
        await pass(60_000);
        await cache.update("1", address, withHash(hash), false);
    }
    assert.equal(asked, 4);
    // Opening the community is a reason.
    await cache.update("1", address, withHash(hash));
    assert.equal(asked, 5);
});
