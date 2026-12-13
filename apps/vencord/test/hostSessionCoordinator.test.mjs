import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { createHostSessionCoordinator } = await import("../plugin/hostSessionCoordinator.ts");
hooks.deregister();

const scope = { accountId: "101", domain: "games.example", origin: "https://chat.example", communityId: "retro", memberId: "alice" };
const destination = { origin: scope.origin, communityId: scope.communityId };
const credential = "A".repeat(43);
const changes = [
    { ...scope, accountId: "102" }, { ...scope, domain: "alias.example" },
    { ...scope, origin: "https://other.example" }, { ...scope, communityId: "Retro" },
    { ...scope, memberId: "bob" }, undefined
];

function grant(changes = {}) {
    return {
        metadata: { origin: scope.origin, community_id: scope.communityId, member_id: "alice", remaining_ms: 899_959, ...changes },
        credential
    };
}

function fixture(dependencies = {}) {
    const clock = { value: 1000 };
    const exchanges = [];
    const operations = [];
    const owner = createHostSessionCoordinator({
        now: () => clock.value,
        exchange: async target => { exchanges.push(target); return grant(); },
        operate: (...args) => { operations.push(args); },
        ...dependencies
    });
    return { owner, clock, exchanges, operations };
}

test("one explicit approval, only the host destination projected, no grant returned", async () => {
    const { owner, exchanges, operations } = fixture();
    const displayed = { ...scope };
    const prompt = owner.begin(displayed);
    displayed.accountId = "102";
    displayed.memberId = "bob";
    assert.equal(owner.use(scope), false);
    assert.equal(exchanges.length, 0);
    const approved = prompt.approve({ ...scope });
    assert.equal(await prompt.approve(scope), false);
    assert.equal(await approved, true);
    prompt.cancel(); // A dismissed dialog no longer owns the installed handle.
    assert.equal(await prompt.approve(scope), false);
    assert.deepEqual(exchanges, [destination]);
    assert.equal(owner.use({ ...scope }), true);
    assert.deepEqual(operations, [[destination, credential]]);
    assert.equal(JSON.stringify({ owner, prompt }), '{"owner":{},"prompt":{}}');
    owner.logout();
    assert.equal(owner.use(scope), false);
    assert.equal(operations.length, 1);
});

test("approval and each use require the current local account, destination and independently bound host member", async () => {
    for (const changed of changes) {
        const { owner, exchanges, operations } = fixture();
        const prompt = owner.begin(scope);
        assert.equal(await prompt.approve(changed), false);
        assert.equal(await prompt.approve(scope), false);
        assert.equal(exchanges.length, 0);
        assert.equal(await owner.begin(scope).approve(scope), true);
        assert.equal(owner.use(changed), false);
        assert.equal(owner.use(scope), false);
        assert.equal(operations.length, 0);
    }
});

test("switching away and back clears prompts, in-flight exchanges and installed handles", async () => {
    for (const changed of changes) {
        const response = Promise.withResolvers();
        const { owner, operations } = fixture({ exchange: () => response.promise });
        function leaveAndReturn() {
            owner.observe(changed);
            owner.observe(scope);
        }
        const prompt = owner.begin(scope);
        leaveAndReturn();
        assert.equal(await prompt.approve(scope), false);
        const pending = owner.begin(scope).approve(scope);
        leaveAndReturn();
        response.resolve(grant());
        assert.equal(await pending, false);
        assert.equal(owner.use(scope), false);
        assert.equal(await owner.begin(scope).approve(scope), true);
        leaveAndReturn();
        assert.equal(owner.use(scope), false);
        assert.equal(operations.length, 0);
    }
});

