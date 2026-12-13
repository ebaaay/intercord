import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { createHostConsent } = await import("../plugin/hostConsent.ts");
hooks.deregister();

const scope = { accountId: "101", domain: "games.example", origin: "https://chat.example", communityId: "retro" };
const changes = [
    { ...scope, accountId: "102" }, { ...scope, domain: "alias.example" },
    { ...scope, origin: "https://other.example" }, { ...scope, communityId: "Retro" }, undefined
];

test("only explicit approval yields an opaque one-shot completion", () => {
    const owner = createHostConsent();
    const shown = { ...scope };
    const prompt = owner.begin(shown);
    shown.communityId = "changed";
    owner.observe({ ...scope });
    assert.equal(JSON.stringify(prompt), "{}");
    const complete = prompt.approve({ ...scope });
    assert.equal(prompt.approve(scope), undefined);
    let applied = 0;
    assert.equal(complete(scope, (...args) => {
        assert.deepEqual(args, []);
        applied++;
        assert.equal(complete(scope, assert.fail), false);
    }), true);
    assert.equal(complete(scope, assert.fail), false);
    assert.equal(applied, 1);
});

test("approval and completion each recheck the full scope and reject logout", () => {
    const owner = createHostConsent();
    for (const current of changes) {
        const prompt = owner.begin(scope);
        assert.equal(prompt.approve(current), undefined);
        assert.equal(prompt.approve(scope), undefined);
        const complete = owner.begin(scope).approve(scope);
        assert.equal(complete(current, assert.fail), false);
        assert.equal(complete(scope, assert.fail), false);
    }
});

test("switching away and back invalidates pending prompts and delayed completions", async () => {
    const owner = createHostConsent();
    for (const current of changes) {
        const prompt = owner.begin(scope);
        owner.observe(current);
        owner.observe(scope);
        assert.equal(prompt.approve(scope), undefined);

        const complete = owner.begin(scope).approve(scope);
        const late = Promise.resolve().then(() => complete(scope, assert.fail));
        owner.observe(current);
        owner.observe(scope);
        assert.equal(await late, false);
    }
});

test("cancellation and supersession affect only their own prompt, even for identical scopes", () => {
    const owner = createHostConsent();
    const canceled = owner.begin(scope);
    canceled.cancel();
    assert.equal(canceled.approve(scope), undefined);
    const pending = owner.begin(scope);
    const stale = pending.approve(scope);
    pending.cancel();
    assert.equal(stale(scope, assert.fail), false);

    const old = owner.begin(scope);
    const late = old.approve(scope);
    const latest = owner.begin(scope);
    old.cancel();
    assert.equal(late(changes[0], assert.fail), false);
    assert.equal(old.approve(changes[0]), undefined);
    assert.equal(latest.approve(scope)(scope, () => {}), true);
});

test("invalid replacements never leave an older approval active", () => {
    const owner = createHostConsent();
    for (const change of [
        { accountId: "" }, { accountId: "guest" }, { communityId: "" }, { domain: "Games.example" },
        { domain: "games.example/retro" }, { origin: "http://chat.example" }, { origin: "https://Chat.example" },
        { origin: "https://chat.example:443" }, { origin: "https://chat.example/retro" }, { origin: "https://127.0.0.1" }
    ]) {
        const complete = owner.begin(scope).approve(scope);
        assert.throws(() => owner.begin({ ...scope, ...change }));
        assert.equal(complete(scope, assert.fail), false);
    }
});

test("one native owner cannot cancel another; a throwing apply still consumes approval", () => {
    const first = createHostConsent();
    const second = createHostConsent();
    const complete = first.begin(scope).approve(scope);
    second.begin(scope).cancel();
    assert.throws(() => complete(scope, () => { throw new Error("apply failed"); }), /apply failed/);
    assert.equal(complete(scope, assert.fail), false);
});

test("a renderer cannot own a consent guard", () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
    try {
        Object.defineProperty(globalThis, "window", { configurable: true, value: {} });
        assert.throws(createHostConsent, /native process/);
    } finally {
        if (previous) Object.defineProperty(globalThis, "window", previous);
        else delete globalThis.window;
    }
});
