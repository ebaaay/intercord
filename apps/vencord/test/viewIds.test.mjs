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

test("a pin keeps the 1024 most recently used message and preview IDs without recycling them", () => {
    const pin = createViewIds(), other = createViewIds();
    const member = pin.member("1");
    const otherPreview = other.message("1", "1", true);
    const message = pin.message("1", "1");
    const preview = pin.message("1", "1", true);
    const rest = Array.from({ length: 1022 }, (_, i) => pin.message("2", String(i)));

    // Touch the oldest message at capacity, so only its preview should be evicted.
    assert.equal(pin.message("1", "1"), message);
    const added = pin.message("2", "1022");
    assert.equal(pin.message("1", "1"), message);
    assert.equal(pin.message("2", "0"), rest[0]);

    const replacement = pin.message("1", "1", true);
    assert.notEqual(replacement, preview);
    assert.equal(pin.message("1", "1", true), replacement);
    assert.equal(pin.member("1"), member);
    assert.equal(other.message("1", "1", true), otherPreview);
    const all = [member, otherPreview, message, preview, ...rest, added, replacement];
    assert.equal(new Set(all).size, all.length);
});

test("category identity survives renames and allows duplicate labels", () => {
    const category = { category: "Games", categoryId: "20" };
    assert.equal(categoryKey(category), categoryKey({ ...category, category: "Renamed" }));
    assert.notEqual(categoryKey(category), categoryKey({ ...category, categoryId: "21" }));
    assert.equal(categoryKey({ category: "Legacy" }), "Legacy");
});
