import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

// Stand in for the two Vencord modules when exercising the tracker in Node.
const modules = {
    "@api/DataStore": `
        const data = new Map();
        export const failures = new Set();
        export const rejectWrites = new Map();
        export const pendingUpdates = new Map();
        export const updates = [];
        export const reads = [];
        export const writes = [];
        export async function get(key) {
            reads.push(key);
            if (failures.has(key)) throw new Error("Storage unavailable");
            return structuredClone(data.get(key));
        }
        export async function update(key, updater) {
            updates.push(key);
            if (pendingUpdates.has(key)) await pendingUpdates.get(key);
            return set(key, updater(structuredClone(data.get(key))));
        }
        export async function set(key, value) {
            writes.push(key);
            if (rejectWrites.has(key)) {
                await rejectWrites.get(key);
                throw new Error("Save failed");
            }
            data.set(key, structuredClone(value));
        }
    `,
    "@webpack/common": `
        export let useEffect, useLayoutEffect, useMemo, useState;
        export function install(mock) {
            ({ useEffect, useLayoutEffect, useMemo, useState } = mock);
        }
    `
};
const hooks = registerHooks({
    resolve(name, context, next) {
        return next(Object.hasOwn(modules, name) ? "data:text/javascript," + encodeURIComponent(modules[name]) : name, context);
    }
});
const { createReadTracker, observeReadTail, trackLastChannel, useReadState } = await import("../plugin/readState.ts");
const store = await import("@api/DataStore");
const { install } = await import("@webpack/common");
hooks.deregister();

const channels = [
    { id: "general", latestMessageId: "m1" },
    { id: "news", latestMessageId: "n1" },
    { id: "empty" }
];

const advancedPage = [{ id: "m1" }, { id: "m2" }];

test("tracks latest history, muted channels and visibility across visits", async () => {
    const room = createReadTracker(channels);
    let renders = 0;
    const close = room.subscribe("account-a", () => renders++);
    await setImmediate();
    const initial = room.snapshot();
    assert.deepEqual([...initial.unread], ["general", "news"]);
    initial.markRead("general", "m2", advancedPage);
    assert.deepEqual([...room.snapshot().unread], ["news"]);
    const previous = renders;
    initial.markRead("general", "m2", advancedPage);
    assert.equal(renders, previous);
    initial.togglePin("news");
    initial.togglePin("other");
    assert.equal(initial.pinned.size, 0);
    initial.toggleMute("news");
    initial.toggleHide();
    initial.markAll();
    assert.equal(room.snapshot().unread.size, 0);
    close();

    const updated = [{ id: "general", latestMessageId: "m2" }, { id: "news", latestMessageId: "n2" }];
    const reopened = createReadTracker(updated);
    reopened.subscribe("account-a", () => {});
    const other = createReadTracker(updated);
    other.subscribe("account-b", () => {});
    await setImmediate();
    assert.deepEqual([...reopened.snapshot().unread], ["news"]);
    assert.deepEqual([...reopened.snapshot().muted], ["news"]);
    assert.equal(reopened.snapshot().hideMuted, true);
    assert.deepEqual([...other.snapshot().unread], ["general", "news"]);
    assert.deepEqual([...reopened.snapshot().pinned], ["news"]);
    assert.equal(other.snapshot().pinned.size, 0);
    reopened.snapshot().togglePin("news");
    assert.equal(reopened.snapshot().pinned.size, 0);
    assert.equal(other.snapshot().muted.size, 0);
    assert.equal(other.snapshot().hideMuted, false);
});

test("preserves actions racing the initial read and ignores closed sessions", async () => {
    const room = createReadTracker(channels);
    room.subscribe("account-c", () => {});
    room.snapshot().toggleMute("news");
    await setImmediate();
    const reopened = createReadTracker(channels);
    reopened.subscribe("account-c", () => {});
    reopened.snapshot().markRead("general", "m1");
    const stale = createReadTracker(channels);
    const close = stale.subscribe("account-c", () => assert.fail("stale session updated"));
    stale.snapshot().toggleHide();
    close();
    await setImmediate();
    assert.deepEqual([...reopened.snapshot().unread], ["news"]);
    assert.deepEqual([...reopened.snapshot().muted], ["news"]);
    assert.equal(reopened.snapshot().hideMuted, false);
});

test("failed hydration never writes defaults; recovery merges early actions with existing preferences", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const key = "recover";
    await store.set(key, {
        pinned: new Set(["news"]), muted: new Set(["news"]), hideMuted: true, seen: new Map([["news", "n1"]])
    });
    const writes = store.writes.length;
    store.failures.add(key);
    const room = createReadTracker(channels);
    const close = room.subscribe(key, () => {});
    await setImmediate();
    room.snapshot().markRead("general", "m2", advancedPage);
    room.snapshot().togglePin("general");
    assert.equal(store.writes.length, writes);
    store.failures.delete(key);
    t.mock.timers.tick(1000);
    await setImmediate();
    assert.deepEqual(await store.get(key), {
        pinned: new Set(["news", "general"]), muted: new Set(["news"]), hideMuted: true,
        seen: new Map([["news", "n1"], ["general", "m2"]])
    });
    close();
});

