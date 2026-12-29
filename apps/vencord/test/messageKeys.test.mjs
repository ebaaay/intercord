import assert from "node:assert/strict";
import test from "node:test";
import { deliverDraft } from "../plugin/draft.ts";
import { escapeFirst, handleSearchKey, handleSubmitKey, quickDelete, scrollPage } from "../plugin/messageKeys.ts";
import { workspace } from "./escapeFixture.mjs";

test("Page Up and Page Down scroll the community's own view before Discord cancels them", () => {
    const press = (key, { select = false, outside = false, scroller = true, ...modifiers } = {}) => {
        const events = [];
        const view = { clientHeight: 500, scrollBy: ({ top }) => events.push(top) };
        scrollPage({
            key, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...modifiers,
            target: { matches: selector => select && selector === "select" },
            currentTarget: { contains: () => !outside, querySelector: selector => scroller && selector === ".ic-scroller" ? view : null },
            preventDefault: () => events.push("prevented"), stopPropagation: () => events.push("stopped")
        });
        return events;
    };
    assert.deepEqual(press("PageUp"), ["prevented", "stopped", -450]);
    assert.deepEqual(press("PageDown"), ["prevented", "stopped", 450]);
    for (const options of [{ select: true }, { outside: true }, { scroller: false }, { ctrlKey: true }, { shiftKey: true }]) assert.deepEqual(press("PageUp", options), []);
    assert.deepEqual(press("Home"), []);
});

test("Shift+Delete only applies to the focused message row", () => {
    const target = (role, focused = true) => ({
        matches: selector => selector === '[role="article"]:focus' && role === "article" && focused
    });
    const row = target("article");
    const key = { key: "Delete", shiftKey: true };
    assert.equal(quickDelete(key, row, false), true);
    for (const other of [target("button"), target("article", false), target("textbox")])
        assert.equal(quickDelete(key, other, false), false);
    assert.equal(quickDelete(key, row, true), false);
    for (const modifier of ["altKey", "ctrlKey", "metaKey", "isComposing", "repeat"])
        assert.equal(quickDelete({ ...key, [modifier]: true }, row, false), false);
});

test("held Enter does not retry a failed write until a fresh press", async () => {
    let draft = { text: "Hi", plain: true };
    const attempts = [];
    function update(change) {
        draft = typeof change === "function" ? change(draft) : change;
    }
    async function send(_draft, nonce) {
        attempts.push(nonce);
        throw new Error("Offline");
    }

    for (const [repeat, count] of [[false, 1], [true, 1], [true, 1], [false, 2]]) {
        let prevented = false;
        let delivery;
        handleSubmitKey({
            key: "Enter", repeat, shiftKey: false, nativeEvent: { isComposing: false },
            preventDefault() { prevented = true; }
        }, () => { delivery = deliverDraft(draft, update, send); });
        if (delivery) assert.equal(await delivery, false);
        assert.ok(prevented);
        assert.equal(attempts.length, count);
    }
    assert.equal(attempts[0], attempts[1]);
});

test("the submit handler leaves newlines, IME composition and other keys alone", () => {
    for (const repeat of [false, true]) {
        const event = { key: "Enter", repeat, nativeEvent: { isComposing: false }, preventDefault: assert.fail };
        handleSubmitKey({ ...event, shiftKey: true }, assert.fail);
        handleSubmitKey({ ...event, nativeEvent: { isComposing: true } }, assert.fail);
        handleSubmitKey({ ...event, key: "Escape" }, assert.fail);
    }
});

test("Escape clears a search only outside IME composition and passes through an empty search", () => {
    function press(key, filter, isComposing = false) {
        const effects = {};
        handleSearchKey({
            key, nativeEvent: { isComposing },
            preventDefault() { effects.prevented = true; },
            stopPropagation() { effects.stopped = true; }
        }, filter, value => { effects.filter = value; });
        return effects;
    }

    assert.deepEqual(press("Escape", "retro", true), {});
    assert.deepEqual(press("Escape", "", true), {});
    assert.deepEqual(press("Escape", "retro"), { prevented: true, filter: "" });
    assert.deepEqual(press("Escape", ""), {});
    assert.deepEqual(press("ArrowLeft", "retro"), { stopped: true });
});

