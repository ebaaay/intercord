import assert from "node:assert/strict";
import https from "node:https";
import { registerHooks } from "node:module";
import { Readable } from "node:stream";
import test from "node:test";

import { createRuntime, modules } from "./componentRuntime.mjs";

const alice = "m_" + "A".repeat(43);
const row = number => ({ id: "msg-" + number, authorId: alice, content: "Text " + number, createdAt: "2026-12-01T12:00:00.000Z" });
const page = (first, key) => ({ messages: Array.from({ length: 50 }, (_, i) => row(first + i)), authors: [alice], nextCursor: key + ":" + first });
const stub = () => {};
const children = props => props.children ?? null;

// A channel with the real history hook and transcript. It renders only when
// state changes, as React does, and polls only when the test says so.
async function openChannel(read) {
    const timers = new Map(), reads = [];
    let next = 1;
    const ui = createRuntime({ globals: {
        setTimeout: run => { timers.set(next, run); return next++; }, clearTimeout: id => timers.delete(id), Intl
    } });
    const { useHistory } = ui.load("history.ts", "useHistory", {
        api: { history: async (...args) => { reads.push(args[5]); return read(args[5]); } }
    });
    const { Transcript } = ui.load("Transcript.tsx", "Transcript", {
        ScrollerAuto: children, DiscordMessage: ({ message }) => message.id + " ", LocaleStore: { locale: "en" }, AccessibilityStore: {},
        useStateFromStores: () => 16, findByCodeLazy: () => () => false, observeReadTail: () => stub
    });
    const channel = { id: "general", name: "general", type: "text" };
    const session = { visit: "visit", memberId: alice, check: stub, disconnect: stub };
    const room = { address: "host.test", session, server: { origin: "https://host.test", id: "retro", members: [] }, channel, revoked: stub,
        refreshDirectory: { current: stub }, beginDelete: () => stub, attachmentReceipts: new WeakMap() };
    ui.render(function Channel() {
        const { messages, older, loadOlder } = useHistory(room);
        return messages ? { type: Transcript, props: { ids: { message: (_channel, id) => id }, record: {}, messages, channel, people: [], filter: "", find: stub, markRead: stub, older, loadOlder } } : null;
    }, {});
    await ui.settle();
    const button = () => ui.all(({ type, props }) => type === "button" && props.onClick)[0];
    return {
        reads, ui,
        shown: () => { const ids = ui.text().match(/msg-\d+/g).map(id => Number(id.slice(4))); return [ids[0], ids.at(-1), ids.length]; },
        disabled: () => button().props["aria-disabled"],
        status: () => ui.text(ui.all(({ props }) => props.role === "status")[0]),
        async click() { button().props.onClick(); await ui.settle(); },
        async poll() { const due = [...timers.values()]; timers.clear(); for (const run of due) run(); await ui.settle(); }
    };
}

function hostWith(state) {
    return cursor => {
        const [key, first] = cursor?.split(":") ?? [state.key, state.last + 1];
        return key === state.key ? page(first - 50, key) : "expired";
    };
}

for (const polls of [0, 1, 3]) {
    test(`a quiet channel loads older messages after a key change, with ${polls} polls before the click`, async () => {
        const host = { key: "old", last: 200 };
        const view = await openChannel(hostWith(host));
        host.key = "new";
        for (let i = 0; i < polls; i++) await view.poll();
        await view.click();
        assert.equal(view.disabled(), false, "not left loading");
        if (!polls) {
            assert.deepEqual(view.shown(), [151, 200, 50]);
            assert.equal(view.status(), "This list started again from the newest messages.");
            await view.click();
        }
        assert.deepEqual(view.shown(), [101, 200, 100]);
        assert.equal(view.status(), "");
        assert.equal(view.reads.filter(cursor => cursor?.startsWith("old")).length, polls ? 0 : 1);
    });
}

test("older messages that were loaded are dropped once, and the reader is told", async () => {
    const host = { key: "old", last: 200 };
    const view = await openChannel(hostWith(host));
    await view.click();
    host.key = "new";
    await view.poll();
    assert.deepEqual(view.shown(), [101, 200, 100]);
    await view.click();
    assert.deepEqual(view.shown(), [151, 200, 50]);
    assert.match(view.status(), /started again/);
    await view.poll();
    assert.match(view.status(), /started again/, "a poll does not hide it");
    await view.click();
    await view.poll();
    assert.deepEqual(view.shown(), [101, 200, 100]);
});

test("an older read whose place was replaced meanwhile never stays loading", async () => {
    for (const late of ["expired", new Error("offline")]) {
        const pending = Promise.withResolvers();
        const host = { key: "old", last: 200 }, read = hostWith(host);
        const view = await openChannel(cursor => cursor?.startsWith("old") ? pending.promise : read(cursor));
        const click = view.click();
        await view.ui.settle();
        // More than a page arrives, so the newest page replaces the place.
        Object.assign(host, { key: "new", last: 400 });
        await view.poll();
        if (late instanceof Error) pending.reject(late);
        else pending.resolve(late);
        await click;
        await view.ui.settle();
        assert.equal(view.disabled(), false);
        assert.deepEqual(view.shown(), [351, 400, 50]);
        await view.click();
        assert.deepEqual(view.shown(), [301, 400, 100]);
    }
});

test("a host that refuses every cursor gets one read for each click", async () => {
    const view = await openChannel(cursor => cursor ? "expired" : page(151, "same"));
    for (let i = 1; i <= 3; i++) {
        await view.click();
        assert.equal(view.disabled(), false);
        assert.equal(view.reads.filter(Boolean).length, i);
    }
});

test("only a member request names a 400 answer", async t => {
    const hooks = registerHooks({ resolve: (specifier, context, next) =>
        next(/^\.\/\w+$/.test(specifier) && context.parentURL?.includes("/vencord/plugin/") ? specifier + ".ts" : specifier, context) });
    const { requestJson } = await import("../plugin/hostTransport.ts");
    const { BadRequestResponse } = await import("../plugin/chat.ts");
    hooks.deregister();
    assert.equal(BadRequestResponse, modules["./chat"].BadRequestResponse);
    t.mock.method(https, "request", (_options, respond) => ({
        on: stub, end: () => respond(Object.assign(Readable.from([]), { statusCode: 400, headers: {} }))
    }));
    const request = member => requestJson({ path: "/", method: "GET" }, AbortSignal.timeout(1000), 1024, undefined, undefined, member);
    await assert.rejects(request(true), BadRequestResponse);
    await assert.rejects(request(false), error => !(error instanceof BadRequestResponse) && /400/.test(error.message));
});