test("a last-channel read failure opens a fallback but never saves it or changes the selection later", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const choose of [false, true]) {
        const key = "last-channel-" + choose;
        await store.set(key, "saved");
        store.failures.add(key);
        const opened = [];
        const tracker = trackLastChannel(key, id => opened.push(id ?? "general"));
        await setImmediate();
        if (choose) {
            tracker.choose("news");
            tracker.choose("arcade");
        }
        store.failures.delete(key);
        assert.equal(await store.get(key), "saved");
        t.mock.timers.tick(1000);
        await setImmediate();
        assert.deepEqual(opened, ["general"]);
        assert.equal(await store.get(key), choose ? "arcade" : "saved");
        tracker.stop();
    }
});

test("permanent storage failure and cleanup leave both preference keys untouched", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const writes = store.writes.length;
    store.failures.add("offline");
    store.failures.add("last-offline");
    const room = createReadTracker(channels);
    const close = room.subscribe("offline", () => assert.fail("unexpected hydration"));
    const last = trackLastChannel("last-offline", () => {});
    room.snapshot().toggleMute("news");
    last.choose("news");
    await setImmediate();
    for (const delay of [1000, 2000, 4000]) {
        t.mock.timers.tick(delay);
        await setImmediate();
        assert.equal(store.writes.length, writes);
    }
    close();
    last.stop();
    store.failures.clear();
    t.mock.timers.tick(60_000);
    await setImmediate();
    assert.equal(store.writes.length, writes);
});

function readViewport(t) {
    const observers = [];
    const tail = {};
    const doc = Object.assign(new EventTarget(), { hidden: true });
    globalThis.document = doc;
    globalThis.IntersectionObserver = class {
        constructor(callback) { this.callback = callback; }
        observe(element) {
            assert.equal(element, tail);
            observers.push(this);
        }
        disconnect() { this.stopped = true; }
        intersect(ratio) { this.callback([{ isIntersecting: ratio > 0, intersectionRatio: ratio }], this); }
    };
    t.after(() => {
        delete globalThis.document;
        delete globalThis.IntersectionObserver;
    });
    const visibility = hidden => {
        doc.hidden = hidden;
        doc.dispatchEvent(new Event("visibilitychange"));
    };
    return { tail, visibility, observers };
}

test("a visible unfiltered tail is required; tab and channel changes invalidate stale callbacks", t => {
    const { tail, visibility, observers } = readViewport(t);
    const reads = [];
    const stop = observeReadTail(tail, "", () => reads.push("old"));
    assert.equal(observers.length, 0);
    visibility(false);
    observers[0].intersect(0);
    visibility(true);
    observers[0].intersect(1);
    visibility(false);
    observers[0].intersect(1);
    stop();
    observers[1].intersect(1);
    observeReadTail(tail, "search", () => assert.fail("filtered view marked read"));
    assert.equal(observers.length, 2);
    observeReadTail(tail, "", () => reads.push("latest"));
    observers[2].intersect(0);
    assert.deepEqual(reads, []);
    observers[2].intersect(1);
    observers[2].intersect(1);
    assert.deepEqual(reads, ["latest"]);
    assert.ok(observers.every(observer => observer.stopped));
});

test("a window without the focus marks nothing, and does once it is focused", t => {
    const { tail, visibility, observers } = readViewport(t);
    let focused = false;
    const window = new EventTarget();
    globalThis.document.hasFocus = () => focused;
    for (const name of ["addEventListener", "removeEventListener"]) {
        globalThis[name] = window[name].bind(window);
        t.after(() => { delete globalThis[name]; });
    }
    const reads = [];
    visibility(false);
    observeReadTail(tail, "", () => reads.push("read"), true);
    assert.equal(observers.length, 0);
    focused = true;
    window.dispatchEvent(new Event("focus"));
    // The focus went elsewhere before the browser reported what is in view.
    focused = false;
    observers[0].intersect(1);
    assert.deepEqual(reads, []);
    focused = true;
    window.dispatchEvent(new Event("focus"));
    observers[1].intersect(1);
    assert.deepEqual(reads, ["read"]);
    window.dispatchEvent(new Event("focus"));
    assert.equal(observers.length, 2, "nothing is watched after that");
});

test("an old page intersecting after the directory advances cannot clear the unseen tail", async t => {
    const { tail, visibility, observers } = readViewport(t);
    visibility(false);
    const key = "late-intersection";
    const room = createReadTracker(channels);
    t.after(room.subscribe(key, () => {}));
    await setImmediate();
    const { markRead } = room.snapshot();
    const first = [{ id: "m1" }];
    observeReadTail(tail, "", () => markRead("general", "m1", first));
    observers.at(-1).intersect(0);
    const advertised = { id: "general", latestMessageId: "m2" };
    room.updateChannels([advertised]);
    assert.ok(room.snapshot().unread.has("general"));
    observers.at(-1).intersect(1);
    assert.equal((await store.get(key)).seen.get("general"), "m1");
    assert.ok(room.snapshot().unread.has("general"));
    room.updateChannels([advertised, channels[1]]);
    assert.ok(room.snapshot().unread.has("general"));

    // Rebinding the same old page after clearing search must not bless m2.
    const writes = store.writes.length;
    observeReadTail(tail, "", () => room.snapshot().markRead("general", "m1", first));
    observers.at(-1).intersect(1);
    assert.ok(room.snapshot().unread.has("general"));
    assert.equal(store.writes.length, writes);
    observeReadTail(tail, "", () => markRead("general", "m2", [...first, { id: "m2" }]));
    observers.at(-1).intersect(1);
    assert.equal(room.snapshot().unread.has("general"), false);
    assert.equal((await store.get(key)).seen.get("general"), "m2");
});

