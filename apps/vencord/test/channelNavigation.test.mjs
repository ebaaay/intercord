import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

// Exercise the actual sidebar handler without loading Discord's components.
const source = ts.createSourceFile("Community.tsx",
    readFileSync(new URL("../plugin/Community.tsx", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const handler = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "navigateChannels");
assert.ok(handler);
const { outputText } = ts.transpileModule(handler.getText(source) + "\nnavigateChannels;", {
    compilerOptions: { target: ts.ScriptTarget.ES2023 }
});
const navigateChannels = runInNewContext(outputText);

function press(key, from, { empty = false, prevented = false, isComposing = false, ctrlKey = false } = {}) {
    const effects = [];
    const rows = ["general", "design", "news"].map(name => ({
        name,
        focus: () => effects.push(name)
    }));
    navigateChannels({
        key, defaultPrevented: prevented, nativeEvent: { isComposing }, ctrlKey,
        currentTarget: {
            querySelectorAll(selector) {
                assert.equal(selector, 'button, [role="button"]');
                return empty ? [] : rows;
            }
        },
        target: rows.find(row => row.name === from) ?? {},
        preventDefault: () => effects.push("prevented"),
        stopPropagation: () => effects.push("stopped")
    });
    return effects;
}

test("sidebar arrows wrap and Home/End focus the first or last control", () => {
    for (const [key, from, to] of [
        ["ArrowDown", "general", "design"],
        ["ArrowUp", "design", "general"],
        ["ArrowDown", "news", "general"],
        ["ArrowUp", "general", "news"],
        ["Home", "design", "general"],
        ["End", "design", "news"]
    ]) {
        assert.deepEqual(press(key, from), ["prevented", "stopped", to], key + " from " + from);
    }
    // Keep the existing behavior for modifier combinations on a sidebar control.
    assert.deepEqual(press("Home", "design", { ctrlKey: true }), ["prevented", "stopped", "general"]);
    assert.deepEqual(press("Enter", "design"), []);
});

test("sidebar navigation leaves events consumed by child controls or IME alone", () => {
    assert.deepEqual(press("ArrowDown", "general", { prevented: true }), [], "already consumed");
    assert.deepEqual(press("ArrowDown", "general", { isComposing: true }), [], "composition");
});

test("sidebar navigation ignores events from non-controls and empty sidebars", () => {
    for (const key of ["ArrowUp", "ArrowDown", "Home", "End"]) {
        assert.deepEqual(press(key, "outside"), [], key + " from a non-control");
        assert.deepEqual(press(key, "general", { empty: true }), [], key + " without a mounted row");
    }
});
