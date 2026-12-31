import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

const alice = "m_" + "A".repeat(43), bob = "m_" + "B".repeat(43), at = "2026-01-02T03:04:05.000Z";
const stub = () => {};
const row = (number, authorId = bob) => ({ id: "msg-" + number, authorId, content: "text " + number, createdAt: at });

class Element {
    closest() { return null; }
    matches(selector) { return selector === '[role="article"]:focus'; }
}

// The real conversation, history hook, transcript and rows of a signed-in member.
// The host has 120 messages, and Alice wrote 71, the oldest of the newest page, 72 and 110.
async function open() {
    const timers = new Map(), reads = [], edits = [];
    const host = { key: "a", rows: Array.from({ length: 120 }, (_, i) => row(i + 1, [71, 72, 110].includes(i + 1) ? alice : bob)), log: [] };
    let next = 1;
    const ui = createRuntime({ globals: {
        Element, HTMLTextAreaElement: class {}, Intl,
        setTimeout: run => { timers.set(next, run); return next++; }, clearTimeout: id => timers.delete(id)
    } });
    const { DiscordMessage } = ui.load("DiscordMessage.tsx", "DiscordMessage", {
        getIntlMessage: key => key, getUserSettingLazy: () => ({ useSetting: () => false }),
        findByCodeLazy: code => code === "arguments[0]:window," ? () => false : () => ({ id: "1" }),
        ChatMessage: ({ intercord }) => intercord.editor ?? null, IconUtils: { getDefaultAvatarURL: () => "" }, Popout: () => null,
        TextArea: "textarea", escapeFirst: () => stub
    });
    const { Transcript } = ui.load("Transcript.tsx", "Transcript", {
        DiscordMessage, AccessibilityStore: {}, useStateFromStores: () => 16, findByCodeLazy: () => () => false, observeReadTail: () => stub
    });
    const { useHistory } = ui.load("history.ts", "useHistory", { refreshWhenShown: () => stub, api: {
        async history(...args) {
            const [cursor, since] = args.slice(5);
            reads.push(cursor);
            const [key, first] = cursor?.split(":") ?? [host.key, Infinity];
            if (key !== host.key) return "expired";
            const below = host.rows.filter(({ id }) => Number(id.slice(4)) < Number(first)), messages = below.slice(-50);
            const touched = since === undefined || host.reset ? [] : [...new Set(host.log.slice(Number(since)))];
            const now = id => host.rows.find(message => message.id === id);
            return {
                messages, authors: [alice, bob], nextCursor: below.length > 50 ? host.key + ":" + messages[0].id.slice(4) : null,
                changes: { latest: String(host.log.length), canManage: false, reset: !!host.reset,
                    updated: touched.map(now).filter(Boolean), deleted: touched.filter(id => !now(id)) }
            };
        },
        async edit(...args) {
            edits.push([args[4], args[5]]);
            const message = host.rows.find(({ id }) => id === args[4]);
            Object.assign(message, { content: args[5], editedAt: at });
            host.log.push(args[4]);
            return { ...message };
        }
    } });
    const { Conversation } = ui.load("Conversation.tsx", "Conversation", {
        Transcript, useHistory, Composer: () => null, Announcements: () => null,
        usePins: () => ({}), useMemberSearch: () => ({ enabled: false })
    });
    const session = { visit: "visit", memberId: alice, check: stub, disconnect: stub };
    const server = { origin: "https://host.test", id: "retro", canSend: true, memberMessageActions: { version: 1 },
        members: [{ id: alice, name: "Alice" }, { id: bob, name: "Bob" }] };
    const ids = { message: (_channel, id) => id, member: id => id }, refreshDirectory = { current: stub }, attachmentReceipts = new WeakMap();
    const show = (channel = "general") => ui.render(Conversation, {
        key: channel, markRead: stub, update: stub, toggle: stub, expanded: false, draft: { text: "" },
        room: { address: "host.test", ids, session, server: { ...server }, revoked: stub, refreshDirectory, attachmentReceipts, beginDelete: () => stub,
            channel: { id: channel, name: channel, type: "text", canSend: true } }
    });
    show();
    await ui.settle();
    const editors = () => ui.all(({ type }) => type === "textarea");
    const older = () => ui.all(({ type, props }) => type === "button" && "aria-disabled" in props)[0];
    return {
        host, server, reads, edits, show, settle: ui.settle,
        shown: () => ui.all(({ type }) => type === "li").map(({ props }) => Number(props.id.slice(12))),
        text: () => editors().map(({ props }) => props.value),
        // The row that the open editor is in.
        editing: () => ui.all(({ type }) => type === "li").filter(node => ui.all(({ type }) => type === "textarea", node).length)
            .map(({ props }) => Number(props.id.slice(12))),
        press(number, key) {
            const item = ui.all(({ props }) => props.id === "ic-post-msg-" + number)[0];
            ui.all(({ props }) => props.className === "ic-message", item)[0].props.onKeyDownCapture({
                key, target: new Element(), nativeEvent: { key }, preventDefault: stub, stopPropagation: stub
            });
            return ui.settle();
        },
        type(value) { editors()[0].props.onChange(value); return ui.settle(); },
        click(label) { ui.button(label).props.onClick(); return ui.settle(); },
        loadOlder() { older().props.onClick(); return ui.settle(); },
        post(count) { for (let i = 0; i < count; i++) host.rows.push(row(Number(host.rows.at(-1).id.slice(4)) + 1)); },
        remove(number) {
            host.rows = host.rows.filter(({ id }) => id !== "msg-" + number);
            host.log.push("msg-" + number);
        },
        poll() {
            const due = [...timers.values()];
            timers.clear();
            for (const run of due) run();
            return ui.settle();
        }
    };
}
const range = (first, last) => Array.from({ length: last - first + 1 }, (_, i) => first + i);

