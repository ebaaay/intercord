import assert from "node:assert/strict";
import test from "node:test";
import { menuLoader } from "../plugin/menuLoader.ts";

test("overlapping opens share one request and a rejected request can be retried", async () => {
    let bound = false;
    let attempts = 0;
    const load = menuLoader(() => bound, async () => {
        if (++attempts === 1) throw new Error("offline");
        bound = true;
        return true;
    });
    assert.deepEqual(await Promise.all([load(), load()]), [false, false]);
    assert.equal(attempts, 1);
    assert.equal(await load(), true);
    assert.equal(await load(), true);
    assert.equal(attempts, 2);
});

test("a loaded chunk without its renderer falls back until Discord binds it", async () => {
    let bound = false;
    let attempts = 0;
    const load = menuLoader(() => bound, async () => ++attempts > 1);
    assert.equal(await load(), false);
    assert.equal(await load(), false);
    bound = true;
    assert.equal(await load(), true);
    assert.equal(attempts, 2);
});

test("an independent renderer binding wins over an in-flight failure", async () => {
    let bound = false;
    const request = Promise.withResolvers();
    const load = menuLoader(() => bound, () => request.promise);
    const first = load();
    await Promise.resolve();
    bound = true;
    assert.equal(await load(), true);
    request.reject(new Error("offline"));
    assert.equal(await first, true);
});
