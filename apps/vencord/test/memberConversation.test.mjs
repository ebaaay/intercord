import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime, modules } from "./componentRuntime.mjs";

const alice = "m_" + "A".repeat(43), bob = "m_" + "B".repeat(43), at = "2026-01-02T03:04:05.000Z";
const row = (number, authorId, content) => ({ id: "msg-" + number, authorId, content, createdAt: at });
const text = (id, more) => ({ id, name: id, category: "Text channels", topic: "", type: "text", canSend: true, ...more });

// The real community view, conversation and history hook of a signed-in member.
// The native bridge answers, and the transcript shows which controls it was given.
async function open({ general, older, forum } = {}) {
    const timers = [];
    const ui = createRuntime({ globals: { setTimeout: (call, wait) => timers.push({ call, wait }) } });
    const calls = [], notices = [], messages = [], visit = { ended: 0, checks: 0 };
    const state = { canManage: false, channels: [text("general", general), text("other")], lost: undefined, actions: undefined };
    const session = {
        visit: "visit", memberId: alice, id: "retro", origin: "https://host.test", domain: "host.test",
        disconnect() { visit.ended++; }, check() { visit.checks++; }, renamed() {}
    };
    const wait = queue => new Promise(resolve => queue.push(resolve));
    const { Session } = ui.load("Community.tsx", "Session", {
        api: {
            community: async () => (calls.push(["community"]), {
                id: "retro", origin: session.origin, domain: "host.test", name: "Retro", canSend: true, memberId: alice,
                historyPagination: { version: 1 }, ...!older && { memberMessageActions: { version: 1 } },
                members: [{ id: alice, name: "Alice" }, { id: bob, name: "Bob" }], channels: state.channels
            }),
            async history(...args) {
                calls.push(["history", args[3]]);
                if (args[3] === state.lost) return "revoked";
                return {
                    messages: [row(1, alice, "mine"), row(2, bob, "theirs")], authors: [alice, bob], nextCursor: null,
                    ...!older && { changes: { latest: "0", updated: [], deleted: [], reset: false, canManage: state.canManage } }
                };
            }
        },
        forum,
        directoryLive: {
            watchDirectory(key) {
                calls.push(["directory", key]);
                return wait(notices);
            },
            nextDirectoryUpdate: () => wait(notices), unwatchDirectory() {}
        },
        messageLive: {
            watchMessages(key, channel) {
                calls.push(["watch", key, channel]);
                return wait(messages);
            },
            nextMessages: () => wait(messages),
            unwatchMessages: async (key, channel) => { calls.push(["unwatch", key, channel]); }
        },
        Transcript(props) {
            state.actions = props.actions;
            return null;
        },
        Composer(props) {
            state.draft = props.draft;
            return null;
        },
        GuildSidebar: ({ list }) => list ?? null,
        GuildChannels(props) {
            state.select = props.select;
            return null;
        },
        Announcements: () => null, focusView() {}, refreshWhenShown: () => () => {}
    });
    const show = () => ui.render(Session, { reads: new Map(), address: "host.test", accountId: "1", session, sidebar: {} });
    show();
    await ui.settle();
    const answer = async (queue, notice) => {
        queue.shift()(notice);
        await ui.settle();
    };
    return {
        state, calls, visit, timers, settle: ui.settle,
        async reopen() {
            ui.render(() => null, {});
            await ui.settle();
            show();
            await ui.settle();
        },
        ui, directory: notice => answer(notices, notice), messages: notice => answer(messages, notice),
        of: kind => calls.filter(call => call[0] === kind)
    };
}

test("the open channel gets its notices on the directory's socket, and stops when it is left", async () => {
    const view = await open();
    const [[, key]] = view.of("directory");
    assert.equal(typeof key, "string");
    assert.deepEqual(view.of("watch"), [["watch", key, "general"]]);
    assert.deepEqual(view.of("unwatch"), []);

    // The host hides the channel. The view leaves it for the next one, the
    // visit goes on, and a check finds out whether the session is over too.
    view.state.lost = "general";
    view.state.channels = [text("other")];
    await view.messages("offline");
    await view.messages("refresh");
    assert.deepEqual(view.of("history").at(-1), ["history", "other"]);
    assert.deepEqual(view.of("unwatch"), [["unwatch", key, "general"]]);
    assert.deepEqual(view.of("watch").at(-1), ["watch", key, "other"]);
    assert.equal(view.visit.ended, 0);
    assert.ok(view.visit.checks > 0);
});