test("a directory already ahead of the page stays unread before and after hydration", async t => {
    for (const pending of [true, false]) {
        const key = "ahead-" + pending;
        const room = createReadTracker([{ id: "general", latestMessageId: "new" }]);
        t.after(room.subscribe(key, () => {}));
        if (!pending) await setImmediate();
        room.snapshot().markRead("general", "old", [{ id: "old" }]);
        await setImmediate();
        assert.ok(room.snapshot().unread.has("general"));
        assert.equal((await store.get(key)).seen.get("general"), "old");
        room.snapshot().markAll();
        assert.equal(room.snapshot().unread.size, 0);
        const writes = store.writes.length;
        room.snapshot().markRead("general", "old");
        assert.equal(store.writes.length, writes);
        assert.equal((await store.get(key)).seen.get("general"), "new");
    }
});

test("an observed page covers lagging directory updates without moving the read marker backwards", async t => {
    const { tail, visibility, observers } = readViewport(t);
    visibility(false);
    const page = [...advancedPage, { id: "m3" }];
    for (const pending of [false, true]) {
        const key = "lagging-directory-" + pending;
        const room = createReadTracker([channels[0]]);
        t.after(room.subscribe(key, () => {}));
        if (!pending) await setImmediate();
        const { markRead, markAll } = room.snapshot();
        const advertise = latestMessageId => room.updateChannels([{ id: "general", latestMessageId }]);
        observeReadTail(tail, "", () => markRead("general", "m3", page));
        observers.at(-1).intersect(1);
        markRead("general", "m3", [{ id: "m3" }]);
        advertise("m2");
        if (pending) markAll();
        await setImmediate();
        assert.equal(room.snapshot().unread.size, 0);
        assert.equal((await store.get(key)).seen.get("general"), "m3");

        const writes = store.writes.length;
        markAll();
        markRead("general", "m2"); // A channel menu can also hold an older advertised ID.
        advertise("m3");
        assert.equal(room.snapshot().unread.size, 0);
        advertise("m4");
        markRead("general", "m2", advancedPage);
        assert.ok(room.snapshot().unread.has("general"));
        assert.equal(store.writes.length, writes);
        assert.equal((await store.get(key)).seen.get("general"), "m3");
        markAll();
        assert.equal((await store.get(key)).seen.get("general"), "m4");
    }
});

test("a confirmed tail deletion stays read across visits, regardless of page, directory or acknowledgement order", async t => {
    const original = [...advancedPage, { id: "m3" }];
    const listing = latestMessageId => [{ id: "general", latestMessageId }];
    for (const pending of [false, true]) {
        for (const order of ["ack page list", "ack list page", "page ack list", "list ack page", "page list ack", "list page ack"]) {
            const key = "deleted-tail-" + pending + order;
            const room = createReadTracker(listing("m3"));
            const close = room.subscribe(key, () => {});
            if (!pending) await setImmediate();
            const { markRead, beginDelete } = room.snapshot();
            markRead("general", "m3", original);
            const steps = {
                ack: beginDelete("general", "m3"),
                page: () => markRead("general", "m2", advancedPage),
                list: () => room.updateChannels(listing("m2"))
            };
            for (const step of order.split(" ")) steps[step]();
            markRead("general", "m3", original); // A late intersection must not restore the deleted marker.
            await setImmediate();
            assert.equal((await store.get(key)).seen.get("general"), "m2", key);
            assert.equal(room.snapshot().unread.size, 0);
            close();

            const reopened = createReadTracker(listing("m2"));
            t.after(reopened.subscribe(key, () => {}));
            await setImmediate();
            assert.equal(reopened.snapshot().unread.size, 0, key);
            reopened.updateChannels(listing("m4"));
            assert.ok(reopened.snapshot().unread.has("general"));
        }
    }
});

test("a faster observed poll and a delayed delete acknowledgement agree on the surviving tail", async t => {
    const listing = latestMessageId => [{ id: "general", latestMessageId }];
    const original = [...advancedPage, { id: "m3" }];
    const replacement = [...advancedPage, { id: "m4" }];
    for (const pending of [false, true]) {
        for (const start of ["m2", "m3"]) {
            for (const order of ["ack poll list", "poll ack list", "poll list ack"]) {
                const key = "deleted-poll-" + pending + start + order;
                const room = createReadTracker(listing(start));
                const close = room.subscribe(key, () => {});
                if (!pending) await setImmediate();
                const { markRead, beginDelete } = room.snapshot();
                markRead("general", "m3", original);
                const steps = {
                    ack: beginDelete("general", "m3"),
                    poll: () => markRead("general", "m4", replacement),
                    list: () => room.updateChannels(listing("m3"))
                };
                for (const step of order.split(" ")) steps[step]();
                await setImmediate();
                assert.equal(room.snapshot().unread.size, 0, key);
                markRead("general", "m3"); // A menu may still hold the earlier listing.
                assert.equal((await store.get(key)).seen.get("general"), "m4", key);
                close();

                const reopened = createReadTracker(listing("m4"));
                t.after(reopened.subscribe(key, () => {}));
                await setImmediate();
                assert.equal(reopened.snapshot().unread.size, 0, key);
                reopened.updateChannels(listing("m5"));
                assert.ok(reopened.snapshot().unread.has("general"));
            }
        }
    }
});

