import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

const origin = "https://intercord.test";
const line = (op, seq, extra = {}) => JSON.stringify({ op, seq, epoch: "epoch", ...extra }) + "\n";
const stub = () => {};

function mount(t, publicStream = 1) {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const document = Object.assign(new EventTarget(), { hidden: false });
    const requests = [], health = [];
    let history = 0, directory = 0, messages = [];
    const ui = createRuntime({ globals: {
        AbortController, TextDecoder, document, setTimeout, clearTimeout, setInterval, clearInterval,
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
        api: { async history() { history++; return messages; } },
        webLive: watchWebLive.bind(null, "intercord.test")
    });
    const room = {
        address: "intercord.test/retro", server: { origin, id: "retro", liveDelivery: { version: 1, publicStream } },
        channel: { id: "general" }, revoked: assert.fail, refreshDirectory: { current() { directory++; } },
        pacePublicDirectory(healthy, poll) {
            health.push(healthy);
            timer.pace(healthy, poll);
        },
        beginDelete: stub
    };
    ui.render(function View() { return useHistory(room).messages?.map(m => m.content).join(); }, {});
    return {
        ui, requests, health, watchWebLive,
        history: () => history, directory: () => directory,
        setMessages(value) { messages = value; },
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
