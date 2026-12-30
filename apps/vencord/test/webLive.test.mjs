import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

const origin = "https://intercord.test";
const line = (op, seq, extra = {}) => JSON.stringify({ op, seq, epoch: "epoch", ...extra }) + "\n";
const stub = () => {};

function mount(t, publicStream = 1) {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
    const document = Object.assign(new EventTarget(), { hidden: false });
    const requests = [], health = [];
    let history = 0, directory = 0, messages = [], older = [], state;
    const ui = createRuntime({ globals: {
        AbortController, Date, TextDecoder, document, setTimeout, clearTimeout, setInterval, clearInterval,
        performance: { now: () => Date.now() },
        Math: Object.assign(Object.create(Math), { random: () => 0 }),
        async fetch(url, options) {
            const body = new ReadableStream({
                start(stream) {
                    requests.push({
                        url, options,
                        send: value => stream.enqueue(new TextEncoder().encode(value)),
                        end: () => stream.close()
                    });
                    options.signal.addEventListener("abort", () => stream.error(new Error("Aborted")));
                }
            });
            return new Response(body, { headers: { "content-type": "application/x-ndjson" } });
        }
    } });
    const { watchWebLive } = ui.load("webLive.ts", "watchWebLive");
    const { createDirectoryTimer } = ui.load("directoryTimer.ts", "createDirectoryTimer");
    const timer = createDirectoryTimer(() => directory++);
    t.after(timer.stop);
    const { useHistory } = ui.load("history.ts", "useHistory", {
        api: { async history(...args) { history++; return args[5] ? older : messages; } },
        webLive: watchWebLive.bind(null, "intercord.test")
    });
    const room = {
        address: "intercord.test/retro", server: { origin, id: "retro", liveDelivery: { version: 1, publicStream } },
        channel: { id: "general", discordId: "1" }, revoked: assert.fail, refreshDirectory: { current() { directory++; } },
        publicDirectory: {
            pace(healthy, poll) {
                health.push(healthy);
                timer.pace(healthy, poll);
            },
            notice: timer.notice
        },
        beginDelete: stub
    };
    ui.render(function View() {
        state = useHistory(room);
        return state.messages?.map(m => m.content).join();
    }, {});
    return {
        ui, requests, health, watchWebLive,
        history: () => history, directory: () => directory,
        setMessages(value) { messages = value; },
        setOlder(value) { older = value; },
        state: () => state,
        async hidden(hidden) {
            document.hidden = hidden;
            document.dispatchEvent(new Event("visibilitychange"));
            await ui.settle();
        },
        async tick(ms) {
            t.mock.timers.tick(ms);
            await ui.settle();
        }
    };
}

test("healthy fetch delivery replaces timed reads and reconnect commits replay with one full read", async t => {
    const view = mount(t);
    await view.ui.settle();
    const [first] = view.requests;
    assert.equal(first.url, origin + "/v1/public/live/general");
    assert.equal(first.options.credentials, "omit");
    assert.equal(first.options.redirect, "error");
    assert.equal(first.options.referrerPolicy, "no-referrer");
    first.send(line("ready", 4).slice(0, 12));
    await view.ui.settle();
    assert.equal(view.directory(), 0);
    first.send(line("ready", 4).slice(12));
    await view.ui.settle();
    assert.equal(view.history(), 2);
    assert.equal(view.directory(), 1);
    assert.equal(view.health.at(-1), true);
    for (let i = 0; i < 95; i++) {
        first.send(line("pong", 4));
        await view.ui.settle();
        await view.tick(5000);
    }
    assert.equal(view.history(), 2);
    await view.tick(5000);
    assert.equal(view.history(), 3, "eight-minute safety read");
    assert.equal(view.directory(), 2, "the same safety timer refreshes the directory");

    first.end();
    await view.ui.settle();
    assert.equal(view.history(), 4, "fall back immediately");
    assert.equal(view.health.at(-1), false);
    await view.tick(1000);
    const resumed = view.requests[1];
    assert.equal(resumed.url, first.url + "?epoch=epoch&seq=4");
    view.setMessages([{ id: "new", content: "During the outage" }]);
    resumed.send(line("event", 5, { kind: "create" }) + line("event", 6, { kind: "delete" }));
    await view.ui.settle();
    assert.equal(view.history(), 4, "wait for ready before applying replay");
    resumed.send(line("ready", 6));
    await view.ui.settle();
    assert.equal(view.history(), 5);
    assert.equal(view.directory(), 4);
    assert.equal(view.ui.text(), "During the outage");

    resumed.send(line("catalog", 6));
    await view.ui.settle();
    assert.equal(view.history(), 5);
    assert.equal(view.directory(), 4, "channel-list notices are staggered");
    await view.tick(1000);
    assert.equal(view.directory(), 5);
    await view.hidden(true);
    assert.ok(resumed.options.signal.aborted);
    await view.tick(60_000);
    assert.equal(view.requests.length, 2);
    await view.hidden(false);
    assert.equal(view.requests.length, 3);
    view.ui.render(() => null, {});
    assert.ok(view.requests[2].options.signal.aborted);
    await view.tick(60_000);
    assert.equal(view.requests.length, 3);
});