test("overlapping deletes can move the read marker onto another in-flight deletion", async t => {
    const listing = latestMessageId => [{ id: "general", latestMessageId }];
    for (const pending of [false, true]) {
        for (const [first, last] of [["m4", "m3"], ["m3", "m4"]]) {
            const key = "overlapping-deletes-" + pending + first;
            const room = createReadTracker(listing("m4"));
            const close = room.subscribe(key, () => {});
            if (!pending) await setImmediate();
            const { markRead, beginDelete } = room.snapshot();
            markRead("general", "m4", [...advancedPage, { id: "m3" }, { id: "m4" }]);
            const firstAck = beginDelete("general", first);
            const lastAck = beginDelete("general", last);
            firstAck();
            markRead("general", "m5", [...advancedPage, { id: "m5" }]);
            lastAck();
            await setImmediate();
            assert.equal((await store.get(key))?.seen.get("general"), "m5", key);
            close();

            const reopened = createReadTracker(listing("m5"));
            t.after(reopened.subscribe(key, () => {}));
            await setImmediate();
            assert.equal(reopened.snapshot().unread.size, 0, key);
        }
    }
});

test("a pending delete, a disjoint poll or only deleted rows in common cannot prove progress", async t => {
    for (const relation of ["pending", "disjoint", "deleted"]) {
        const key = "unproven-delete-" + relation;
        const room = createReadTracker([{ id: "general", latestMessageId: "m3" }]);
        t.after(room.subscribe(key, () => {}));
        await setImmediate();
        const { markRead, beginDelete } = room.snapshot();
        markRead("general", "m3", [...advancedPage, { id: "m3" }]);
        const ack = beginDelete("general", "m3");
        if (relation === "deleted") beginDelete("general", "m2")();
        const overlap = relation === "disjoint" ? [] : [{ id: "m2" }];
        markRead("general", "m4", [...overlap, { id: "m4" }]);
        if (relation !== "pending") ack();
        assert.equal((await store.get(key)).seen.get("general"), "m3");
        room.updateChannels([{ id: "general", latestMessageId: "m5" }]);
        assert.ok(room.snapshot().unread.has("general"));
    }
});

const fullPage = Array.from({ length: 50 }, (_, i) => ({ id: "m" + (i + 1) }));
const backfilledPage = [{ id: "m0" }, ...fullPage.slice(0, -1)];

test("a late intersection after a full backfill cannot restore a deleted read marker", async t => {
    const listing = latestMessageId => [{ id: "general", latestMessageId }];
    for (const pending of [false, true]) {
        const key = "deleted-backfill-" + pending;
        const room = createReadTracker(listing("m50"));
        const close = room.subscribe(key, () => {});
        if (!pending) await setImmediate();
        const { markRead, beginDelete } = room.snapshot();
        markRead("general", "m50", fullPage);
        beginDelete("general", "m50")();
        room.updateChannels(listing("m49"));
        markRead("general", "m49", backfilledPage);
        markRead("general", "m50", fullPage);
        await setImmediate();
        assert.equal((await store.get(key)).seen.get("general"), "m49");
        close();

        const reopened = createReadTracker(listing("m49"));
        t.after(reopened.subscribe(key, () => {}));
        await setImmediate();
        assert.equal(reopened.snapshot().unread.size, 0);
    }
});

test("a lagging advertisement after a full backfill neither resurrects a deletion nor hides a new arrival", async t => {
    const listing = latestMessageId => [{ id: "general", latestMessageId }];
    for (const pending of [false, true]) {
        const key = "deleted-directory-" + pending;
        const room = createReadTracker(listing("m48"));
        t.after(room.subscribe(key, () => {}));
        if (!pending) await setImmediate();
        const { markRead, beginDelete, markAll } = room.snapshot();
        markRead("general", "m50", fullPage);
        beginDelete("general", "m50")();
        markRead("general", "m49", backfilledPage);
        room.updateChannels(listing("m50"));
        await setImmediate();
        assert.equal(room.snapshot().unread.size, 0);
        markAll();
        assert.equal((await store.get(key)).seen.get("general"), "m49");

        room.updateChannels(listing("m49"));
        assert.equal(room.snapshot().unread.size, 0);
        room.updateChannels(listing("m51"));
        assert.ok(room.snapshot().unread.has("general"));
        room.updateChannels(listing("m50"));
        markRead("general", "m50", fullPage);
        assert.ok(room.snapshot().unread.has("general"));
        assert.equal((await store.get(key)).seen.get("general"), "m49");
        markAll();
        assert.equal((await store.get(key)).seen.get("general"), "m51");
    }
});

