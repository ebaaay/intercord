import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import { splitInvite } from "../plugin/inviteCodes.ts";
import { canonicalAddress } from "../plugin/protocol.ts";
import { MAX_SHORTCUT } from "../plugin/rail.ts";

const source = readFileSync(new URL("../plugin/index.tsx", import.meta.url), "utf8");
const start = source.indexOf("function Editor(");
const end = source.indexOf("\n    return (\n        <Modal", start);
assert.ok(start >= 0 && end > start);
const editor = stripTypeScriptTypes(source.slice(start, end) + "\nreturn { error, save, setName, setInput };\n}\n") + "\nEditor;";

test("pin Save checks current settings and recovers after the conflicting pin is removed", () => {
    const a = { name: "A", address: "a.example/retro", after: 1 };
    const b = { name: "B", address: "b.example/retro", after: 2 };
    const c = { name: "C", address: "c.example/retro", after: 3 };
    let pins = [a, b], writes = 0, closes = 0, position = 0;
    const state = [], remembered = [], forgotten = [], forgottenIcons = [];
    const settings = {
        plain: { get pins() { return pins; } },
        store: {
            get pins() { return pins; },
            set pins(next) { writes++; pins = next; }
        }
    };
    const render = runInNewContext(editor, {
        settings, canonicalAddress, splitInvite, MAX_SHORTCUT,
        forgetIcon: address => forgottenIcons.push(address),
        forgetCommunity: address => forgotten.push(address), rememberInvite: (...args) => remembered.push(args),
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
    // The old address is no longer in the sidebar, so its session is over.
    assert.deepEqual(forgotten, [a.address]);
    assert.deepEqual(forgottenIcons, [a.address]);
    assert.equal(closes, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(pins)), [b, { ...a, name: "Updated A", address: c.address }]);

    // A whole invite: the address is saved, and the code only waits for the join.
    const code = "c".repeat(42) + "A";
    pins = [b, a];
    draw().setInput("D.example/retro#" + code);
    assert.equal(draw().error, undefined);
    draw().save();
    assert.deepEqual(remembered, [["d.example/retro", code]]);
    assert.deepEqual(forgotten, ["a.example/retro", "a.example/retro"], "the old address has no use for a code");
    assert.equal(pins[1].address, "d.example/retro");
    assert.ok(!JSON.stringify(pins).includes(code));
    draw().setInput("b.example/retro#" + code);
    assert.equal(draw().error, "This server is already in your sidebar. Open it and paste the invite there.");
    draw().setInput("b.example/new-name");
    assert.equal(draw().error, undefined, "an unknown same-domain identity is not treated as a duplicate");
    draw().setInput("d.example/retro#" + code.slice(1));
    assert.match(draw().error, /invite is incomplete/);

});

const lookupStart = source.indexOf("type Preview =");
const lookupEnd = source.indexOf("function Editor(", lookupStart);
assert.ok(lookupStart >= 0 && lookupEnd > lookupStart);
const lookupSource = ts.transpileModule(source.slice(lookupStart, lookupEnd), {
    fileName: "Lookup.tsx",
    compilerOptions: { target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React }
}).outputText + "\nLookup;";

test("lookup shows a membership requirement only after verified discovery", async () => {
    const address = "first.example/retro";
    const metadata = { name: "Retro", domain: "first.example", origin: "https://first.example" };
    const membershipMessage = "Membership required to open this community.";
    for (const result of [
        metadata,
        { ...metadata, membership: { version: 1, direct: false } },
        undefined
    ]) {
        const response = Promise.withResolvers();
        const calls = [];
        let state = null;
        const Lookup = runInNewContext(lookupSource, {
            configured: true, Button: "button", Flex: "div", Paragraph: "p",
            api: { discover(value) { calls.push(value); return response.promise; } },
            useState: () => [state, next => { state = next; }],
            React: {
                Fragment: "fragment",
                createElement: (type, props, ...children) => ({ type, props, children })
            }
        });
        const draw = () => Lookup({ address });
        const findText = (node, expected) => node === expected || node?.children?.some(child => findText(child, expected));
        const initial = draw();
        assert.deepEqual(calls, []);
        assert.ok(!findText(initial, membershipMessage));
        const click = initial.children[0].props.onClick();
        assert.deepEqual(calls, [address]);
        assert.ok(!findText(draw(), membershipMessage));
        if (result) response.resolve(result);
        else response.reject(new Error("discovery failed"));
        await click;
        assert.equal(Boolean(findText(draw(), membershipMessage)), !!result?.membership);
        assert.deepEqual(calls, [address]);
    }
});
