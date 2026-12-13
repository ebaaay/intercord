import assert from "node:assert/strict";
import test from "node:test";
import { categoryKey, createViewIds } from "../plugin/viewIds.ts";

test("native view IDs isolate overlapping host, entity and channel keys", () => {
    const a = createViewIds(), b = createViewIds();
    const keys = view => [view.guild, view.category("1"), view.channel("1"), view.member("1"),
        view.role("1"), view.message("1", "1"), view.message("2", "1"), view.message("1", "1", true)];
    const all = [...keys(a), ...keys(b)];
    assert.equal(new Set(all).size, all.length);
    assert.deepEqual(keys(a), all.slice(0, 8));
    assert.notEqual(a.member("Aa"), a.member("BB"));
    assert.ok(all.every(id => /^[1-9][0-9]*$/.test(id)));
});

test("category identity survives renames and allows duplicate labels", () => {
    const category = { category: "Games", categoryId: "20" };
    assert.equal(categoryKey(category), categoryKey({ ...category, category: "Renamed" }));
    assert.notEqual(categoryKey(category), categoryKey({ ...category, categoryId: "21" }));
    assert.equal(categoryKey({ category: "Legacy" }), "Legacy");
});