test("256 readers spread activity refreshes and stay within the old five-minute read budget", t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
    let random = 0;
    const ui = createRuntime({ globals: {
        Date, setTimeout, clearTimeout, setInterval, clearInterval,
        performance: { now: () => Date.now() },
        Math: Object.assign(Object.create(Math), { random: () => (random++ % 256) / 256 })
    } });
    const { createDirectoryTimer } = ui.load("directoryTimer.ts", "createDirectoryTimer");
    const readers = Array.from({ length: 256 }, () => {
        const reads = [];
        const timer = createDirectoryTimer(() => reads.push(Date.now()));
        timer.pace(true);
        t.after(timer.stop);
        return { timer, reads };
    });
    for (let tick = 0; tick < 60; tick++) {
        for (const { timer } of readers) timer.notice("activity");
        for (let elapsed = 0; elapsed < 5000; elapsed += 50) t.mock.timers.tick(50);
    }
    for (const { reads } of readers) {
        assert.equal(reads.length, 5);
        assert.ok(reads.every((at, index) => index === 0 || at - reads[index - 1] >= 60_000));
    }
    const firstReads = new Set(readers.map(({ reads }) => reads[0]));
    assert.ok(firstReads.size > 20, "the first burst must be spread across the jitter window");

    const { timer, reads } = readers[0];
    timer.notice("activity");
    timer.notice("catalog");
    t.mock.timers.tick(3000);
    assert.equal(reads.length, 6, "a channel-list change takes priority");
    timer.notice("activity");
    timer.pace(false);
    t.mock.timers.tick(3000);
    assert.equal(reads.length, 6, "going offline cancels queued live refreshes");
});

test("directory pacing ignores five-minute wall clock adjustments", t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    let offset = 0;
    const ui = createRuntime({ globals: {
        Date: { now: () => Date.now() + offset }, performance: { now: () => Date.now() },
        setTimeout, clearTimeout, Math: Object.assign(Object.create(Math), { random: () => 0 })
    } });
    const { createDirectoryTimer } = ui.load("directoryTimer.ts", "createDirectoryTimer");
    const reads = [];
    const timer = createDirectoryTimer(() => reads.push(Date.now()));
    t.after(timer.stop);
    timer.pace(true);
    timer.notice("activity");
    t.mock.timers.tick(1000);

    for (const jump of [300_000, -300_000]) {
        offset += jump;
        timer.notice("activity");
        const before = reads.length;
        t.mock.timers.tick(60_999);
        assert.equal(reads.length, before);
        t.mock.timers.tick(1);
        assert.equal(reads.length, before + 1);
    }
    assert.deepEqual(reads, [1000, 62_000, 123_000]);
    offset -= 300_000;
    t.mock.timers.tick(357_000);
    assert.deepEqual(reads, [1000, 62_000, 123_000, 480_000], "the safety read still runs");
});

test("a notice just before the safety read asks once", t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const ui = createRuntime({ globals: {
        performance: { now: () => Date.now() }, setTimeout, clearTimeout, Math: Object.assign(Object.create(Math), { random: () => 0 })
    } });
    const { createDirectoryTimer } = ui.load("directoryTimer.ts", "createDirectoryTimer");
    const reads = [];
    const timer = createDirectoryTimer(() => reads.push(Date.now()));
    t.after(timer.stop);
    timer.pace(true);
    t.mock.timers.tick(478_000);
    timer.notice("activity");
    for (let second = 0; second < 62; second++) t.mock.timers.tick(1000);
    assert.deepEqual(reads, [479_000]);
});

test("a silent or discontinuous stream falls back and unverified origins never connect", async t => {
    const view = mount(t);
    assert.equal(view.watchWebLive("intercord.test", "https://elsewhere.test", "general", assert.fail), undefined);
    view.requests[0].send(line("ready", 1));
    await view.ui.settle();
    await view.tick(12_000);
    assert.equal(view.health.at(-1), false);
    await view.tick(1000);
    view.requests[1].send(line("event", 3, { kind: "create" }));
    await view.ui.settle();
    assert.equal(view.health.at(-1), false);
    assert.ok(view.requests[1].options.signal.aborted);
    view.ui.render(() => null, {});
});

