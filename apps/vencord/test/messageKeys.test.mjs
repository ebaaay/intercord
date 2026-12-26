import assert from "node:assert/strict";
import test from "node:test";
import { deliverDraft } from "../plugin/draft.ts";
import { handleSearchKey, handleSubmitKey, quickDelete, workspaceEscape } from "../plugin/messageKeys.ts";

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

// Models the order of a real key press: capture on document, the focused
// control, document, then Discord's own shortcut on window, which cancels every
// Escape that reaches it.
function workspace() {
    const events = [];
    const state = { busy: false, role: "" };
    const listeners = [];
    const body = {};
    const document = {
        body,
        querySelector: selector => selector.includes(`[role="${state.role}"]`),
        addEventListener: (type, fn, capture = false) => listeners.push({ type, fn, capture }),
        removeEventListener: (type, fn, capture = false) => {
            const index = listeners.findIndex(l => l.type === type && l.fn === fn && l.capture === capture);
            if (index >= 0) listeners.splice(index, 1);
        }
    };
    const field = {}, channel = {};
    const sidebar = { contains: node => node === sidebar || node === channel };
    const page = {
        contains: node => node === page || node === field,
        querySelector: selector => state.busy && selector === '.ic-composer[aria-busy="true"]',
        ownerDocument: document
    };
    const pin = { contains: node => node === pin, focus: () => events.push("focus") };
    const rail = {
        querySelector: selector => selector === '.ic-rail-icon[aria-pressed="true"]' ? pin : null
    };
    const stop = workspaceEscape(page, sidebar, rail, () => events.push("close"));
    function emit(type, capture, event) {
        for (const l of [...listeners]) if (l.type === type && l.capture === capture) l.fn(event);
    }
    function escape(init, path = [field, page], focus = path[0], control = () => {}) {
        document.activeElement = focus;
        const event = {
            defaultPrevented: false, ...init, target: path[0], composedPath: () => path,
            preventDefault() { event.defaultPrevented = true; },
            stopPropagation() { event.stopped = true; }
        };
        emit("keydown", true, event);
        control(event);
        if (!event.stopped) emit("keydown", false, event);
        const discord = !event.stopped && !event.defaultPrevented;
        if (!event.stopped) event.preventDefault();
        return discord;
    }
    function touch(path, type = "pointerdown") {
        emit(type, true, { target: path[0], composedPath: () => path });
    }
    return { state, events, listeners, escape, touch, stop, body, field, page, channel, sidebar, pin, rail };
}

test("Escape outside Intercord does not close the workspace or steal focus", () => {
    const { events, escape, field, page, rail } = workspace();
    const host = {}, otherPin = {}, body = {};
    const key = { key: "Escape" };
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
    assert.equal(escape({ key: "Escape" }), false);
    assert.deepEqual(events, ["close", "focus"]);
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
    escape({ key: "Escape" }, undefined, undefined, () => { state.role = ""; });
    assert.deepEqual(events, []);
});

test("Discord receives every Escape once no community is open", () => {
    const { events, listeners, escape, stop, body, pin, rail } = workspace();
    stop();
    assert.deepEqual(listeners, []);
    assert.equal(escape({ key: "Escape" }, [pin, rail]), true);
    assert.equal(escape({ key: "Escape" }, [body]), true);
    assert.deepEqual(events, []);
});
