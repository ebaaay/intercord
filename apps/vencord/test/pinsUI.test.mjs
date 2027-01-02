import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

const room = {
    address: "community.test", server: { origin: "https://community.test", id: "retro", members: [], memberPins: { version: 1 } },
    session: { visit: "visit", check() {} }, channel: { id: "general", name: "general" }
};
const message = { id: "msg-1", authorId: "m_fixture", content: "a pin", createdAt: "2026-12-01T12:00:00.000Z" };

test("pin writes announce the limit, exact wait, and missing confirmation", async () => {
    const ui = createRuntime(), toasts = [];
    let menu, answer, refreshes = 0;
    const { usePins } = ui.load("PinsPopout.tsx", "usePins", {
        memberPins: { async pin() { return answer(); } },
        showToast: toast => toasts.push(toast.text)
    });
    ui.render(() => {
        menu = usePins(room, [message], true, "0", () => { refreshes++; }, () => {}).menu;
        return null;
    }, {});

    const cases = [
        [() => "full", "This channel has reached the limit of 250 pinned messages."],
        [() => ({ rateLimited: { retryAfterMs: 1000, slowmode: false } }), "Too many requests. Try again in 1 second."],
        [() => ({ rateLimited: { retryAfterMs: 1501, slowmode: false } }), "Too many requests. Try again in 2 seconds."],
        [() => { throw new Error("unavailable"); }, "Couldn’t confirm the pin change. Check pinned messages and try again."]
    ];
    for (const [reply, text] of cases) {
        answer = reply;
        menu.choose(message, { shiftKey: true });
        await ui.settle();
        assert.equal(toasts.at(-1), text);
        assert.equal(menu.state(message.id), "Pin Message");
    }
    assert.equal(refreshes, 4);
});

test("live refresh keeps all displayed pin pages until their replacement is complete", async () => {
    const ui = createRuntime(), calls = [];
    let channelChange = "0";
    const pending = [];
    const entry = (id, content) => ({ message: { ...message, id, content } });
    const { PinList } = ui.load("PinsPopout.tsx", "PinList", {
        MemberAvatar: () => null,
        memberPins: { pins(...args) {
            calls.push(args.at(-1));
            const request = Promise.withResolvers();
            pending.push(request);
            return request.promise;
        } }
    });
    const props = { room, visit: "visit", allowed: true, reading: {}, position: { pages: 1, scroll: 0 }, close() {} };
    const render = () => ui.render(PinList, { ...props, change: channelChange });
    const resolve = async (pins, next) => {
        pending.shift().resolve({ pins, next });
        await ui.settle();
    };
    render();
    await resolve([entry("msg-1", "old first")], "cursor");
    assert.equal(ui.text(ui.find("Unpin message from Member fixture")), "×");
    ui.button("Load more").props.onClick();
    await resolve([entry("msg-2", "old second")]);
    assert.match(ui.text(), /old first.*old second/);

    channelChange = "1";
    render();
    await resolve([entry("msg-1", "new first")], "new cursor");
    assert.match(ui.text(), /old first.*old second/);
    channelChange = "2";
    render();
    assert.deepEqual(calls, [undefined, "cursor", undefined, "new cursor"]);
    await resolve([entry("msg-2", "new second")]);
    assert.match(ui.text(), /new first.*new second/);
    await resolve([entry("msg-1", "final first")], "final cursor");
    assert.match(ui.text(), /new first.*new second/);
    await resolve([entry("msg-2", "final second")]);
    assert.match(ui.text(), /final first.*final second/);
    assert.equal(pending.length, 0);
});

