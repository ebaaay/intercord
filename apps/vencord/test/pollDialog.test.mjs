import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";
import { createDom } from "./fakeDom.mjs";

const english = (_hash, text) => text;
const room = { server: { catalogRevision: 1 }, session: { memberId: "m_a" }, channel: { id: "general" } };

// Discord's dialogs, one above the other, each drawn as plain fields and buttons.
function open({ allowed = true } = {}) {
    const dom = createDom(), requests = [], calls = [];
    const ui = createRuntime({ commit: dom.commit, globals: { document: dom.document, requestAnimationFrame: dom.requestAnimationFrame, navigator: { platform: "Linux" } } });
    const h = ui.element, field = type => ({ label, error, inputRef, leading, trailing, showCharacterCount: _, autosize: _a, onChange, ...props }) => [
        h(type, { "aria-label": label, ...props, ref: inputRef, onInput: onChange }), leading?.button, error && h("em", {}, error),
        trailing && h("button", { "aria-label": trailing["aria-label"], onClick: trailing.onClick, ref: trailing.buttonRef })
    ];
    const view = { ui, dom, requests, calls, open: undefined, room, polls: { allowed, create(...args) {
        const request = Promise.withResolvers();
        requests.push({ args: JSON.parse(JSON.stringify(args)), ...request });
        return request.promise;
    } } };
    const modals = [];
    const { usePollDialog, ...errors } = ui.load("PollDialog.tsx", "usePollDialog, PollPosted, RateLimitedResponse", {
        discordText: english, Clickable: ({ innerRef, ...props }) => h("button", { ...props, ref: innerRef }), TextInput: field("input"), TextArea: field("textarea"), findExportedComponentLazy: () => "svg",
        findComponentByCodeLazy: () => ({ checked, label, onChange }) => h("button", { "aria-label": label, "aria-pressed": checked, onClick: () => onChange(!checked) }),
        Choice: ({ label, value, change, options }) => h("select", { "aria-label": label, value, options, onInput: change }), Emoji: ({ emojiName }) => h("i", {}, emojiName),
        ReactionPicker: ({ choose, close }) => h("button", { "aria-label": "pizza", onClick: () => { choose("🍕"); close(); } }),
        Popout: Object.assign(({ children, shouldShow, renderPopout }) => [children[0]({}), shouldShow && renderPopout()], { Animation: {} }),
        Menu: { Menu: ({ children }) => children, MenuGroup: ({ children }) => children, MenuItem: ({ label, action }) => h("button", { "aria-label": label, onClick: action }) },
        Modal: ({ title, subtitle, notice, actions, actionBarInput, children, onClose }) => h("section", { "aria-label": title }, notice && h("b", {}, notice.message), subtitle, children, actionBarInput,
            ...actions.map(({ text, onClick, disabled, autoFocus }) => h("button", { "aria-label": text, onClick, "aria-disabled": disabled, autoFocus })), h("button", { "aria-label": "Close " + title, onClick: onClose })),
        openModal(render, options) {
            const key = "modal-" + modals.length;
            modals.push({ key, render, options });
            view.draw();
            return key;
        },
        closeModal(key) {
            const at = modals.findIndex(modal => modal.key === key);
            if (at < 0) return;
            const [{ options }] = modals.splice(at, 1);
            options?.onCloseCallback?.();
            view.stale = true;
        },
        whenPopupsClosed: (_document, then) => then()
    });
    const close = key => { const modal = modals.find(entry => entry.key === key); if (modal) { modals.splice(modals.indexOf(modal), 1); modal.options?.onCloseCallback?.(); } };
    const Host = ({ polls, room, gone }) => gone ? null : h(({ polls, room }) => {
        view.open = usePollDialog(room, polls, () => calls.push("sent"), () => calls.push("focus"));
        return null;
    }, { polls, room });
    const All = props => [h(Host, props), ...modals.map(({ key, render }) => h("div", { key }, render({ transitionState: 1, onClose: () => close(key) })))];
    Object.assign(view, {
        errors,
        draw: () => ui.render(All, { polls: view.polls, room: view.room, gone: view.gone }),
        // Twice, because a dialog hears of a change after the channel was drawn.
        async settle() { await ui.settle(); view.draw(); view.draw(); await ui.settle(); },
        find: name => ui.find(name),
        async click(name) { assert.ok(ui.find(name), "no " + name); ui.find(name).props.onClick(); await view.settle(); },
        async write(name, text) { ui.find(name).props.onInput(text); await view.settle(); },
        async key(name, key, more) {
            const seen = [], event = { key, nativeEvent: {}, preventDefault: () => seen.push("prevented"), stopPropagation: () => seen.push("stopped"), ...more };
            ui.find(name).props.onKeyDown(event);
            if (!seen.includes("stopped")) ui.all(({ props }) => props.className === "ic-poll-form")[0].props.onKeyDown(event);
            await view.settle();
        },
        focused: () => dom.focused === dom.body ? "page" : dom.focused.getAttribute("aria-label") ?? "Add another answer",
        dialogs: () => modals.length, title: () => modals.at(-1)?.options, notes: type => ui.all(node => node.type === type).map(node => ui.text(node)),
        fields: () => ui.all(({ props }) => /^Answer \d+$/.test(props["aria-label"])).map(({ props }) => props.value)
    });
    view.draw();
    view.open();
    view.draw();
    return view;
}

