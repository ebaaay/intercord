import assert from "node:assert/strict";
import test from "node:test";
import { groupMap, interleave, validAddress } from "../plugin/rail.ts";

const pin = (after, name) => ({ name, after, address: name + ".example" });
const render = item => item.name;

test("pins appear between native servers without modifying them", () => {
    const folder = Object.freeze({ children: ["b", "c"] });
    const native = Object.freeze(["a", folder, "d"]);
    const result = interleave(native, [pin(1, "games"), pin(2, "design")], render);
    assert.deepEqual(result, ["a", "games", folder, "design", "d"]);
    assert.equal(result[2], folder);
    assert.deepEqual(interleave(native, [], render), native);
});

test("ties preserve pin order and positions clamp after the last server", () => {
    const pins = [pin(0, "first"), pin(1, "second"), pin(1, "third"), pin(20, "last")];
    assert.deepEqual(interleave(["a"], pins, render), ["first", "a", "second", "third", "last"]);
    assert.deepEqual(interleave([], pins, render), pins.map(render));
});

test("patch wraps only the mapped native list with or without ServerListAPI", () => {
    const map = "items.map((item,i)=>render(item,i,items.length))";
    const prefix = 'gap:"xs",children:';
    const api = "Vencord.Api.ServerList.renderAll(Vencord.Api.ServerList.ServerListRenderPosition.In).concat(";
    for (const body of [map, api + map + ")"]) {
        const source = prefix + body;
        assert.equal(source.replace(groupMap, "plugin.renderRail($&)"),
            source.replace(map, "plugin.renderRail(" + map + ")"));
    }
    assert.equal(groupMap.test("children:" + map), false);
});

test("pins store a domain and optional slug, never a complete URL or invite secret", () => {
    for (const address of ["games.example", "games.example/retro-2"]) assert.ok(validAddress(address));
    for (const address of ["", "example", "a..b", "https://games.example", "a.b/hi/there",
        "a.b/x?invite=123", "a.b/#secret", "user@a.b"]) assert.equal(validAddress(address), false);
});