test("cancelling or logging out before delivery never installs a session", async () => {
    for (const action of ["cancel", "logout"]) {
        const response = Promise.withResolvers();
        const { owner } = fixture({ exchange: () => response.promise });
        const canceled = owner.begin(scope);
        canceled.cancel();
        assert.equal(await canceled.approve(scope), false);
        const prompt = owner.begin(scope);
        const pending = prompt.approve(scope);
        if (action === "cancel") prompt.cancel();
        else owner.logout();
        response.resolve(grant());
        assert.equal(await pending, false);
        assert.equal(owner.use(scope), false);
    }
});

test("a superseded completion, rejection or cancellation cannot replace or clear a newer handle", async () => {
    for (const reject of [true, false]) {
        const response = Promise.withResolvers();
        let attempts = 0;
        const { owner, operations } = fixture({ exchange: () => ++attempts === 1 ? response.promise : Promise.resolve(grant()) });
        const old = owner.begin(scope);
        const pending = old.approve(scope);
        assert.equal(await owner.begin({ ...scope }).approve(scope), true);
        old.cancel();
        if (reject) response.reject(new Error("synthetic provider diagnostic"));
        else response.resolve({ ...grant(), credential: "B".repeat(43) });
        assert.equal(await pending, false);
        assert.equal(await old.approve(changes[0]), false);
        assert.equal(owner.use(scope), true);
        assert.deepEqual(operations, [[destination, credential]]);
    }
});

test("renewal retires the old handle even on cancellation or invalid replacement; other owners are isolated", async () => {
    const { owner } = fixture();
    const other = fixture().owner;
    assert.equal(await other.begin(scope).approve(scope), true);
    assert.equal(await owner.begin(scope).approve(scope), true);
    const canceled = owner.begin(scope);
    assert.equal(owner.use(scope), false);
    canceled.cancel();
    assert.equal(owner.use(scope), false);
    for (const change of [
        { memberId: "guest" }, { memberId: "" }, { accountId: "alice" }, { domain: "Games.example" },
        { origin: "https://chat.example:443" }, { origin: "http://chat.example" }, { communityId: "" }
    ]) {
        assert.equal(await owner.begin(scope).approve(scope), true);
        assert.throws(() => owner.begin({ ...scope, ...change }));
        assert.equal(owner.use(scope), false);
    }
    assert.equal(other.use(scope), true);
});

test("reject malformed grants and substitution of the account ID for the independently bound member", async () => {
    const bad = [
        null, {}, { ...grant(), metadata: [] }, Object.create(grant()),
        { ...grant(), metadata: Object.create(grant().metadata) }, grant({ origin: "https://other.example" }),
        grant({ origin: "https://chat.example/" }), grant({ community_id: "Retro" }),
        grant({ member_id: "bob" }), grant({ member_id: scope.accountId }), grant({ member_id: "guest" }),
        ...[undefined, 0, -1, 1.1, 3_600_001, Number.MAX_SAFE_INTEGER, Infinity, NaN, "60"].map(remaining_ms => grant({ remaining_ms })),
        ...[undefined, "", "A".repeat(42), "A".repeat(44), " ".repeat(43), credential + "\n"].map(credential => ({ ...grant(), credential }))
    ];
    for (const result of bad) {
        const { owner, operations } = fixture({ exchange: async () => result });
        const prompt = owner.begin(scope);
        assert.equal(await prompt.approve(scope), false);
        assert.equal(await prompt.approve(scope), false);
        assert.equal(owner.use(scope), false);
        assert.equal(operations.length, 0);
    }
});

test("a grant and the projected destination cannot be mutated to rebind a live handle", async t => {
    t.mock.method(Date, "now", () => 100_000);
    const issued = grant({ remaining_ms: 20 });
    const { owner, clock, operations } = fixture({ exchange: async target => {
        target.origin = "https://other.example";
        return issued;
    } });
    assert.equal(await owner.begin(scope).approve(scope), true);
    issued.metadata.member_id = "bob";
    issued.metadata.remaining_ms = 2000;
    issued.credential = "B".repeat(43);
    assert.equal(owner.use(scope), true);
    assert.deepEqual(operations, [[destination, credential]]);
    clock.value += 20;
    assert.equal(owner.use(scope), false);
});