test("a shortened page alone proves no deletion; confirmed deletions skip removed rows and never read a new arrival", async t => {
    const key = "confirmed-deletions";
    const room = createReadTracker([{ id: "general", latestMessageId: "m3" }]);
    t.after(room.subscribe(key, () => {}));
    await setImmediate();
    const { markRead, beginDelete } = room.snapshot();
    markRead("general", "m3", [...advancedPage, { id: "m3" }]);
    const ack = beginDelete("general", "m3");
    room.updateChannels([{ id: "general", latestMessageId: "m2" }]);
    markRead("general", "m2", advancedPage);
    assert.equal((await store.get(key)).seen.get("general"), "m3");

    room.updateChannels([{ id: "general", latestMessageId: "m4" }]);
    beginDelete("other", "m3")();
    beginDelete("general", "m2")();
    assert.equal((await store.get(key)).seen.get("general"), "m3");
    ack();
    assert.equal((await store.get(key)).seen.get("general"), "m1");
    assert.ok(room.snapshot().unread.has("general"));
});

test("deleting the only observed row does not acknowledge an unseen predecessor", async t => {
    for (const pending of [false, true]) {
        const key = "no-predecessor-" + pending;
        await store.set(key, { seen: new Map([["general", "m1"]]) });
        const room = createReadTracker([{ id: "general", latestMessageId: "m3" }]);
        t.after(room.subscribe(key, () => {}));
        if (!pending) await setImmediate();
        room.snapshot().markRead("general", "m3", [{ id: "m3" }]);
        const writes = store.writes.length;
        room.snapshot().beginDelete("general", "m3")();
        await setImmediate();
        assert.equal((await store.get(key)).seen.get("general"), pending ? "m1" : "m3");
        assert.equal(store.writes.length, writes);
        room.updateChannels([{ id: "general", latestMessageId: "m2" }]);
        assert.ok(room.snapshot().unread.has("general"));
    }
});

test("a late deletion cannot replace a newer saved read or write after cleanup", async () => {
    const key = "late-delete";
    await store.set(key, { seen: new Map([["general", "m4"]]) });
    const room = createReadTracker([{ id: "general", latestMessageId: "m3" }]);
    const close = room.subscribe(key, () => {});
    const { markRead, beginDelete } = room.snapshot();
    markRead("general", "m3", [...advancedPage, { id: "m3" }]);
    const ack = beginDelete("general", "m3");
    room.updateChannels([{ id: "general", latestMessageId: "m4" }]);
    ack();
    await setImmediate();
    assert.equal((await store.get(key)).seen.get("general"), "m4");
    markRead("general", "m4", [...advancedPage, { id: "m4" }]);
    const late = beginDelete("general", "m4");
    close();
    const writes = store.writes.length;
    late();
    assert.equal(store.writes.length, writes);
});

test("a pending deletion survives ordinary refreshes but not a new channel visit or subscription", async () => {
    const listed = [{ id: "general", latestMessageId: "m3" }];
    const page = [...advancedPage, { id: "m3" }];
    for (const reset of ["channel", "subscription"]) {
        let key = "delete-lifetime-" + reset;
        const room = createReadTracker(listed);
        let close = room.subscribe(key, () => {});
        await setImmediate();
        room.snapshot().markRead("general", "m3", page);
        const stale = room.snapshot().beginDelete("general", "m3");
        if (reset === "channel") {
            room.updateChannels([]);
            room.updateChannels(listed);
        } else {
            close();
            key += "-next";
            close = room.subscribe(key, () => {});
            await setImmediate();
        }
        room.snapshot().markRead("general", "m3", page);
        const writes = store.writes.length;
        stale();
        assert.equal(store.writes.length, writes);
        assert.equal((await store.get(key)).seen.get("general"), "m3");

        const current = room.snapshot().beginDelete("general", "m3");
        room.updateChannels([...listed, { id: "news", latestMessageId: "m3" }]);
        current();
        assert.equal((await store.get(key)).seen.get("general"), "m2");
        assert.deepEqual([...room.snapshot().unread], ["news"]);
        close();
    }
});

test("a disjoint visible page is remembered until the directory confirms it", async t => {
    for (const pending of [false, true]) {
        const key = "disjoint-" + pending;
        await store.set(key, { seen: new Map([["general", "m1"]]) });
        const room = createReadTracker([channels[0]]);
        t.after(room.subscribe(key, () => {}));
        if (!pending) await setImmediate();
        room.snapshot().markRead("general", "m3", [{ id: "m3" }]);
        await setImmediate();
        assert.equal(room.snapshot().unread.size, 0);
        assert.equal((await store.get(key)).seen.get("general"), "m1");
        room.updateChannels([{ id: "general", latestMessageId: "m3" }]);
        assert.equal(room.snapshot().unread.size, 0);
        assert.equal((await store.get(key)).seen.get("general"), "m3");
    }
});

test("a queued read still saves its captured marker when storage and the directory both move", async t => {
    for (const action of ["one", "all", "observed"]) {
        const key = "queued-advance-" + action;
        await store.set(key, { seen: new Map([["general", "m1"]]) });
        const room = createReadTracker([{ id: "general", latestMessageId: "m2" }]);
        t.after(room.subscribe(key, () => {}));
        if (action === "one") room.snapshot().markRead("general", "m2");
        else if (action === "all") room.snapshot().markAll();
        else room.snapshot().markRead("general", "m2", [{ id: "m2" }]);
        room.updateChannels([{ id: "general", latestMessageId: "m3" }]);
        await setImmediate();
        assert.equal((await store.get(key)).seen.get("general"), "m2");
        assert.ok(room.snapshot().unread.has("general"));
    }
});