test("Escape outside Intercord does not close the workspace or steal focus", () => {
    const { events, escape, touch, field, page, rail, body } = workspace();
    const host = {}, otherPin = {};
    const key = { key: "Escape" };
    touch([host, body]);
    escape(key, [host, body]);
    escape(key, [otherPin, rail, body]);
    escape(key, [body]);
    // Another handler can move focus before the event reaches window.
    escape(key, [field, page, body], host);
    escape(key, [host, body], field);
    assert.deepEqual(events, []);
});

test("Escape belongs to the page, sidebar and active pin", () => {
    const { events, escape, field, page, channel, sidebar, pin, rail } = workspace();
    for (const path of [[field, page], [channel, sidebar], [pin, rail]]) {
        escape({ key: "Escape" }, path);
        assert.deepEqual(events.splice(0), ["close", "focus"]);
    }
});

test("holding Escape after clearing search keeps the workspace open until a fresh press", () => {
    const { events, escape } = workspace();
    let filter = "retro";
    function press(repeat) {
        escape({ key: "Escape", repeat }, undefined, undefined, nativeEvent => handleSearchKey({
            key: nativeEvent.key, nativeEvent,
            preventDefault() { nativeEvent.preventDefault(); }
        }, filter, value => { filter = value; }));
    }

    press(false);
    assert.equal(filter, "");
    assert.deepEqual(events, []);
    press(true);
    assert.deepEqual(events, []);
    press(false);
    assert.deepEqual(events, ["close", "focus"]);
});

test("Escape stays with dialogs, menus, the busy composer and IME before returning to the rail", () => {
    const { state, events, escape } = workspace();
    for (const role of ["dialog", "menu", "alertdialog"]) {
        state.role = role;
        escape({ key: "Escape" });
        assert.deepEqual(events, [], role);
    }
    state.role = "";
    state.busy = true;
    escape({ key: "Escape" });
    state.busy = false;
    escape({ key: "Escape", isComposing: true });
    escape({ key: "Enter" });
    assert.deepEqual(events, []);
    escape({ key: "Escape" });
    assert.deepEqual(events, ["close", "focus"]);
});

test("Escape returns before Discord's shortcut, which would cancel it or act on the restored chat", () => {
    const { events, escape } = workspace();
    let press;
    assert.equal(escape({ key: "Escape" }, undefined, undefined, event => { press = event; }), false);
    assert.deepEqual(events, ["close", "focus"]);
    assert.equal(press.defaultPrevented, true);
    // Discord's window listener runs even for a canceled key.
    assert.equal(press.stopped, true);
});

test("Escape returns after a channel click leaves focus on body", () => {
    const { events, escape, touch, body, channel, sidebar } = workspace();
    // The pin was clicked to open the community, so body belongs to it at first.
    escape({ key: "Escape" }, [body]);
    assert.deepEqual(events.splice(0), ["close", "focus"]);
    touch([channel, sidebar, body]);
    escape({ key: "Escape" }, [body]);
    assert.deepEqual(events, ["close", "focus"]);
});

test("Escape on body stays with Discord after the user last used Discord", () => {
    const { events, escape, touch, body, channel, sidebar } = workspace();
    const host = {};
    for (const type of ["pointerdown", "focusin"]) {
        touch([channel, sidebar, body]);
        touch([host, body], type);
        assert.equal(escape({ key: "Escape" }, [body]), true);
    }
    assert.deepEqual(events, []);
});