test("subtract the whole exchange and enforce the exclusive monotonic deadline across wall-clock rollback", async t => {
    let wall = 100_000;
    t.mock.method(Date, "now", () => wall);
    const response = Promise.withResolvers();
    const { owner, clock, operations } = fixture({ exchange: () => response.promise });
    const approved = owner.begin(scope).approve(scope);
    // Gateway: 900 s minus 40 ms in the owner and one millisecond reserved for rounding.
    clock.value = 1120;
    response.resolve(grant({ remaining_ms: 899_959 }));
    assert.equal(await approved, true);
    wall = 1;
    clock.value = 900_958;
    assert.equal(owner.use(scope), true);
    clock.value++;
    assert.equal(owner.use(scope), false);
    clock.value--;
    assert.equal(owner.use(scope), false);
    assert.equal(operations.length, 1);
});

test("one millisecond and one hour are valid; late, fractional and regressing exchanges never extend them", async t => {
    t.mock.method(Date, "now", () => 100_000);
    for (const [budget, elapsed, accepted] of [
        [1, 0, true], [3_600_000, 0, true], [50, 49, true], [50, 49.1, false],
        [50, 50, false], [50, 51, false], [50, -1, false], [50, NaN, false], [50, Infinity, false]
    ]) {
        const { owner, clock } = fixture({ exchange: async () => grant({ remaining_ms: budget }) });
        const pending = owner.begin(scope).approve(scope);
        clock.value += elapsed;
        assert.equal(await pending, accepted);
        assert.equal(owner.use(scope), accepted);
        clock.value = 1000 + budget;
        assert.equal(owner.use(scope), false);
    }
});

test("the wall deadline also closes the handle when a monotonic clock pauses during sleep", async t => {
    let wall = 100_000;
    t.mock.method(Date, "now", () => wall);
    const { owner, clock } = fixture({ exchange: async () => grant({ remaining_ms: 100 }) });
    const pending = owner.begin(scope).approve(scope);
    wall += 100;
    assert.equal(await pending, false);
    const second = owner.begin(scope).approve(scope);
    clock.value += 40;
    assert.equal(await second, true);
    wall += 59;
    assert.equal(owner.use(scope), true);
    wall++;
    assert.equal(owner.use(scope), false);
    wall--;
    assert.equal(owner.use(scope), false);
});

test("invalid starting clocks prevent exchange and a later regression permanently ends that handle", async () => {
    for (const invalid of [-1, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
        const { owner, clock, exchanges } = fixture();
        clock.value = invalid;
        assert.equal(await owner.begin(scope).approve(scope), false);
        assert.equal(exchanges.length, 0);
        clock.value = 1000;
        assert.equal(await owner.begin(scope).approve(scope), true);
        clock.value = 1010;
        assert.equal(owner.use(scope), true);
        clock.value = invalid === -1 ? 1009 : invalid;
        assert.equal(owner.use(scope), false);
        clock.value = 1011;
        assert.equal(owner.use(scope), false);
    }
});

test("provider and operation errors or return values cannot escape as diagnostics or credentials", async () => {
    const failed = fixture({ exchange: async () => { throw new Error(credential); } });
    assert.equal(await failed.owner.begin(scope).approve(scope), false);
    assert.equal(failed.owner.use(scope), false);
    for (const operate of [() => { throw new Error(credential); }, (_destination, token) => token]) {
        const { owner } = fixture({ operate });
        assert.equal(await owner.begin(scope).approve(scope), true);
        assert.equal(owner.use(scope), false);
        assert.equal(owner.use(scope), false);
    }
});

test("a renderer cannot create an owner", t => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
    t.after(() => {
        if (previous) Object.defineProperty(globalThis, "window", previous);
        else delete globalThis.window;
    });
    Object.defineProperty(globalThis, "window", { configurable: true, value: {} });
    assert.throws(() => fixture(), /native process/);
});
