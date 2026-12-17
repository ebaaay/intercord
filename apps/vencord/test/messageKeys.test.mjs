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

function workspace() {
    const events = [];
    const state = { busy: false, role: "" };
    const field = {}, channel = {};
    const sidebar = { contains: node => node === sidebar || node === channel };
    const page = {
        contains: node => node === page || node === field,
        querySelector: selector => state.busy && selector === '.ic-composer[aria-busy="true"]',
        ownerDocument: {
            querySelector: selector => selector.includes(`[role="${state.role}"]`)
        }
    };
    const pin = { contains: node => node === pin, focus: () => events.push("focus") };
    const rail = {
        querySelector: selector => selector === '.ic-rail-icon[aria-pressed="true"]' ? pin : null
    };
    const listener = workspaceEscape(page, sidebar, rail, () => events.push("close"));
    function escape(event, path = [field, page], focus = path[0]) {
        page.ownerDocument.activeElement = focus;
        listener({ ...event, target: path[0], composedPath: () => path });
    }
    return { state, events, escape, field, page, channel, sidebar, pin, rail };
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
        const nativeEvent = { key: "Escape", repeat, defaultPrevented: false };
        handleSearchKey({
            key: nativeEvent.key, nativeEvent,
            preventDefault() { nativeEvent.defaultPrevented = true; }
        }, filter, value => { filter = value; });
        escape(nativeEvent);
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