test("a forum that the host refuses closes alone, whatever was asked for", async () => {
    const { ForbiddenResponse } = modules["./chat"];
    const thread = { id: "thread-1", channelId: "help", title: "Title", authorId: alice, tags: [], starterId: "fmsg-2",
        pinned: false, locked: false, archived: false, visibility: "public", createdAt: at, activityAt: at };
    const starter = { id: "fmsg-2", authorId: alice, content: "Private words", createdAt: at };
    const press = (ui, label) => ui.button(label).props.onClick();
    const submit = ui => ui.all(({ type }) => type === "form")[0].props.onSubmit({ preventDefault() {} });
    const type = (ui, label, value) => ui.find(label).props.onChange({ target: { value } });
    const enter = ui => ui.all(({ props }) => props.className === "ic-forum-thread")[0].props.onClick();
    for (const act of [
        [view => view.directory("refresh")],
        [({ ui }) => { type(ui, "New thread title", "T"); type(ui, "Starter message", "S"); }, ({ ui }) => submit(ui)],
        [({ ui }) => enter(ui), ({ ui }) => type(ui, "Reply to thread", "R"), ({ ui }) => submit(ui)],
        [({ ui }) => enter(ui), ({ ui }) => press(ui, "Lock")]
    ]) {
        let hidden = false, lists = 0;
        const write = async () => { throw new ForbiddenResponse("Unexpected HTTP status 403"); };
        const view = await open({
            general: { type: "forum", canPost: true, canModerate: true, forum: { guidelines: "Read.", tags: [] } },
            forum: {
                forumList: async () => (lists++, hidden ? "revoked" : { threads: [{ thread, starter }], nextCursor: null }),
                // Older hosts refuse the thread as well.
                forumThread: async () => hidden ? "revoked" : { thread, messages: [starter] },
                forumPost: write, forumReply: write, forumUpdate: write
            }
        });
        assert.match(view.ui.text(), /Private words/);
        assert.equal(lists, 1, "a new directory or render does not read the list again");
        for (const step of act.slice(0, -1)) {
            await step(view);
            await view.settle();
        }
        hidden = true;
        view.state.channels = [text("other")];
        const read = view.of("community").length;
        await act.at(-1)(view);
        await view.settle();
        assert.doesNotMatch(view.ui.text(), /Private words/);
        assert.deepEqual(view.of("history").at(-1), ["history", "other"]);
        assert.equal(view.visit.ended, 0);
        assert.ok(view.visit.checks > 0, "it finds out whether the session is over too");
        assert.ok(view.of("community").length > read, "the channel list is read again");
    }
});

test("the open channel asks for its notices again when the directory's socket opens again", async () => {
    const view = await open();
    const [[, key]] = view.of("directory");
    // As after sleep: the native side has ended both.
    await view.messages("closed");
    await view.directory("closed");
    assert.equal(view.of("watch").length, 1);
    view.timers.find(({ wait }) => wait === 2000).call();
    await view.settle();
    assert.equal(view.of("directory").length, 2);
    assert.deepEqual(view.of("watch"), [["watch", key, "general"], ["watch", key, "general"]]);
    assert.equal(view.visit.ended, 0);
});

test("a change of rights reads the open channel again, and the controls follow both ways", async () => {
    const view = await open();
    assert.equal(view.state.actions.self, alice);
    for (const canManage of [true, false]) {
        view.state.canManage = canManage;
        await view.directory("refresh");
        assert.equal(view.state.actions.removeOthers, canManage);
    }
});