test("using a menu or dialog does not change which side owns body", () => {
    const { events, escape, touch, body } = workspace();
    const menu = { matches: selector => selector.includes('[role="menu"]') };
    touch([{}, menu, body]);
    escape({ key: "Escape" }, [body]);
    assert.deepEqual(events, ["close", "focus"]);
});

test("an Escape that closes a dialog keeps the workspace even if the dialog is already gone", () => {
    const { state, events, escape } = workspace();
    state.role = "dialog";
    state.modal = true;
    escape({ key: "Escape", timeStamp: 10 }, undefined, undefined, () => { state.role = ""; state.modal = false; });
    escape({ key: "Escape", timeStamp: 20 });
    assert.deepEqual(events, []);
    escape({ key: "Tab", timeStamp: 30 });
    escape({ key: "Escape", timeStamp: 40 });
    assert.deepEqual(events, ["close", "focus"]);
});

test("Discord receives every Escape once no community is open", () => {
    const { events, listeners, escape, stop, body, pin, rail } = workspace();
    stop();
    assert.deepEqual(listeners, []);
    assert.equal(escape({ key: "Escape" }, [pin, rail]), true);
    assert.equal(escape({ key: "Escape" }, [body]), true);
    assert.deepEqual(events, []);
});

for (const [label, end] of [
    ["the key is released", ({ release }) => release("keyup", "Escape")],
    ["the window loses focus", ({ release }) => release("blur")],
    ["another key is pressed", ({ escape, body }) => assert.equal(escape({ key: "a", repeat: false }, [body]), true)]
]) {
    test("a held Escape that closed the community never reaches Discord until " + label, () => {
        const view = workspace();
        const { events, held, escape, stop, pin, rail } = view;
        escape({ key: "Escape" });
        // The workspace unmounts while the key is still down.
        stop();
        for (let i = 0; i < 3; i++) {
            let seen = false;
            assert.equal(escape({ key: "Escape", repeat: true }, [pin, rail], pin, () => { seen = true; }), false);
            assert.equal(seen, false);
        }
        end(view);
        assert.deepEqual(held, []);
        assert.equal(escape({ key: "Escape" }, [pin, rail]), true);
        assert.deepEqual(events, ["close", "focus"]);
    });
}

test("releasing another key keeps swallowing a held Escape", () => {
    const { escape, release, stop, pin, rail } = workspace();
    escape({ key: "Escape" });
    stop();
    release("keyup", "Shift");
    assert.equal(escape({ key: "Escape", repeat: true }, [pin, rail]), false);
    assert.equal(escape({ key: "Escape" }, [pin, rail]), true);
});

test("holding Escape after it acted inside the community does not reach Discord", () => {
    const { events, escape } = workspace();
    const done = escapeFirst("reply", () => { events.push("reply"); done(); });
    assert.equal(escape({ key: "Escape" }), false);
    assert.equal(escape({ key: "Escape", repeat: true }), false);
    assert.deepEqual(events, ["reply"]);
});

test("Escape finishes an open edit, then a reply, before it leaves the community", () => {
    const { events, escape, body, channel, sidebar } = workspace();
    const finish = kind => {
        const done = escapeFirst(kind, () => { events.push(kind); done(); });
    };
    finish("edit");
    finish("reply");
    for (const path of [[body], [channel, sidebar], [body]]) assert.equal(escape({ key: "Escape" }, path), false);
    assert.deepEqual(events, ["edit", "reply", "close", "focus"]);
});

test("an open edit leaves Escape to dialogs, IME input and Discord", () => {
    const { state, events, escape, touch, body } = workspace();
    const done = escapeFirst("edit", () => events.push("edit"));
    state.role = "dialog";
    assert.equal(escape({ key: "Escape" }), true);
    state.role = "";
    assert.equal(escape({ key: "Escape", isComposing: true }), true);
    touch([{}, body]);
    assert.equal(escape({ key: "Escape" }, [body]), true);
    done();
    assert.deepEqual(events, []);
});
