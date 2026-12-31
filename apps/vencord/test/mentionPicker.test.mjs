import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime, modules } from "./componentRuntime.mjs";
import { createDom } from "./fakeDom.mjs";

const { mentionNames, mentionWire } = modules["./mentions"];
const member = (letter, discordId, name) => ({ id: "m_" + letter.repeat(43), discordId, name, role: "", color: "", roleIds: [] });
const ann = member("a", "11", "Ann Reef"), bo = member("b", "12", "Bo"), cy = member("c", "13", "Cy");
const roles = [{ id: "mods", discordId: "21", name: "Divers", color: null, position: 1, hoist: false }];
const message = { id: "msg-1", authorId: bo.id, content: "Question", createdAt: "2026-12-01T12:00:00.000Z" };

// The composer with its plain text box, which stands in for Discord's editor.
function composer({ canMentionAll = true, mentions = true, draft = {} } = {}) {
    const dom = createDom(), sent = [];
    const ui = createRuntime({ commit(tree) {
        dom.commit(tree);
        const box = view.box();
        // As in a browser, a new value puts the caret at its end.
        const { value } = box?.props ?? {};
        if (box && box.value !== value) Object.assign(box, { value, selectionStart: value.length, selectionEnd: value.length });
    }, globals: { document: dom.document, requestAnimationFrame: dom.requestAnimationFrame } });
    const { Composer } = ui.load("Composer.tsx", "Composer", {
        Tooltip: ({ children }) => children[0]({}), findExportedComponentLazy: () => "i", MemberAvatar: () => null,
        discordText: (_hash, english) => english, i18n: { t: {}, intl: { formatToPlainString: () => "Replying" } }, getIntlMessageFromHash: hash => hash
    });
    const view = {
        dom, sent, draft: { text: "", plain: true, ...draft },
        names: mentions ? mentionNames({ members: [ann, bo, cy], roles }, cy.id) : undefined,
        box: () => dom.body.querySelector("textarea"),
        options: () => dom.body.querySelectorAll('[role="option"]').map(option => [ui.text(ui.all(({ props }) => props.id === option.id)[0]), option.props["aria-selected"]]),
        render() {
            ui.render(Composer, {
                room: { channel: { id: "general", name: "general", type: "text", canMentionAll }, server: { canSend: true, members: [ann, bo, cy] }, session: { memberId: cy.id, visit: "v" }, names: view.names },
                messages: [message], people: [ann, bo, cy], draft: view.draft, sent() {},
                async send(next) { sent.push(mentionWire(next.text, next.picked)); },
                update(change) { view.draft = typeof change === "function" ? change(view.draft) : change; }
            });
        },
        async type(text) {
            const box = view.box();
            box.focus();
            Object.assign(box, { value: text, selectionStart: text.length, selectionEnd: text.length, setSelectionRange: (from, to) => Object.assign(box, { selectionStart: from, selectionEnd: to }) });
            box.props.onChange({ target: box });
            view.render();
            await ui.settle();
        },
        // Returns whether the key went on to the text box and the community.
        async press(key, more = {}) {
            const calls = [], target = view.box();
            const event = { key, target, nativeEvent: { isComposing: false }, preventDefault: () => calls.push("prevented"), stopPropagation: () => calls.push("stopped"), ...more };
            dom.body.querySelector(".ic-composer").props.onKeyDownCapture(event);
            const passed = !calls.includes("stopped");
            if (passed) target.props.onKeyDown(event);
            await ui.settle();
            view.render();
            await ui.settle();
            dom.frame();
            return passed;
        }
    };
    view.render();
    view.ui = ui;
    return view;
}

