import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { createHostSession } = await import("../plugin/hostSessions.ts");
hooks.deregister();

const scope = { domain: "games.example", origin: "https://chat.example", communityId: "retro", memberId: "alice" };
function grant({ origin, communityId, memberId } = scope) {
    return { origin, communityId, memberId, credential: "fake-" + memberId, expiresAtMs: Date.now() + 60_000 };
}

test("a renderer cannot create a host session", () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
    try {
        Object.defineProperty(globalThis, "window", { configurable: true, value: {} });
        assert.throws(() => createHostSession(scope, grant()), /native process/);
    } finally {
        if (previous) Object.defineProperty(globalThis, "window", previous);
        else delete globalThis.window;
    }
});

test("the approved domain, operator, community and member must match exactly", () => {
    const session = createHostSession(scope, grant());
    for (const change of [{ origin: "https://other.example" }, { communityId: "Retro" }, { memberId: "bob" }]) {
        assert.throws(() => createHostSession(scope, { ...grant(), ...change }));
        assert.throws(() => session.withCredential({ ...scope, ...change }, assert.fail), /unavailable/);
    }
    assert.throws(() => session.withCredential({ ...scope, domain: "alias.example" }, assert.fail), /unavailable/);
    assert.equal(session.withCredential(scope, value => value === "fake-alice"), true);
    assert.equal(JSON.stringify(session), "{}");
});

test("noncanonical origins, invalid scopes and missing credentials cannot become sessions", () => {
    for (const origin of ["http://chat.example", "https://Chat.example", "https://chat.example:443",
        "https://chat.example/", "https://chat.example/retro", "https://127.0.0.1"]) {
        const bad = { ...scope, origin };
        assert.throws(() => createHostSession(bad, grant(bad)));
    }
    for (const change of [{ domain: "Games.example" }, { domain: "games.example/retro" },
        { communityId: "" }, { memberId: "guest" }, { memberId: "" }]) {
        const bad = { ...scope, ...change };
        assert.throws(() => createHostSession(bad, grant(bad)));
    }
    for (const credential of [undefined, "", " ", "invalid\nvalue"]) {
        assert.throws(() => createHostSession(scope, { ...grant(), credential }), /Invalid host session/);
    }
});

test("expiry is exclusive and clearing a session cannot affect another member", t => {
    t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
    for (const expiresAtMs of [9999, 10_000, Infinity, NaN]) {
        assert.throws(() => createHostSession(scope, { ...grant(), expiresAtMs }));
    }
    const first = createHostSession(scope, grant());
    const other = { ...scope, memberId: "bob" };
    const second = createHostSession(other, grant(other));
    first.clear();
    assert.throws(() => first.withCredential(scope, assert.fail), /unavailable/);
    assert.equal(second.withCredential(other, value => value === "fake-bob"), true);
    t.mock.timers.tick(60_000);
    assert.throws(() => second.withCredential(other, assert.fail), /unavailable/);
});

test("later input changes cannot rebind a session or extend its lifetime", t => {
    let now = 100;
    t.mock.method(Date, "now", () => now);
    const approved = { ...scope };
    const issued = grant();
    const session = createHostSession(approved, issued);
    approved.memberId = "bob";
    issued.memberId = "bob";
    issued.credential = "fake-bob";
    issued.expiresAtMs += 60_000;
    assert.throws(() => session.withCredential(approved, assert.fail), /unavailable/);
    now = 60_099;
    assert.equal(session.withCredential(scope, value => value === "fake-alice"), true);
    now++;
    assert.throws(() => session.withCredential(scope, assert.fail), /unavailable/);
    now--;
    assert.throws(() => session.withCredential(scope, assert.fail), /unavailable/);
});
