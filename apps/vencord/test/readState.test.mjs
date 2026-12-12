import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

// Stand in for the two Vencord modules when exercising the tracker in Node.
const modules = {
    "@api/DataStore": `
        const data = new Map();
        export async function get(key) { return structuredClone(data.get(key)); }
        export async function set(key, value) { data.set(key, structuredClone(value)); }
    `,
    "@webpack/common": "export let useEffect, useMemo, useState;"
};
const hooks = registerHooks({
    resolve(name, context, next) {
        return next(Object.hasOwn(modules, name) ? "data:text/javascript," + encodeURIComponent(modules[name]) : name, context);
    }
});
const { createReadTracker } = await import("../plugin/readState.ts");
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