async function filled() {
    const view = open();
    await view.write("Question", "Which\none?");
    await view.write("Answer 1", " This ");
    return view;
}

test("the dialog starts like Discord's and sends only what was written", async () => {
    const view = await filled();
    assert.deepEqual([view.find("Question").props.autoFocus, view.find("Post").props.autoFocus], [true, false], "Discord's window prefers its button");
    assert.deepEqual([view.fields(), view.find("Duration").props.value], [[" This ", ""], 24]);
    assert.deepEqual(Array.from(view.find("Duration").props.options, ({ label }) => label), ["1 hour", "4 hours", "8 hours", "24 hours", "3 days", "1 week", "2 weeks"]);
    assert.deepEqual([view.find("Question").props.maxLength, view.find("Answer 1").props.maxLength], [300, 55]);
    await view.click("Add emoji, answer 1");
    await view.click("pizza");
    assert.equal(view.focused(), "Update emoji, 🍕, answer 1");
    await view.click("Allow Multiple Answers");
    await view.write("Duration", 168);
    await view.click("Post");
    assert.deepEqual(view.requests[0].args[0], { question: "Which one?", multiple: true, hours: 168, answers: [{ text: "This", emoji: "🍕" }] });
    await view.click("Post");
    assert.equal(view.requests.length, 1, "one request at a time");
    view.requests[0].resolve();
    await view.settle();
    assert.deepEqual([view.dialogs(), view.calls.sort()], [0, ["focus", "sent"]]);
});

test("answers are added and removed up to ten, and the focus follows", async () => {
    const view = open();
    await view.write("Answer 1", "a");
    await view.key("Answer 1", "Enter");
    assert.equal(view.focused(), "Answer 2");
    await view.key("Answer 2", "Enter");
    assert.equal(view.fields().length, 2, "an empty last answer adds none");
    await view.write("Answer 2", "b");
    await view.key("Answer 2", "Enter", { nativeEvent: { isComposing: true } });
    assert.equal(view.fields().length, 2, "Enter belongs to the input method");
    await view.key("Answer 2", "Enter");
    assert.deepEqual([view.fields().length, view.focused()], [3, "Answer 3"]);
    for (let i = 0; i < 7; i++) view.ui.button("Add another answer").props.onClick(), await view.settle();
    assert.equal(view.fields().length, 10);
    assert.equal(view.ui.button("Add another answer"), undefined);
    await view.click("Remove answer 1");
    assert.deepEqual(view.fields().slice(0, 2), ["b", ""]);
    assert.match(view.focused(), /^Remove answer/);
    for (let i = 0; i < 8; i++) await view.click("Remove answer 2");
    assert.deepEqual([view.fields(), view.find("Remove answer 1"), view.focused()], [["b"], undefined, "Add another answer"]);
    await view.key("Answer 1", "e", { ctrlKey: true });
    assert.ok(view.find("pizza"), "Ctrl+E opens the picker");
});

