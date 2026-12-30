import assert from "node:assert/strict";
import test from "node:test";

import { createSpread } from "../plugin/liveSpread.ts";
import { createRuntime } from "./componentRuntime.mjs";

test("a read waits one to two seconds, and answers every notice until then", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const random = t.mock.method(Math, "random", () => 0);
    const spread = createSpread();
    let reads = 0;
    for (const [value, wait] of [[0, 1000], [0.5, 1500], [0.999, 1999]]) {
        random.mock.mockImplementation(() => value);
        reads = 0;
        for (let n = 0; n < 20; n++) spread.run(() => reads++);
        t.mock.timers.tick(wait - 1);
        assert.equal(reads, 0);
        t.mock.timers.tick(1);
        assert.equal(reads, 1);
        t.mock.timers.tick(5000);
        assert.equal(reads, 1);
    }
    spread.run(() => reads++);
    spread.stop();
    t.mock.timers.tick(5000);
    assert.equal(reads, 1, "nothing is read after the view has closed");
});

async function openDirectory(t, mode = "live", random = () => 0.5) {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const page = new EventTarget();
    page.hidden = false;
    page.getElementById = () => null;
    const timers = new Set();
    let elapsed = 0;
    const ui = createRuntime({ globals: {
        performance: { now: () => elapsed }, document: page, Math: Object.assign(Object.create(Math), { random }),
        setTimeout(callback, delay) {
            const timer = setTimeout(() => { timers.delete(timer); callback(); }, delay);
            if (delay >= 60_000) timers.add(timer);
            return timer;
        },
        clearTimeout(timer) { timers.delete(timer); clearTimeout(timer); },
        setInterval: (...args) => setInterval(...args), clearInterval: timer => clearInterval(timer)
    } });
    const origin = "https://intercord.test", memberId = "m_" + "A".repeat(43);
    const session = mode === "guest" ? undefined : {
        visit: "visit", memberId, id: "retro", origin, domain: "intercord.test",
        check() {}, renamed() {}, disconnect: assert.fail, async ownership() {}
    };
    const notices = [];
    const watch = () => new Promise(resolve => notices.push(resolve));
    let reads = 0, name = "Before", role = "Moderator", shown;
    const { Session } = ui.load("Community.tsx", "Session", {
        directoryLive: mode === "live" ? { watchDirectory: watch, nextDirectoryUpdate: watch, unwatchDirectory() {} } : undefined,
        Conversation: ({ room }) => { shown = room.server; return null; },
        api: { async community() {
            reads++;
            return {
                id: "retro", origin, name, domain: "intercord.test", memberId: session?.memberId,
                members: [{ id: memberId, name: "Member", role }],
                channels: [{ id: "general", name: "general", type: "text" }]
            };
        } }
    });
    const close = () => ui.render(() => null, {});
    t.after(close);
    ui.render(Session, { reads: new Map(), address: origin, accountId: "101", session, sidebar: {} });
    await ui.settle();
    async function tick(milliseconds) {
        elapsed += milliseconds;
        t.mock.timers.tick(milliseconds);
        await ui.settle();
    }
    async function advance(minutes) {
        for (let minute = 0; minute < minutes; minute++) await tick(60_000);
    }
    async function notice(value) {
        notices.shift()(value);
        await ui.settle();
    }
    return {
        advance, tick, close, notice, page, timers, reads: () => reads, shown: () => shown.name, role: () => shown.members[0].role,
        rename: () => { name = "After"; }, removeRole: () => { role = "Members"; }
    };
}

for (const mode of ["live", "offline", "older", "guest"]) {
    test(`directory reads over one quiet hour: ${mode}`, async t => {
        const view = await openDirectory(t, mode === "offline" ? "live" : mode);
        if (mode === "live" || mode === "offline") await view.notice(mode === "live" ? "idle" : "offline");
        await view.advance(60);
        assert.equal(view.reads(), mode === "live" ? 7 : 61);
    });
}