test("arrows choose, Enter and Tab insert the name, and the ID is what is sent", async () => {
    const view = composer();
    await view.type("hi @");
    assert.deepEqual(view.options().map(([text, selected]) => [text.replace(/Notify.*/, ""), selected]),
        [["Bo", true], ["Ann Reef", false], ["Cy", false], ["@everyone", false], ["@Divers", false]], "the last writer comes first");
    const box = view.box();
    assert.deepEqual(["aria-expanded", "aria-controls", "aria-activedescendant", "aria-autocomplete"].map(name => box.getAttribute(name)),
        ["true", "ic-mention-list", "ic-mention-list-0", "list"]);
    assert.equal(view.dom.body.querySelector("#ic-mention-list").getAttribute("role"), "listbox");
    assert.equal(await view.press("ArrowUp"), false);
    assert.equal(box.getAttribute("aria-activedescendant"), "ic-mention-list-4", "up from the first is the last");
    await view.press("ArrowDown");
    await view.press("ArrowDown");
    assert.equal(box.getAttribute("aria-activedescendant"), "ic-mention-list-1");
    assert.equal(await view.press("Tab"), false);
    assert.equal(view.draft.text, "hi @Ann Reef ");
    assert.equal(box.selectionStart, view.draft.text.length);
    assert.deepEqual([view.options().length, box.getAttribute("aria-activedescendant"), box.getAttribute("aria-expanded")], [0, null, null]);

    await view.type("hi @Ann Reef @di");
    assert.equal(view.options().length, 1);
    await view.press("Enter", { repeat: true });
    assert.equal(view.draft.text, "hi @Ann Reef @di", "a held Enter does not pick");
    assert.equal(await view.press("Enter"), false);
    assert.equal(view.sent.length, 0, "the Enter that picks does not send");
    await view.press("Enter");
    assert.deepEqual(view.sent, ["hi <@11> <@&21> "]);
});

test("Escape closes only the list, and a finished name needs no key but the space", async () => {
    const view = composer({ draft: { reply: message } });
    await view.type("@b");
    assert.equal(view.options().length, 1);
    assert.equal(await view.press("Escape"), false, "the key must not reach the community");
    assert.equal(view.options().length, 0);
    assert.ok(view.draft.reply, "the reply stays until the next Escape");
    view.dom.body.querySelector(".ic-composer").props.onKeyUp();
    view.render();
    assert.equal(view.options().length, 0, "it stays closed for this word");
    await view.type("@bo");
    assert.equal(view.options().length, 1);
    await view.press(" ");
    assert.deepEqual(structuredClone([view.draft.text, view.draft.picked]), ["@Bo ", [{ label: "@Bo", token: "<@12>" }]]);
    await view.press("Escape");
    assert.equal(view.draft.reply, undefined);
    assert.equal(await view.press("Escape"), true, "without a list or a reply it goes on");
});

test("other keys, an open word composition and text that is no mention leave the box alone", async () => {
    const view = composer();
    await view.type("@a");
    for (const [key, more] of [["Enter", { shiftKey: true }], ["Enter", { nativeEvent: { isComposing: true } }], ["ArrowLeft"], ["b"], ["ArrowDown", { altKey: true }]]) {
        assert.equal(await view.press(key, { ...more, preventDefault() {} }), true, key);
    }
    assert.equal(view.draft.text, "@a");
    for (const text of ["a@b", "@nobody", "plain", "@Ann "]) {
        await view.type(text);
        assert.equal(view.options().length, 0, text);
    }
});

test("only whoever may mention everyone is offered it, and an older host offers nothing", async () => {
    const limited = composer({ canMentionAll: false });
    await limited.type("@");
    assert.deepEqual(limited.options().map(([text]) => text), ["Bo", "Ann Reef", "Cy"]);
    await limited.type("@ever");
    assert.equal(limited.options().length, 0);
    const old = composer({ mentions: false, draft: { reply: message } });
    await old.type("@");
    assert.equal(old.options().length, 0);
    assert.equal(old.box().getAttribute("aria-expanded"), null);
    assert.equal(old.dom.body.querySelectorAll('[role="switch"]').length, 0);
});

test("the reply switch starts on, turns off, and is not there for one's own message", () => {
    const view = composer({ draft: { reply: message, text: "x", failedNonce: "n" } });
    const toggle = () => view.dom.body.querySelector('[role="switch"]');
    assert.deepEqual([toggle().getAttribute("aria-checked"), toggle().getAttribute("aria-label")], ["true", "Mention Bo"]);
    toggle().props.onClick();
    view.render();
    assert.deepEqual([toggle().props["aria-checked"], view.draft.quiet, view.draft.failedNonce], [false, true, "n"], "a retry stays the same post");
    toggle().props.onClick();
    assert.equal(view.draft.quiet, false);
    assert.equal(composer({ draft: { reply: { ...message, authorId: cy.id } } }).dom.body.querySelectorAll('[role="switch"]').length, 0);
});

test("the limit counts what is sent, not the names", async () => {
    const picked = [{ label: "@Bo", token: "<@12>" }];
    const view = composer({ draft: { text: "@Bo " + "x".repeat(1995), picked } });
    await view.press("Enter");
    assert.deepEqual(view.sent, [], "2,001 characters with the ID");
    view.draft = { ...view.draft, text: "@Bo " + "x".repeat(1994) };
    view.render();
    await view.press("Enter");
    assert.equal(view.sent[0].length, 2000);
});