test("missing texts are named and focused before anything is sent", async () => {
    const view = open();
    await view.click("Post");
    assert.deepEqual(view.notes("em"), ["Oops, you forgot something. Please add a question.", "Oops, you forgot something. Please add at least one answer."]);
    assert.equal(view.focused(), "Question");
    await view.write("Question", "Which?");
    await view.write("Answer 1", "This");
    await view.click("Add emoji, answer 2");
    await view.click("pizza");
    await view.key("Answer 1", "Enter", { ctrlKey: true });
    assert.deepEqual([view.notes("em"), view.focused()], [["Don’t leave the answer field hanging! Please add some text."], "Answer 2"]);
    await view.click("Update emoji, 🍕, answer 2");
    await view.click("Remove Emoji");
    await view.key("Answer 1", "Enter", { ctrlKey: true });
    assert.deepEqual(view.requests.map(({ args }) => args[0].answers), [[{ text: "This" }]]);
});

test("a refused or unclear post keeps the text, and the same nonce posts it only once", async () => {
    const view = await filled();
    const { AutoModBlock } = view.ui.load("autoModBlock.ts", "AutoModBlock");
    async function fail(error) {
        await view.click("Post");
        view.requests.at(-1).reject(error);
        await view.settle();
        assert.deepEqual([view.dialogs(), view.fields()[0]], [1, " This "]);
        return view.notes("b")[0];
    }
    assert.match(await fail(new Error("Unexpected HTTP status 403")), /refused this poll/);
    assert.match(await fail(new Error("timed out")), /posted only once/);
    await view.write("Answer 2", "That");
    assert.match(await fail(new Error("timed out")), /posted only once/);
    assert.match(await fail(new Error("Unexpected HTTP status 403")), /Couldn’t confirm/, "an earlier attempt may be there");
    const sent = view.requests.map(({ args }) => args);
    assert.deepEqual(sent.map(([, , again]) => again), [false, false, true, true]);
    assert.equal(new Set(sent.map(([, nonce]) => nonce)).size, 1, "also after a change, or two polls could be posted");
    assert.ok(AutoModBlock);
});

test("a poll that was posted after all gets a new nonce, and a wait or a running post blocks the keys", async () => {
    const view = await filled(), { PollPosted, RateLimitedResponse } = view.errors;
    await view.click("Post");
    await view.click("Close Create a Poll");
    assert.deepEqual([view.dialogs(), !!view.find("Are you sure?")], [1, false], "it stays while it is posted");
    view.requests[0].reject(new PollPosted("posted"));
    await view.settle();
    assert.match(view.notes("b")[0], /already posted/);
    await view.click("Post");
    const [first, second] = view.requests.map(({ args }) => args);
    assert.notEqual(first[1], second[1]);
    assert.equal(second[2], false);
    view.requests[1].reject(new RateLimitedResponse({ retryAfterMs: 60_000, slowmode: true }));
    await view.settle();
    await view.key("Answer 1", "Enter", { ctrlKey: true });
    assert.equal(view.requests.length, 2);
    await view.click("Close Create a Poll");
    await view.click("Exit");
    view.open();
    await view.settle();
    assert.deepEqual([view.dialogs(), view.fields()], [1, ["", ""]], "it opens again");
});

test("a right that goes away, or a timeout, stops the post and keeps the text until it comes back", async () => {
    const view = await filled();
    view.polls = { ...view.polls, allowed: false };
    await view.settle();
    assert.match(view.notes("b")[0], /can’t create polls in this channel anymore/);
    assert.equal(view.find("Post").props["aria-disabled"], true);
    await view.click("Post");
    await view.key("Answer 1", "Enter", { ctrlKey: true });
    view.polls = { ...view.polls, allowed: true };
    view.room = { ...room, server: { ...room.server, timedOutUntil: 5 } };
    await view.settle();
    assert.match(view.notes("b")[0], /timed out/);
    await view.click("Post");
    assert.equal(view.requests.length, 0);
    view.room = room;
    await view.settle();
    assert.deepEqual([view.notes("b"), view.fields()[0], view.find("Question").props.value], [[], " This ", "Which one?"]);
    await view.click("Post");
    assert.equal(view.requests.length, 1);
});