test("healthy directory polling picks a new delay and sees changes without a notice within twelve minutes", async t => {
    const random = [0.999, 0];
    const view = await openDirectory(t, "live", () => random.shift() ?? 0.5);
    await view.notice("idle");
    view.rename();
    await view.advance(11);
    assert.equal(view.shown(), "Before");
    await view.advance(1);
    assert.equal(view.shown(), "After");
    assert.equal(view.reads(), 2);
    await view.advance(8);
    assert.equal(view.reads(), 3);
});

test("a broken connection changes the directory pace and reconnect reads once, then slows down again", async t => {
    const view = await openDirectory(t);
    await view.notice("idle");
    await view.notice("offline");
    await view.tick(2000);
    assert.equal(view.reads(), 2, "the first loss queues an immediate refresh");
    await view.notice("offline");
    await view.advance(2);
    assert.equal(view.reads(), 4);
    view.rename();
    await view.notice("resync");
    await view.advance(1);
    assert.equal(view.reads(), 5);
    assert.equal(view.shown(), "After");
    await view.advance(8);
    assert.equal(view.reads(), 5);
    await view.advance(1);
    assert.equal(view.reads(), 6);
});

test("a live role removal reaches the community before the next poll", async t => {
    const view = await openDirectory(t);
    await view.notice("idle");
    assert.equal(view.role(), "Moderator");
    view.removeRole();
    await view.notice("refresh");
    await view.advance(1);
    assert.equal(view.role(), "Members");
    assert.equal(view.reads(), 2);
});

test("a hidden community checks when shown and leaves no directory timer after closing", async t => {
    const view = await openDirectory(t);
    await view.notice("idle");
    view.page.hidden = true;
    view.rename();
    await view.advance(12);
    assert.equal(view.reads(), 1);
    view.page.hidden = false;
    view.page.dispatchEvent(new Event("visibilitychange"));
    await view.advance(1);
    assert.equal(view.shown(), "After");
    view.close();
    assert.equal(view.timers.size, 0);
    await view.advance(60);
    assert.equal(view.reads(), 2);
});

test("only a live notice waits, and a closed view drops it", async () => {
    const notices = [], waiting = [], reads = { directory: 0, ownership: 0 };
    const notice = () => new Promise(resolve => notices.push(resolve));
    const alice = "m_" + "A".repeat(43), origin = "https://intercord.test";
    let stopped = 0, shown;
    const ui = createRuntime();
    const { Session } = ui.load("Community.tsx", "Session", {
        createSpread: () => ({ run: read => waiting.push(read), stop: () => stopped++ }),
        refreshWhenShown(refresh) {
            shown = refresh;
            return () => {};
        },
        api: {
            community: async () => {
                reads.directory++;
                return {
                    id: "retro", origin, name: "Retro Games", domain: "intercord.test", memberId: alice, ownerId: alice,
                    membership: { version: 1, direct: true },
                    channels: [{ id: "general", name: "general", category: "Text", topic: "", type: "text" }],
                    members: [{ id: alice, name: "Member", role: "Members", color: "#C0C5CE" }]
                };
            },
            history: async () => []
        },
        directoryLive: { watchDirectory: notice, nextDirectoryUpdate: notice, unwatchDirectory() {} },
        Conversation: () => null
    });
    ui.render(Session, { reads: new Map(), address: origin, accountId: "101", sidebar: {}, session: {
        visit: "visit", memberId: alice, id: "retro", origin, domain: "intercord.test", check() {}, renamed() {}, disconnect: assert.fail,
        async ownership() {
            reads.ownership++;
            return { owner: alice, revision: 0, targets: [] };
        }
    } });
    await ui.settle();
    const start = { ...reads };
    assert.equal(waiting.length, 0, "opening the community does not wait");
    notices.pop()("idle");
    await ui.settle();
    assert.equal(waiting.length, 0);
    notices.pop()("refresh");
    await ui.settle();
    assert.deepEqual(reads, start);
    assert.equal(waiting.length, 1);
    // A window that is shown again has a wait of its own, and never this one too.
    shown();
    await ui.settle();
    assert.equal(waiting.length, 1);
    assert.equal(reads.directory, ++start.directory);
    waiting[0]();
    await ui.settle();
    assert.deepEqual(reads, { directory: start.directory + 1, ownership: start.ownership + 1 });
    ui.render(() => null, {});
    assert.equal(stopped, 1);
});
