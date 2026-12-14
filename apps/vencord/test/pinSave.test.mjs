import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { parseAddress } from "../plugin/protocol.ts";

const source = readFileSync(new URL("../plugin/index.tsx", import.meta.url), "utf8");
const start = source.indexOf("function canonicalAddress(");
const end = source.indexOf("\n    return (\n        <Modal", start);
assert.ok(start >= 0 && end > start);
const editor = stripTypeScriptTypes(source.slice(start, end) + "\nreturn { error, save, setName, setInput };\n}\n") + "\nEditor;";

test("pin Save checks current settings and recovers after the conflicting pin is removed", () => {
    const a = { name: "A", address: "a.example/retro", after: 1 };
    const b = { name: "B", address: "b.example/retro", after: 2 };
    const c = { name: "C", address: "c.example/retro", after: 3 };
    let pins = [a, b], writes = 0, closes = 0, position = 0;
    const state = [];
    const settings = {
        plain: { get pins() { return pins; } },
        store: {
            get pins() { return pins; },
            set pins(next) { writes++; pins = next; }
        }
    };
    const render = runInNewContext(editor, {
        settings, parseAddress,
        useState(initial) {
            const slot = position++;
            state[slot] ??= initial;
            return [state[slot], next => {
                state[slot] = typeof next === "function" ? next(state[slot]) : next;
            }];
        }
    });
    const modal = { onClose() { closes++; } };
    function draw() {
        position = 0;
        return render({ modal, pin: a });
    }

    draw().setInput("  C.Example/retro  ");
    const stale = draw();
    assert.equal(stale.error, undefined);
    pins = [b, a, c];
    stale.save();
    assert.equal(writes, 0);
    assert.equal(closes, 0);
    assert.equal(draw().error, "This server is already in your sidebar.");

    pins = [b, a];
    draw().setName("Updated A");
    const recovered = draw();
    assert.equal(recovered.error, undefined);
    recovered.save();
    assert.equal(writes, 1);
    assert.equal(closes, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(pins)), [b, { ...a, name: "Updated A", address: c.address }]);
});