test("a queued explicit read can gain same-tail coverage but cannot undo a saved later read", async t => {
    for (const [next, stored, expected] of [["m1", "m0", "m2"], ["m3", "m3", "m3"]]) {
        const key = "queued-proof-" + next;
        await store.set(key, { seen: new Map([["general", stored]]) });
        const room = createReadTracker([{ id: "general", latestMessageId: "m2" }]);
        t.after(room.subscribe(key, () => {}));
        room.snapshot().markAll();
        room.snapshot().markRead("general", "m2", advancedPage);
        room.updateChannels([{ id: "general", latestMessageId: next }]);
        await setImmediate();
        assert.equal(room.snapshot().unread.size, 0);
        assert.equal((await store.get(key)).seen.get("general"), expected);
    }
});

test("a narrower or rolling page does not lose proof of the current advertisement", async t => {
    for (const pending of [false, true]) {
        const key = "rolling-" + pending;
        await store.set(key, { seen: new Map([["general", "m0"]]) });
        const room = createReadTracker([channels[0]]);
        t.after(room.subscribe(key, () => {}));
        if (!pending) await setImmediate();
        const page = Array.from({ length: 51 }, (_, i) => ({ id: "m" + (i + 1) }));
        const { markRead } = room.snapshot();
        markRead("general", "m50", page.slice(0, 50));
        markRead("general", "m50", page.slice(49, 50));
        markRead("general", "m51", page.slice(1));
        await setImmediate();
        assert.equal(room.snapshot().unread.size, 0);
        assert.equal((await store.get(key)).seen.get("general"), "m51");
        room.updateChannels([{ id: "general", latestMessageId: "m52" }]);
        assert.ok(room.snapshot().unread.has("general"));
    }
});

test("a storage outage retains only the latest observed page for each present channel", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const key = "read-outage";
    store.failures.add(key);
    t.after(() => store.failures.delete(key));
    const room = createReadTracker(channels);
    t.after(room.subscribe(key, () => {}));
    await setImmediate();
    const writes = store.writes.length;
    const { markRead } = room.snapshot();
    for (let i = 2; i <= 100; i++) {
        markRead("general", "m" + i, [{ id: "m" + (i - 1) }, { id: "m" + i }]);
    }
    markRead("news", "n2", [{ id: "n1" }, { id: "n2" }]);
    room.updateChannels([{ id: "general", latestMessageId: "m99" }]);
    store.failures.delete(key);
    t.mock.timers.tick(1000);
    await setImmediate();
    assert.equal(room.snapshot().unread.size, 0);
    assert.equal(store.writes.length, writes + 1);
    assert.deepEqual((await store.get(key)).seen, new Map([["general", "m100"]]));
    room.updateChannels([{ id: "general", latestMessageId: "m100" }, channels[1]]);
    assert.deepEqual([...room.snapshot().unread], ["news"]);
});

// Run the actual hook across directory replacements. No React dependency is
// needed here: memo slots, effect cleanup and state invalidation are enough.
function readHook(t) {
    const slots = [];
    const effects = [];
    let index, dirty;
    function useMemo(make, deps) {
        const i = index++;
        const prior = slots[i];
        if (!prior || deps.some((d, j) => d !== prior.deps[j])) slots[i] = { deps, value: make() };
        return slots[i].value;
    }
    function useEffect(start, deps) {
        const previous = slots[index];
        const current = useMemo(() => ({}), deps);
        if (previous?.value === current) return;
        effects.push(() => {
            previous?.value.stop?.();
            current.stop = start();
        });
    }
    function useState(initial) {
        const state = useMemo(() => ({ value: initial }), []);
        return [state.value, update => { state.value = update(state.value); dirty = true; }];
    }
    install({ useMemo, useState, useEffect, useLayoutEffect: useEffect });
    t.after(() => slots.forEach(slot => slot.value?.stop?.()));
    return (...args) => {
        for (let n = 0; n < 10; n++) {
            index = 0;
            dirty = false;
            const read = useReadState(...args);
            for (const run of effects.splice(0)) run();
            if (!dirty) return read;
        }
        assert.fail("read state did not settle");
    };
}

const server = { domain: "games.example", origin: "https://chat.example", id: "retro", channels };

test("member visits keep private read markers and channel choices off disk", async t => {
    const render = readHook(t);
    const reads = store.reads.length;
    const writes = store.writes.length;
    const visit = () => render(null, "games.example/retro", server);
    const before = visit();
    before.togglePin("news");
    before.markRead("general", "m1");
    assert.deepEqual([...visit().pinned], ["news"]);
    assert.deepEqual([...visit().unread], ["news"]);
    render(null, "games.example/retro", undefined);
    assert.equal(visit().pinned.size, 0);
    assert.deepEqual([...visit().unread], ["general", "news"]);
    await setImmediate();
    assert.equal(store.reads.length, reads);
    assert.equal(store.writes.length, writes);
});