test("closing asks first if something was typed, and leaving the channel closes everything", async () => {
    const empty = open();
    await empty.click("Close Create a Poll");
    assert.equal(empty.dialogs(), 0);
    const view = await filled();
    await view.click("Close Create a Poll");
    assert.ok(view.find("Are you sure?"));
    await view.click("Back to editing");
    assert.deepEqual([view.dialogs(), view.fields()[0]], [1, " This "]);
    view.title().onCloseRequest();
    await view.settle();
    await view.click("Exit");
    assert.equal(view.dialogs(), 0);
    const left = await filled();
    await left.click("Close Create a Poll");
    left.gone = true;
    await left.settle();
    await left.settle();
    assert.equal(left.dialogs(), 0);
});

test("the plus button opens a menu, and uploading stays one double click away", async () => {
    const ui = createRuntime(), done = [];
    const { AttachMenu } = ui.load("AttachMenu.tsx", "AttachMenu", {
        discordText: english, findExportedComponentLazy: () => "svg", Popout: Object.assign(({ children, shouldShow, renderPopout }) => [children[0](), shouldShow && renderPopout()], { Animation: {} }),
        Menu: { Menu: ({ children }) => children, MenuGroup: ({ children }) => children, MenuItem: ({ label, action, disabled }) => ui.element("button", { "aria-label": label, onClick: action, "aria-disabled": disabled }) }
    });
    const props = { disabled: false, upload: () => done.push("upload"), createPoll: () => done.push("poll") };
    const plus = () => ui.find("More message options").props;
    ui.render(AttachMenu, props);
    assert.deepEqual([plus()["aria-expanded"], ui.find("Create Poll")], [false, undefined]);
    plus().onClick();
    await ui.settle();
    ui.find("Create Poll").props.onClick();
    ui.find("Upload a File").props.onClick();
    plus().onDoubleClick();
    await ui.settle();
    assert.deepEqual([done, plus()["aria-expanded"]], [["poll", "upload", "upload"], false]);
    ui.render(AttachMenu, { ...props, full: true });
    plus().onClick();
    await ui.settle();
    assert.deepEqual(["Upload a File", "Create Poll"].map(name => !!ui.find(name).props["aria-disabled"]), [true, false], "no more files fit, a poll does");
    plus().onClick();
    await ui.settle();
    ui.render(AttachMenu, { ...props, upload: undefined, disabled: true });
    plus().onClick();
    plus().onDoubleClick();
    await ui.settle();
    assert.equal(ui.find("Create Poll"), undefined);
});

test("only the author ends a running poll, after a question that closes with the poll", async () => {
    const ui = createRuntime(), ended = [], modals = new Map();
    let end;
    const { useEndPoll } = ui.load("EndPoll.tsx", "useEndPoll", {
        discordText: english, getIntlMessage: name => name, openModal(render, options) { modals.set("key", { render, options }); return "key"; },
        closeModal(key) { modals.get(key)?.options.onCloseCallback(); modals.delete(key); }
    });
    const poll = { ended: false, endsAt: new Date(Date.now() + 60_000).toISOString() };
    const polls = { allowed: true, async end(message) { ended.push(message.id); if (ended.length === 1) throw new Error("lost"); } };
    const show = (more, given = polls) => ui.render(({ poll, polls }) => { end = useEndPoll({ id: "msg-1", poll }, polls); return null; }, { poll: { ...poll, ...more }, polls: given });
    show({}, null);
    assert.equal(end, undefined);
    show({ endsAt: new Date(Date.now() - 1).toISOString() });
    assert.equal(end, undefined, "over by the clock");
    show();
    end();
    const dialog = createRuntime();
    let closed = 0;
    const { EndPollConfirmation } = dialog.load("EndPoll.tsx", "EndPollConfirmation", {
        discordText: english, getIntlMessage: name => name, Modal: ({ notice, actions }) => [notice?.message, ...actions.map(({ text, onClick }) => dialog.element("button", { "aria-label": text, onClick }))]
    });
    dialog.render(EndPollConfirmation, { modal: { onClose() { closed++; } }, end: modals.get("key").render({}).props.end });
    dialog.find("Okay").props.onClick();
    await dialog.settle();
    assert.deepEqual([ended.length, closed, dialog.text()], [1, 0, "INLINE_NOTICE_GENERIC_ERROR"]);
    dialog.find("Okay").props.onClick();
    await dialog.settle();
    assert.deepEqual([ended.length, closed], [2, 1]);
    show({ ended: true });
    assert.deepEqual([modals.size, end], [0, undefined]);
});