test("an edit keeps the pin mark of a pinned message", async () => {
    const ui = createRuntime();
    let history;
    const { useHistory } = ui.load("history.ts", "useHistory", { api: {
        history: async () => ({ messages: [{ ...message, pinned: true }], authors: [message.authorId], nextCursor: null,
            changes: { latest: "0", updated: [], deleted: [], reset: false, canManage: false, canPin: true } }),
        edit: async (...args) => ({ ...message, content: args[5], editedAt: "2026-12-01T12:01:00.000Z" })
    } });
    const props = { ...room, session: { ...room.session, memberId: message.authorId }, revoked() {},
        refreshDirectory: { current() {} }, beginDelete: () => () => {} };
    ui.render(() => {
        history = useHistory(props);
        return null;
    }, {});
    await ui.settle();
    assert.equal(history.messages[0].pinned, true);
    await history.edit(history.messages[0], "changed");
    await ui.settle();
    assert.equal(history.messages[0].content, "changed");
    assert.equal(history.messages[0].pinned, true);
});

test("a second message can be pinned while the first pin is on its way", async () => {
    const ui = createRuntime(), sent = [], first = Promise.withResolvers();
    let menu;
    const { usePins } = ui.load("PinsPopout.tsx", "usePins", {
        memberPins: { pin(...args) {
            sent.push(args[5]);
            return first.promise;
        } },
        showToast() {}
    });
    const other = { ...message, id: "msg-2" };
    ui.render(() => {
        menu = usePins(room, [message, other], true, "0", () => {}, () => {}).menu;
        return null;
    }, {});
    menu.choose(message, { shiftKey: true });
    menu.choose(message, { shiftKey: true });
    menu.choose(other, { shiftKey: true });
    assert.deepEqual(sent, ["msg-1", "msg-2"], "each message once");
    first.resolve();
    await ui.settle();
});

test("a change of roles keeps Pin Message and its open question until the host says otherwise", async () => {
    const ui = createRuntime(), reads = [], closed = [];
    const { useHistory } = ui.load("history.ts", "useHistory", { api: { history() {
        const read = Promise.withResolvers();
        reads.push(read);
        return read.promise;
    } } });
    const { usePins } = ui.load("PinsPopout.tsx", "usePins", {
        memberPins: {},
        openModal(_render, { onCloseCallback }) {
            gone = onCloseCallback;
            return "question";
        },
        // As in Discord, whoever opened it hears of the end.
        closeModal(key) {
            closed.push(key);
            gone();
        }
    });
    const page = canPin => ({ messages: [message], authors: [message.authorId], nextCursor: null,
        changes: { latest: "0", updated: [], deleted: [], reset: false, canManage: false, canPin } });
    const messageRefresh = { current() {} };
    const place = { ...room, server: { ...room.server, memberMessageActions: { version: 1 } },
        session: { ...room.session, memberId: message.authorId }, messageRefresh, revoked() {}, refreshDirectory: { current() {} }, beginDelete: () => () => {} };
    let menu, gone;
    ui.render(() => {
        const { messages, offline, pinState, refresh } = useHistory(place);
        menu = usePins(place, messages, !offline && pinState?.allowed === true, pinState?.change, refresh, () => {}).menu;
        return null;
    }, {});
    const answer = async (act, value) => {
        reads.shift()[act](value);
        await ui.settle();
    };
    await answer("resolve", page(true));
    assert.equal(menu.state(message.id), "Pin Message");
    menu.choose(message);

    messageRefresh.current();
    await ui.settle();
    assert.equal(reads.length, 1, "a change of roles must ask the host");
    assert.equal(menu.state(message.id), "Pin Message", "the right must stay while the host is asked");
    await answer("resolve", page(true));
    assert.equal(menu.state(message.id), "Pin Message");
    assert.deepEqual(closed, [], "the open question must stay");

    messageRefresh.current();
    await answer("resolve", page(false));
    assert.equal(menu.state(message.id), undefined, "a lost right must go with the answer");
    assert.deepEqual(closed, ["question"]);

    messageRefresh.current();
    await answer("resolve", page(true));
    assert.equal(menu.state(message.id), "Pin Message");
    messageRefresh.current();
    await answer("reject", new Error("unavailable"));
    assert.equal(menu.state(message.id), undefined, "without an answer nothing is offered");
});
