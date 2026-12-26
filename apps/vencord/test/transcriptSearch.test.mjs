import assert from "node:assert/strict";
import test from "node:test";
import { matchesSearch } from "../plugin/transcriptSearch.ts";

test("transcript search pairs every Turkish i form in message text and author names", () => {
    const rows = [
        { content: "\u0130zmir", author: "Ada" },
        { content: "merhaba", author: "\u0130zmir" },
        { content: "izmir", author: "Ada" },
        { content: "I\u0307zmir", author: "Ada" },
        { content: "\u0131zmir", author: "Ada" },
        { content: "IZMIR", author: "Ada" },
        { content: "ankara", author: "Ada" }
    ];
    for (const filter of ["izmir", "\u0130zmir", "IZMIR", " \u0131zmir "]) {
        assert.deepEqual(rows.map(row => matchesSearch(filter, row.content, row.author)),
            [true, true, true, true, true, true, false], filter);
    }
});

test("transcript search keeps other letters distinct and tolerates a missing author", () => {
    assert.equal(matchesSearch("info", "INFO", undefined), true);
    assert.equal(matchesSearch("info", "news", undefined), false);
    assert.equal(matchesSearch("a\u0307", "a", undefined), false);
    assert.equal(matchesSearch("cafe", "caf\u00e9"), false);
});

test("the result does not depend on the client locale", t => {
    // A Turkish client lowercases "I" to "\u0131" through toLocaleLowerCase().
    const { toLocaleLowerCase } = String.prototype;
    t.after(() => { String.prototype.toLocaleLowerCase = toLocaleLowerCase; });
    String.prototype.toLocaleLowerCase = function () { return toLocaleLowerCase.call(this, "tr"); };
    assert.equal(matchesSearch("image", "IMAGE"), true);
});