test("a brief save outage recovers the latest local preferences and channel on the next visit", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const render = readHook(t);
    const key = "intercord:read-state:saves:games.example:retro";
    const lastKey = "intercord:last-channel:saves:games.example:retro";
    const visit = () => render("saves", "games.example/retro", server);
    await store.set(key, { seen: new Map([["news", "n1"]]) });
    await store.set(lastKey, "general");
    const opened = [];
    const last = trackLastChannel(lastKey, id => opened.push(id));
    visit();
    await setImmediate();
    // Recovery compares against successful saves, not just the initial read.
    visit().togglePin("general");
    last.choose("empty");
    await setImmediate();

    store.rejectWrites.set(key, true);
    store.rejectWrites.set(lastKey, true);
    const read = visit();
    read.toggleMute("news");
    read.toggleHide();
    read.markRead("general", "m1");
    last.choose("general");
    last.choose("news");
    await setImmediate();
    const writes = store.writes.length;
    store.rejectWrites.clear();
    t.mock.timers.tick(999);
    assert.equal(store.writes.length, writes);
    t.mock.timers.tick(1);
    await setImmediate();
    last.stop();

    render("another", "games.example/retro", server);
    visit();
    t.after(trackLastChannel(lastKey, id => opened.push(id)).stop);
    await setImmediate();
    assert.deepEqual(opened, ["general", "news"]);
    const reopened = visit();
    assert.deepEqual(reopened.muted, new Set(["news"]));
    assert.ok(reopened.hideMuted);
    assert.deepEqual(reopened.pinned, new Set(["general"]));
    assert.equal(reopened.unread.size, 0);
    assert.equal(store.writes.length, writes + 2);
});

test("new choices and closed sessions retire both queued retries and late failures", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const close of [false, true]) {
        const key = "retry-" + close;
        const lastKey = "last-" + key;
        const tracker = createReadTracker(channels);
        const stop = tracker.subscribe(key, () => {});
        const last = trackLastChannel(lastKey, () => {});
        await setImmediate();
        const failure = Promise.withResolvers();
        store.rejectWrites.set(key, failure.promise);
        store.rejectWrites.set(lastKey, true);
        tracker.snapshot().toggleHide();
        last.choose("news");
        await setImmediate();
        store.rejectWrites.clear();
        if (close) {
            stop();
            last.stop();
        } else {
            tracker.snapshot().toggleHide();
            last.choose("general");
        }
        const writes = store.writes.length;
        failure.resolve();
        await setImmediate();
        t.mock.timers.tick(60_000);
        await setImmediate();
        assert.equal(store.writes.length, writes);
        assert.equal((await store.get(key))?.hideMuted, close ? undefined : false);
        assert.equal(await store.get(lastKey), close ? undefined : "general");
        stop();
        last.stop();
    }
});

test("a retry cannot overwrite a newer local choice from another open tab", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const change of ["toggleMute", "togglePin", "toggleHide", "markAll"]) {
        const key = "shared-" + change;
        const lastKey = "last-" + key;
        const visit = () => {
            const tracker = createReadTracker(channels);
            t.after(tracker.subscribe(key, () => {}));
            const last = trackLastChannel(lastKey, () => {});
            t.after(last.stop);
            return { tracker, last };
        };
        await store.set(key, { seen: new Map(), pinned: new Set(), muted: new Set(), hideMuted: false });
        await store.set(lastKey, "general");
        const first = visit();
        const second = visit();
        await setImmediate();
        store.rejectWrites.set(key, true);
        store.rejectWrites.set(lastKey, true);
        first.tracker.snapshot().toggleHide();
        first.last.choose("news");
        await setImmediate();
        store.rejectWrites.clear();

        second.tracker.snapshot()[change]("empty");
        second.last.choose("empty");
        await setImmediate();
        const saved = await store.get(key);
        const writes = store.writes.length;
        const updates = store.updates.length;
        t.mock.timers.tick(1000);
        await setImmediate();
        t.mock.timers.tick(60_000);
        await setImmediate();
        assert.equal(store.updates.length, updates + 2);
        assert.equal(await store.get(lastKey), "empty");
        assert.deepEqual(await store.get(key), saved);
        assert.equal(store.writes.length, writes);
    }
});

test("a delayed retry rechecks the owner inside the transaction without stalling new choices", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const close of [false, true]) {
        const key = "delayed-retry-" + close;
        const last = trackLastChannel(key, () => {});
        await setImmediate();
        last.choose("general");
        await setImmediate();
        const gate = Promise.withResolvers();
        store.rejectWrites.set(key, true);
        last.choose("news");
        await setImmediate();
        store.rejectWrites.clear();
        store.pendingUpdates.set(key, gate.promise);
        t.mock.timers.tick(1000);
        if (close) last.stop();
        else last.choose("general");
        await setImmediate();
        assert.equal(await store.get(key), "general");
        const writes = store.writes.length;
        gate.resolve();
        store.pendingUpdates.delete(key);
        await setImmediate();
        assert.equal(store.writes.length, writes);
        last.stop();
    }
});

test("a permanent write failure backs off and stops until the next choice", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const key = "permanent-write-outage";
    const last = trackLastChannel(key, () => {});
    t.after(last.stop);
    await setImmediate();
    store.rejectWrites.set(key, true);
    last.choose("news");
    await setImmediate();
    for (const delay of [1000, 2000, 4000]) {
        const writes = store.writes.length;
        t.mock.timers.tick(delay - 1);
        assert.equal(store.writes.length, writes);
        t.mock.timers.tick(1);
        await setImmediate();
        assert.equal(store.writes.length, writes + 1);
    }
    store.rejectWrites.clear();
    t.mock.timers.tick(60_000);
    await setImmediate();
    assert.equal(await store.get(key), undefined);
    last.choose("general");
    assert.equal(await store.get(key), "general");
});