test("a member who may not post keeps edit and delete, without reply", async () => {
    const { state } = await open({ general: { canSend: false } });
    assert.equal(state.actions.reply, undefined);
    assert.deepEqual([typeof state.actions.edit, typeof state.actions.remove], ["function", "function"]);
    const { state: may, settle } = await open(), message = { id: "msg-2", authorId: bob };
    // Shift leaves the author unmentioned, for this reply only.
    for (const [event, quiet] of [[{ shiftKey: true }, true], [{ shiftKey: false }, false], [undefined, false]]) {
        may.actions.reply(message, event);
        await settle();
        assert.deepEqual([may.draft.reply.id, !!may.draft.quiet], ["msg-2", quiet]);
    }
});

test("an older host gets no controls and no request to watch", async () => {
    const view = await open({ older: true });
    assert.ok(!view.state.actions);
    assert.deepEqual(view.of("watch"), []);
});

class Element {
    constructor(role) { this.role = role; }
    closest() { return null; }
    matches(selector) { return selector === '[role="article"]:focus' && this.role === "article"; }
}

// One row with its editor and its delete dialog. Discord's parts are plain elements.
function message({ author = alice, ...more } = {}) {
    const calls = [], dialogs = new Map();
    const ui = createRuntime({ globals: { Element, HTMLTextAreaElement: class {} } });
    let shown = { id: "msg-5", authorId: author, content: "first", createdAt: at }, present = true;
    const saves = [];
    const { DiscordMessage } = ui.load("DiscordMessage.tsx", "DiscordMessage", {
        DiscordMessage: undefined, getIntlMessage: key => key, getUserSettingLazy: () => ({ useSetting: () => false }),
        findByCodeLazy: code => code === "arguments[0]:window," ? () => false : () => ({ id: "1" }),
        ChatMessage: ({ intercord }) => intercord.editor ?? null, IconUtils: { getDefaultAvatarURL: () => "" }, Popout: () => null,
        TextArea: "textarea", escapeFirst: () => () => {},
        openModal(_render, options) {
            const key = "modal-" + (dialogs.size + 1);
            dialogs.set(key, options);
            return key;
        },
        closeModal(key) {
            calls.push("close " + key);
            dialogs.get(key).onCloseCallback();
        }
    });
    const actions = {
        self: alice, reply: item => calls.push("reply " + item.id), remove: async item => { calls.push("remove " + item.id); },
        edit: (item, value) => new Promise((resolve, reject) => saves.push({ from: item.content, value, resolve, reject })), ...more
    };
    const Row = () => present && ui.element(DiscordMessage, {
        ids: { message: () => "1", member: () => "2" }, channel: {}, message: shown, actions, find() {}, groupId: "msg-5",
        restoreFocus() { calls.push("focus"); }
    });
    const show = () => ui.render(Row, {});
    show();
    const root = () => ui.all(({ props }) => props.className === "ic-message")[0];
    const editor = () => ui.all(({ type }) => type === "textarea")[0];
    return {
        calls, saves, dialogs, editor, settle: ui.settle,
        status: () => ui.text(ui.all(({ props }) => props.role === "status")),
        // The same key as the browser and React report it.
        press(key, { target = "article", ...native } = {}) {
            const event = { key, defaultPrevented: false, target: new Element(target), nativeEvent: { key, ...native }, ...native,
                preventDefault() { event.defaultPrevented = true; }, stopPropagation() { event.stopped = true; } };
            root().props.onKeyDownCapture(event);
            show();
            return !!event.stopped;
        },
        type(value) {
            editor().props.onChange(value);
            show();
        },
        save() {
            ui.button("SAVE").props.onClick();
            show();
        },
        becomes(next) {
            shown = { ...shown, ...next };
            show();
        },
        may(next) {
            Object.assign(actions, next);
            show();
        },
        gone() {
            present = false;
            show();
        }
    };
}

