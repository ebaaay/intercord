import assert from "node:assert/strict";
import test from "node:test";
import { groupMap, interleave, renamePins } from "../plugin/rail.ts";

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

test("a shortcut follows the community's name unless the person chose another", () => {
    const pins = [{ name: "Retro Games", address: "a.example", after: 1 }, { name: "Mine", address: "b.example", after: 2 }];
    assert.deepEqual(renamePins(pins, "a.example", "Retro Games", "Arcade"), [{ ...pins[0], name: "Arcade" }, pins[1]]);
    assert.equal(renamePins(pins, "b.example", "Retro Games", "Arcade"), undefined);
    assert.equal(renamePins(pins, "c.example", "Retro Games", "Arcade"), undefined);
    assert.equal(renamePins(pins, "a.example", "Retro Games", "Retro Games"), undefined);

    // The sidebar keeps 48 characters, and never half an emoji.
    const long = "x".repeat(47) + "\u{1f3ae} and more";
    const [cut] = renamePins(pins, "a.example", "Retro Games", long);
    assert.equal(cut.name, "x".repeat(47));
    assert.equal(renamePins([cut], "a.example", long, "Arcade")[0].name, "Arcade");
});
