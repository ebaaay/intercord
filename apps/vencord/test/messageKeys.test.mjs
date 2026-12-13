import assert from "node:assert/strict";
import test from "node:test";
import { quickDelete } from "../plugin/messageKeys.ts";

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