test("E, R and Backspace act on the focused message, as in Discord, within the member's rights", () => {
    const mine = message();
    for (const key of ["e", "E"]) {
        const view = message();
        assert.equal(view.press(key), true);
        assert.ok(view.editor());
        // The editor has the keys now.
        assert.equal(view.press("r"), false);
        assert.deepEqual(view.calls, []);
    }
    assert.equal(mine.press("r"), true);
    assert.deepEqual(mine.calls, ["reply msg-5"]);
    assert.equal(mine.press("Backspace"), true);
    assert.equal(mine.dialogs.size, 1);
    for (const [key, more] of [["e", { target: "button" }], ["e", { ctrlKey: true }], ["r", { metaKey: true }], ["r", { altKey: true }],
        ["e", { shiftKey: true }], ["Backspace", { repeat: true }], ["Backspace", { shiftKey: true }], ["r", { isComposing: true }], ["x", {}]])
        assert.equal(mine.press(key, more), false, key + JSON.stringify(more));
    assert.equal(mine.editor(), undefined);
    assert.deepEqual([mine.calls, mine.dialogs.size], [["reply msg-5"], 1]);

    const theirs = message({ author: bob, reply: undefined });
    assert.deepEqual(["e", "r", "Backspace"].map(key => theirs.press(key)), [false, false, false]);
    assert.equal(theirs.press("Delete", { shiftKey: true }), false);
    // Someone who may manage messages deletes them, also without the dialog.
    const managed = message({ author: bob, removeOthers: true });
    assert.deepEqual(["e", "Backspace"].map(key => managed.press(key)), [false, true]);
    assert.equal(managed.dialogs.size, 1);
    assert.equal(managed.press("Delete", { shiftKey: true }), true);
    assert.deepEqual(managed.calls, ["remove msg-5"]);
});

test("the delete dialog closes when the message goes or the right to delete it does", () => {
    const deleted = message();
    deleted.press("Backspace");
    deleted.becomes({ content: "edited" });
    assert.deepEqual(deleted.calls, []);
    deleted.gone();
    assert.deepEqual(deleted.calls, ["close modal-1", "focus"]);

    const demoted = message({ author: bob, removeOthers: true });
    demoted.press("Backspace");
    demoted.may({ removeOthers: false });
    assert.deepEqual(demoted.calls, ["close modal-1", "focus"]);

    // A dialog that was already closed is left alone.
    const kept = message();
    kept.press("Backspace");
    kept.dialogs.get("modal-1").onCloseCallback();
    kept.gone();
    assert.deepEqual(kept.calls, ["focus"]);
});

test("an open editor never puts an old text back unasked", async () => {
    // Nothing typed: the editor goes on from the new text, and saving changes nothing.
    const untouched = message();
    untouched.press("e");
    untouched.becomes({ content: "second" });
    assert.equal(untouched.editor().props.value, "second");
    assert.equal(untouched.status(), "");
    untouched.save();
    assert.equal(untouched.editor(), undefined);
    assert.deepEqual(untouched.saves, []);

    // Something typed: it stays, and the reader is told what saving does.
    const typed = message();
    typed.press("e");
    typed.type("mine");
    assert.equal(typed.status(), "");
    typed.becomes({ content: "second" });
    assert.equal(typed.editor().props.value, "mine");
    assert.match(typed.status(), /changed elsewhere/);
    typed.save();
    assert.deepEqual(typed.saves.map(({ from, value }) => [from, value]), [["second", "mine"]]);
    // Its own save is no such change, also when the answer is lost.
    typed.becomes({ content: "mine" });
    assert.equal(typed.status(), "");
    typed.saves[0].reject(new Error("lost answer"));
    await typed.settle();
    assert.equal(typed.editor().props.value, "mine");
    assert.equal(typed.status(), "");
    typed.save();
    assert.equal(typed.editor(), undefined);
    assert.equal(typed.saves.length, 1);
});

