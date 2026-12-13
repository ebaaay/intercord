import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

// Stand in for the two Vencord modules when exercising the tracker in Node.
const modules = {
    "@api/DataStore": `
        const data = new Map();
        export const failures = new Set();
        export const writes = [];
        export async function get(key) {
            if (failures.has(key)) throw new Error("Storage unavailable");
            return structuredClone(data.get(key));
        }
        export async function set(key, value) {
            writes.push(key);
            data.set(key, structuredClone(value));
        }
    `,
    "@webpack/common": "export let useEffect, useMemo, useState;"
};
const hooks = registerHooks({
    resolve(name, context, next) {
        return next(Object.hasOwn(modules, name) ? "data:text/javascript," + encodeURIComponent(modules[name]) : name, context);
    }
});
const { createReadTracker, observeReadTail, trackLastChannel } = await import("../plugin/readState.ts");
const store = await import("@api/DataStore");
hooks.deregister();

const channels = [
    { id: "general", latestMessageId: "m1" },
    { id: "news", latestMessageId: "n1" },
    { id: "empty" }
];

test("tracks latest history, muted channels and visibility across visits", async () => {
    const room = createReadTracker(channels);
    let renders = 0;
    const close = room.subscribe("account-a", () => renders++);
    await setImmediate();
    const initial = room.snapshot();
    assert.deepEqual([...initial.unread], ["general", "news"]);
    initial.markRead("general", "m2");
    assert.deepEqual([...room.snapshot().unread], ["news"]);
    const previous = renders;
    initial.markRead("general", "m2");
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
    room.snapshot().markRead("general", "m2");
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

test("a visible unfiltered tail is required; tab and channel changes invalidate stale callbacks", t => {
    const observers = [];
    const reads = [];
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
