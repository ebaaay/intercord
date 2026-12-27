import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

// The real community view of the guest lab. The test owns the clock, the tab and the live connection.
async function openCommunity({ live = true } = {}) {
    const timers = new Map(), listeners = new Set(), requests = { history: 0, directory: 0 };
    let now = 1000, next = 1, notify, count = 1, topic = "First";
    const document = {
        hidden: false, getElementById: () => null,
        addEventListener: (type, listener) => type === "visibilitychange" && listeners.add(listener),
        removeEventListener: (type, listener) => listeners.delete(listener)
    };
    const ui = createRuntime({ globals: {
        document, performance: { now: () => now }, setInterval: () => 0, clearInterval() {},
        setTimeout: (run, wait = 0) => { timers.set(next, { run, at: now + wait }); return next++; },
        clearTimeout: id => timers.delete(id)
    } });
    const notice = () => new Promise(resolve => { notify = resolve; });
    const directory = () => ({
        id: "retro", origin: "https://host.test", domain: "host.test", name: "Retro", canSend: true,
        ...live && { liveDelivery: { version: 1 } }, members: [{ id: "ren", name: "Ren" }],
        channels: [{ id: "general", name: "general", category: "Text", topic, type: "text" }]
    });
    const { Session } = ui.load("Community.tsx", "Session", {
        api: {
            community: async () => { requests.directory++; return directory(); },
            history: async () => {
                requests.history++;
                return Array.from({ length: count }, (_, i) => ({ id: "m" + i, authorId: "ren", content: "Text " + i, createdAt: "2026-01-02T03:04:05.000Z" }));
            }
        },
        live: live ? { watch: notice, nextUpdate: notice, unwatch: async () => {} } : undefined, directoryLive: undefined,
        trackLastChannel: (key, open) => { open(); return { choose() {}, stop() {} }; },
        Transcript: ({ messages }) => messages.map(message => message.content + " "), Composer: () => null
    });
    ui.render(Session, { reads: new Map(), address: "host.test", accountId: "1", sidebar: {} });
    await ui.settle();
    async function show(visible) {
        document.hidden = !visible;
        for (const listener of [...listeners]) listener();
        await ui.settle();
    }
    async function pass(milliseconds) {
        const end = now + milliseconds;
        for (;;) {
            const [due] = [...timers].filter(([, { at }]) => at <= end).sort((a, b) => a[1].at - b[1].at);
            if (!due) break;
            timers.delete(due[0]);
            now = Math.max(now, due[1].at);
            due[1].run();
            await ui.settle();
        }
        now = end;
    }
    const taken = () => {
        const seen = { ...requests };
        requests.history = requests.directory = 0;
        return seen;
    };
    taken();
    return {
        ui, show, pass, taken, text: () => ui.text(), listeners, timers,
        // The host has another message and says so on the live connection.
        async post() { count++; await notify("refresh"); await ui.settle(); },
        // Changes that no notice announces.
        change() { count++; topic = "Second"; }
    };
}

test("switching quickly checks once at once and once more after the wait", async () => {
    const view = await openCommunity();
    for (let i = 0; i < 40; i++) {
        await view.show(false);
        await view.pass(50);
        await view.show(true);
        await view.pass(50);
    }
    assert.deepEqual(view.taken(), { history: 1, directory: 1 });
    await view.pass(5000);
    assert.deepEqual(view.taken(), { history: 1, directory: 1 }, "the last show is not dropped");
    await view.pass(60_000);
    assert.deepEqual(view.taken(), { history: 0, directory: 0 });
    // After a quiet time the next show counts as the first again.
    await view.show(false);
    await view.show(true);
    assert.deepEqual(view.taken(), { history: 1, directory: 1 });
});

test("every burst of shows gets its own late check", async () => {
    const view = await openCommunity();
    for (const burst of ["first", "second"]) {
        for (let i = 0; i < 5; i++) {
            await view.show(false);
            await view.show(true);
        }
        assert.deepEqual(view.taken(), { history: 1, directory: 1 }, `${burst} burst, at once`);
        await view.pass(5000);
        assert.deepEqual(view.taken(), { history: 1, directory: 1 }, `${burst} burst, after the wait`);
        await view.pass(15_000);
        assert.deepEqual(view.taken(), { history: 0, directory: 0 });
    }
});

test("switching without a pause still checks every five seconds", async () => {
    const view = await openCommunity();
    for (let i = 0; i < 120; i++) {
        await view.show(false);
        await view.pass(50);
        await view.show(true);
        await view.pass(50);
    }
    // At 0, 5 and 10 of 12 seconds.
    assert.deepEqual(view.taken(), { history: 3, directory: 3 });
});

test("a shown tab catches up with changes that nothing announced", async () => {
    const view = await openCommunity();
    await view.show(false);
    await view.show(true);
    view.change();
    await view.pass(4000);
    await view.show(false);
    await view.show(true);
    assert.doesNotMatch(view.text(), /Text 1/);
    // Five seconds after the last check, not after the last show.
    await view.pass(1000);
    assert.match(view.text(), /Text 1/);
    assert.match(view.text(), /Second/);
});

test("a message announced while hidden is read on the next show without a wait", async () => {
    const view = await openCommunity();
    await view.show(false);
    await view.show(true);
    view.taken();
    await view.show(false);
    await view.post();
    assert.deepEqual(view.taken(), { history: 0, directory: 0 }, "a hidden client sends nothing");
    await view.show(true);
    assert.deepEqual(view.taken(), { history: 1, directory: 0 });
    assert.match(view.text(), /Text 1/);
});

test("a check that comes due while hidden happens on the next show", async () => {
    const view = await openCommunity();
    await view.show(false);
    await view.show(true);
    await view.show(false);
    await view.show(true);
    await view.show(false);
    view.taken();
    // Due after five seconds. Skipping it must not start another wait.
    await view.pass(5100);
    assert.deepEqual(view.taken(), { history: 0, directory: 0 });
    await view.show(true);
    assert.deepEqual(view.taken(), { history: 1, directory: 1 });
});

test("a new directory keeps the check that is still owed", async () => {
    const view = await openCommunity();
    view.change();
    await view.show(false);
    await view.show(true);
    assert.match(view.text(), /Second/);
    await view.show(false);
    await view.show(true);
    view.taken();
    await view.pass(5000);
    assert.deepEqual(view.taken(), { history: 1, directory: 1 });
});

test("a client without a live connection goes on polling after a quick switch", async () => {
    const view = await openCommunity({ live: false });
    await view.show(false);
    await view.pass(1000);
    await view.show(true);
    view.taken();
    await view.pass(12_000);
    const { history } = view.taken();
    assert.ok(history >= 3 && history <= 4, `${history} reads in 12 seconds`);
    // The poll falls due while hidden and must resume.
    await view.show(false);
    await view.pass(60_000);
    assert.equal(view.taken().history, 0);
    await view.show(true);
    assert.equal(view.taken().history, 1);
    await view.pass(8000);
    assert.equal(view.taken().history, 2);
});

test("leaving the community ends its checks", async () => {
    const view = await openCommunity();
    await view.show(false);
    await view.show(true);
    await view.show(false);
    await view.show(true);
    view.taken();
    view.ui.render(() => null, {});
    assert.deepEqual([view.listeners.size, view.timers.size], [0, 0]);
    await view.pass(10_000);
    assert.deepEqual(view.taken(), { history: 0, directory: 0 });
});