test("an unsent forum post and reply come back after another channel or a new session", async () => {
    const thread = { id: "thread-1", channelId: "help", title: "Title", authorId: alice, tags: [], starterId: "fmsg-2",
        pinned: false, locked: false, archived: false, visibility: "public", createdAt: at, activityAt: at };
    const starter = { id: "fmsg-2", authorId: alice, content: "Details", createdAt: at };
    const forum = {
        forumList: async () => ({ threads: [{ thread, starter }], nextCursor: null }),
        forumThread: async () => ({ thread, messages: [starter] })
    };
    const help = { id: "help", name: "help", category: "Text channels", topic: "", type: "forum", canPost: true, forum: { guidelines: "Hi.", tags: [] } };
    const view = await open({ general: { ...help, id: "general" }, forum });
    const { ui, state } = view;
    const type = async (label, value) => { ui.find(label).props.onChange({ target: { value } }); await ui.settle(); };
    const enter = async () => { ui.all(({ props }) => props.className === "ic-forum-thread")[0].props.onClick(); await ui.settle(); };
    const go = async id => { state.select(state.channels.find(channel => channel.id === id)); await ui.settle(); };
    await type("New thread title", "My title");
    await type("Starter message", "A long first post");
    await enter();
    await type("Reply to thread", "A long reply");
    const check = async () => {
        assert.deepEqual(["New thread title", "Starter message"].map(label => ui.find(label).props.value), ["My title", "A long first post"]);
        await enter();
        assert.equal(ui.find("Reply to thread").props.value, "A long reply");
    };
    await go("other");
    await go("general");
    await check();
    await view.reopen();
    await check();
});

test("a forum post still on its way when the view closes is sent again as the same one", async () => {
    const sent = [];
    const view = await open({
        general: { type: "forum", canPost: true, forum: { guidelines: "Hi.", tags: [] } },
        forum: {
            forumList: async () => ({ threads: [], nextCursor: null }),
            forumPost: (...args) => new Promise((resolve, reject) => sent.push({ nonce: args.find(arg => arg?.nonce).nonce, resolve, reject }))
        }
    });
    const { ui, state } = view;
    const type = async (label, value) => { ui.find(label).props.onChange({ target: { value } }); await ui.settle(); };
    const submit = async () => { void ui.all(({ type }) => type === "form")[0].props.onSubmit({ preventDefault() {} }); await ui.settle(); };
    const go = async id => { state.select(state.channels.find(channel => channel.id === id)); await ui.settle(); };
    await type("New thread title", "My title");
    await type("Starter message", "A first post");
    await submit();
    await view.reopen();
    await submit();
    assert.equal(sent.length, 2);
    assert.equal(sent[1].nonce, sent[0].nonce);
    // The answer comes after leaving, returning and writing something else.
    await go("other");
    await go("general");
    await type("Starter message", "Another post");
    sent[1].resolve({ thread: {} });
    await ui.settle();
    assert.equal(ui.find("Starter message").props.value, "Another post");
});

// The member sends a post, goes to another channel and back, and changes one choice.
for (const [changed, visibility, tag, kept] of [
    ["only the visibility", true, false, true], ["only a tag", false, true, true], ["nothing", false, false, false]
]) test(`a late answer to a forum post ${kept ? "keeps" : "clears"} the form when ${changed} was changed since`, async () => {
    const sent = [];
    const view = await open({
        general: { type: "forum", canPost: true, forum: { guidelines: "Hi.", tags: [{ id: "bug", name: "Bug" }] } },
        forum: {
            forumList: async () => ({ threads: [], nextCursor: null }),
            forumPost: () => new Promise(resolve => sent.push(resolve))
        }
    });
    const { ui, state } = view;
    const type = async (label, value) => { ui.find(label).props.onChange({ target: { value } }); await ui.settle(); };
    const go = async id => { state.select(state.channels.find(channel => channel.id === id)); await ui.settle(); };
    const boxes = () => ui.all(({ props }) => props.type === "checkbox");
    const form = () => [
        ...["New thread title", "Starter message"].map(label => ui.find(label).props.value), ...boxes().map(({ props }) => props.checked)
    ];
    await type("New thread title", "My title");
    await type("Starter message", "A first post");
    void ui.all(({ type }) => type === "form")[0].props.onSubmit({ preventDefault() {} });
    await ui.settle();
    await go("other");
    await go("general");
    const [tagBox, privateBox] = boxes();
    if (tag) tagBox.props.onChange();
    if (visibility) privateBox.props.onChange({ target: { checked: true } });
    await ui.settle();
    sent[0]({ thread: {} });
    await ui.settle();
    assert.deepEqual(form(), kept ? ["My title", "A first post", tag, visibility] : ["", "", false, false]);
});