test("a new message keeps the older pages, an edit or deletion starts them again", async t => {
    const view = mount(t);
    const page = first => Array.from({ length: 50 }, (_, i) => ({
        id: "m" + (first + i), discordId: String(1000 + first + i), content: "m", createdAt: "2026-01-01T00:00:00.000Z"
    }));
    view.setMessages(page(50));
    view.setOlder(page(0));
    view.requests[0].send(line("ready", 1));
    await view.ui.settle();
    for (const [i, kind] of ["update", "delete"].entries()) {
        view.state().loadOlder(stub);
        await view.ui.settle();
        assert.equal(view.state().messages.length, 100);
        const before = view.history();
        view.requests[0].send(line("event", 2 + 2 * i, { kind: "create" }));
        await view.ui.settle();
        assert.equal(view.history(), before + 1);
        assert.equal(view.state().messages.length, 100, "anyone who posts would take readers back");
        view.requests[0].send(line("event", 3 + 2 * i, { kind }));
        await view.ui.settle();
        assert.equal(view.state().messages.length, 50, kind);
        assert.equal(view.state().older, "restarted");
    }
    view.ui.render(() => null, {});
});

test("a flood of valid notices ends the stream and leaves timed reads", async t => {
    const view = mount(t);
    let seq = 1;
    const events = count => Array.from({ length: count }, () => line("event", ++seq, { kind: "create" })).join("");
    view.requests[0].send(line("ready", 1));
    // A full window of notices is fine, again and again.
    for (let i = 0; i < 3; i++) {
        view.requests[0].send(events(200));
        await view.ui.settle();
        await view.tick(5000);
        assert.equal(view.health.at(-1), true);
    }
    view.requests[0].send(events(300));
    await view.ui.settle();
    assert.ok(view.requests[0].options.signal.aborted);
    assert.equal(view.health.at(-1), false);
    const before = view.history();
    await view.tick(4000);
    assert.ok(view.history() > before);
    view.ui.render(() => null, {});
});

test("the wait grows after each flood and only a quiet stream resets it", async t => {
    const view = mount(t);
    let seq = 1;
    async function flood() {
        const stream = view.requests.at(-1);
        stream.send(line("ready", seq) + line("pong", seq) +
            Array.from({ length: 300 }, () => line("event", ++seq, { kind: "create" })).join(""));
        await view.ui.settle();
        assert.ok(stream.options.signal.aborted);
    }
    async function reconnectsAfter(wait) {
        const count = view.requests.length, reads = view.history();
        await view.tick(wait - 1);
        assert.equal(view.requests.length, count, "not before " + wait);
        assert.ok(view.history() > reads, "timed reads go on");
        await view.tick(1);
        assert.equal(view.requests.length, count + 1, "after " + wait);
        seq = Number(new URL(view.requests.at(-1).url).searchParams.get("seq"));
    }
    for (const wait of [10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]) {
        await flood();
        await reconnectsAfter(wait);
    }
    const quiet = view.requests.at(-1);
    quiet.send(line("ready", seq));
    for (let i = 0; i < 12; i++) {
        await view.tick(5000);
        quiet.send(line("pong", seq));
        await view.ui.settle();
    }
    quiet.end();
    await view.ui.settle();
    await view.tick(1000);
    assert.notEqual(view.requests.at(-1), quiet);
    await flood();
    await reconnectsAfter(10_000);
    view.ui.render(() => null, {});
});

test("a reconnect keeps the older pages unless an edit or deletion was missed", async t => {
    const view = mount(t);
    const page = first => Array.from({ length: 50 }, (_, i) => ({
        id: "m" + (first + i), discordId: String(1000 + first + i), content: "m", createdAt: "2026-01-01T00:00:00.000Z"
    }));
    view.setMessages(page(50));
    view.setOlder(page(0));
    view.requests[0].send(line("ready", 1));
    await view.ui.settle();
    const missed = [
        [line("ready", 1), 100],
        [line("event", 2, { kind: "create" }) + line("ready", 2), 100],
        [line("event", 3, { kind: "update" }) + line("ready", 3), 50],
        [line("event", 4, { kind: "delete" }) + line("ready", 4), 50],
        [line("reset", 9) + line("ready", 9), 50]
    ];
    for (const [frames, left] of missed) {
        if (view.state().messages.length === 50) view.state().loadOlder(stub);
        await view.ui.settle();
        await view.hidden(true);
        await view.hidden(false);
        assert.equal(view.state().messages.length, 100, "coming back alone changes nothing");
        view.requests.at(-1).send(frames);
        await view.ui.settle();
        assert.equal(view.state().messages.length, left, frames);
    }
    view.ui.render(() => null, {});
});

test("showing the tab reads history immediately even if the replacement stream stalls", async t => {
    const view = mount(t);
    view.requests[0].send(line("ready", 1));
    await view.ui.settle();
    await view.hidden(true);
    const before = view.history();
    view.setMessages([{ id: "after", content: "Arrived while hidden" }]);
    await view.hidden(false);
    assert.equal(view.requests.length, 2);
    assert.equal(view.history(), before + 1);
    assert.equal(view.ui.text(), "Arrived while hidden");
    view.ui.render(() => null, {});
});

test("an old host keeps polling without trying the newer route", async t => {
    const view = mount(t, 0);
    await view.ui.settle();
    await view.tick(4000);
    assert.equal(view.history(), 2);
    assert.equal(view.requests.length, 0);
    view.ui.render(() => null, {});
});