test("a directory refresh during hydration keeps queued pins and mutes in one subscription", async t => {
    const render = readHook(t);
    const key = "intercord:read-state:refresh:games.example:retro";
    const before = render("refresh", "games.example/retro", server);
    before.togglePin("news");
    before.toggleMute("general");
    const next = { ...server, channels: [channels[0], { id: "news", latestMessageId: "n2" }] };
    const pending = render("refresh", "games.example/retro", next);
    await setImmediate();
    const hydrated = render("refresh", "games.example/retro", next);
    assert.deepEqual([...hydrated.pinned], ["news"]);
    assert.deepEqual([...hydrated.muted], ["general"]);
    assert.equal(pending.togglePin, before.togglePin);
    assert.equal(store.reads.filter(k => k === key).length, 1);
    assert.deepEqual([...hydrated.unread], ["general", "news"]);
    const saved = await store.get(key);
    assert.deepEqual(saved.pinned, hydrated.pinned);
    assert.deepEqual(saved.muted, hydrated.muted);
});

test("refresh does not restart a failed read or discard actions waiting for recovery", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const render = readHook(t);
    const key = "intercord:read-state:backoff:games.example:retro";
    await store.set(key, { pinned: new Set(["news"]), muted: new Set(), seen: new Map(), hideMuted: true });
    store.failures.add(key);
    t.after(() => store.failures.delete(key));
    const writes = store.writes.length;
    const state = render("backoff", "games.example/retro", server);
    await setImmediate();
    state.togglePin("general");
    t.mock.timers.tick(500);
    const next = { ...server, channels: [...channels, { id: "new" }] };
    render("backoff", "games.example/retro", next).toggleMute("new");
    await setImmediate();
    assert.equal(store.writes.length, writes);
    assert.equal(store.reads.filter(k => k === key).length, 1);
    store.failures.delete(key);
    t.mock.timers.tick(500);
    await setImmediate();
    const hydrated = render("backoff", "games.example/retro", next);
    assert.equal(store.reads.filter(k => k === key).length, 2);
    assert.deepEqual(hydrated.pinned, new Set(["news", "general"]));
    assert.deepEqual(hydrated.muted, new Set(["new"]));
    assert.equal(hydrated.hideMuted, true);
});

test("switching account, discovery domain, operator or community cancels pending actions", async t => {
    const render = readHook(t);
    for (const [name, change] of Object.entries({
        account: {}, domain: { domain: "elsewhere.example" }, origin: { origin: "https://elsewhere.example" }, id: { id: "other" }
    })) {
        const before = render(name, "games.example/retro", server);
        before.togglePin("news");
        const account = name === "account" ? "another" : name;
        const after = { ...server, ...change };
        const current = render(account, "games.example/retro", after);
        before.toggleMute("general");
        await setImmediate();
        const hydrated = render(account, "games.example/retro", after);
        assert.equal(hydrated.pinned.size, 0);
        assert.equal(hydrated.muted.size, 0);
        assert.notEqual(current.togglePin, before.togglePin);
        assert.equal(await store.get(`intercord:read-state:${name}:games.example:retro`), undefined);
    }
});

test("refresh reconciles changed and removed channels without undoing a newer history read", async t => {
    const render = readHook(t);
    const open = channels => render("tails", "games.example/retro", { ...server, channels });
    open(channels);
    await setImmediate();
    const first = open(channels);
    first.markRead("general", "m2", advancedPage);
    first.togglePin("news");
    first.toggleMute("news");
    const writes = store.writes.length;

    const refreshed = open([{ ...channels[0] }, { id: "arcade", latestMessageId: "a1" }]);
    assert.deepEqual([...refreshed.unread], ["arcade"]);
    assert.equal(refreshed.pinned.size, 0);
    assert.equal(refreshed.muted.size, 0);
    first.togglePin("news");
    first.toggleMute("news");
    assert.equal(store.writes.length, writes);

    const caughtUp = open([{ id: "general", latestMessageId: "m2" }, { id: "arcade" }]);
    assert.equal(caughtUp.unread.size, 0);
    const newer = open([{ id: "general", latestMessageId: "m3" }, { ...channels[1] }]);
    assert.deepEqual([...newer.unread], ["general", "news"]);
    assert.deepEqual([...newer.pinned], ["news"]);
    assert.deepEqual([...newer.muted], ["news"]);
    assert.equal(store.writes.length, writes);
});

test("queued read actions cannot acknowledge later arrivals or mutate absent channels", async t => {
    const render = readHook(t);
    for (const action of ["one", "all"]) {
        const first = render(action, "games.example/retro", server);
        if (action === "one") first.markRead("general", "m1");
        else first.markAll();
        first.toggleMute("news");
        const updated = { ...server, channels: [{ id: "general", latestMessageId: "m2" }, { id: "new", latestMessageId: "a" }] };
        render(action, "games.example/retro", updated);
        await setImmediate();
        const read = render(action, "games.example/retro", updated);
        assert.deepEqual([...read.unread], ["general", "new"]);
        const saved = await store.get(`intercord:read-state:${action}:games.example:retro`);
        assert.ok(saved, "the original read marker was dropped");
        assert.deepEqual(saved.seen, new Map([["general", "m1"]]));
        assert.equal(saved.muted.size, 0);
    }
});