test("new messages do not push out the message that is being edited", async () => {
    const view = await open();
    assert.deepEqual(view.shown(), range(71, 120));
    await view.press(71, "e");
    await view.type("half an answer");
    view.post(1);
    await view.poll();
    assert.deepEqual([view.text(), view.editing()], [["half an answer"], [71]]);
    // Many more, but never more than a page between two reads.
    for (let i = 0; i < 3; i++) {
        view.post(40);
        await view.poll();
    }
    assert.deepEqual(view.shown(), range(71, 241));
    assert.deepEqual([view.text(), view.editing()], [["half an answer"], [71]]);

    // The older pages go on below the oldest row, without a gap.
    await view.loadOlder();
    assert.equal(view.reads.at(-1), "a:71");
    assert.deepEqual(view.shown(), range(21, 241));
    await view.click("SAVE");
    assert.deepEqual(view.edits, [["msg-71", "half an answer"]]);
    assert.deepEqual(view.text(), []);
});

test("closing one of two editors keeps the row of the other", async () => {
    const view = await open();
    await view.press(71, "e");
    await view.press(72, "e");
    assert.deepEqual(view.editing(), [71, 72]);
    await view.click("CANCEL");
    view.post(30);
    await view.poll();
    assert.deepEqual([view.editing(), view.text()], [[72], ["text 72"]]);
});

test("after the edit the list is the newest page again, and older messages follow it", async () => {
    for (const end of ["SAVE", "CANCEL"]) {
        const view = await open();
        await view.press(71, "e");
        await view.type("new");
        view.post(30);
        await view.poll();
        assert.deepEqual(view.shown(), range(71, 150));
        await view.click(end);
        assert.deepEqual(view.edits, end === "SAVE" ? [["msg-71", "new"]] : []);
        await view.poll();
        assert.deepEqual(view.shown(), range(101, 150));
        await view.loadOlder();
        assert.deepEqual(view.shown(), range(51, 150));
    }
});

test("an edit ends with its message, also outside the newest page, and never moves to another", async () => {
    const view = await open();
    await view.press(71, "e");
    await view.type("lost");
    view.post(5);
    await view.poll();
    view.remove(71);
    await view.poll();
    assert.deepEqual(view.text(), []);
    assert.equal(view.shown().includes(71), false);
    // Nothing holds the rows any more.
    await view.poll();
    assert.deepEqual(view.shown(), range(76, 125));
    assert.deepEqual(view.edits, []);
});

test("losing the right to edit or leaving the channel ends the edit and lets the rows go", async () => {
    const view = await open();
    await view.press(71, "e");
    await view.type("lost");
    view.post(5);
    await view.poll();
    view.server.timedOutUntil = "2026-01-03T00:00:00.000Z";
    view.show();
    await view.settle();
    assert.deepEqual(view.text(), []);
    await view.poll();
    assert.deepEqual(view.shown(), range(76, 125));

    const left = await open();
    await left.press(71, "e");
    await left.type("lost");
    left.show("other");
    await left.settle();
    assert.deepEqual(left.text(), []);
    left.post(5);
    await left.poll();
    assert.deepEqual(left.shown(), range(76, 125));
});

test("a gap, a reset or a lost place starts the list again, also during an edit", async () => {
    const gap = await open();
    await gap.press(71, "e");
    gap.post(51);
    await gap.poll();
    assert.deepEqual(gap.shown(), range(122, 171));
    await gap.loadOlder();
    assert.deepEqual(gap.shown(), range(72, 171));

    // The host cannot say any more what became of the rows outside its newest page.
    const forgotten = await open();
    await forgotten.press(71, "e");
    forgotten.post(5);
    await forgotten.poll();
    forgotten.remove(71);
    forgotten.host.reset = true;
    await forgotten.poll();
    assert.deepEqual([forgotten.shown(), forgotten.text()], [range(76, 125), []]);

    const expired = await open();
    await expired.press(71, "e");
    expired.post(5);
    await expired.poll();
    expired.host.key = "b";
    await expired.loadOlder();
    assert.deepEqual(expired.shown(), range(76, 125));
    await expired.loadOlder();
    assert.deepEqual(expired.shown(), range(26, 125));

    // Only that one restart ignores an open editor.
    const later = await open();
    later.host.key = "b";
    await later.loadOlder();
    assert.deepEqual(later.shown(), range(71, 120));
    await later.press(110, "e");
    for (let i = 0; i < 3; i++) {
        later.post(40);
        await later.poll();
    }
    assert.deepEqual([later.editing(), later.text()], [[110], ["text 110"]]);
});
