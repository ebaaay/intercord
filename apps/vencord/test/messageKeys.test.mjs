import assert from "node:assert/strict";
import test from "node:test";
import { handleSearchKey, quickDelete } from "../plugin/messageKeys.ts";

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
