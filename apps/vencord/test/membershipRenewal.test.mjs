import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import test from "node:test";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(context.parentURL?.includes("/vencord/plugin/") && /^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { createRenewal } = await import("../plugin/membershipRenewal.ts");
const { createHostSessionCoordinator } = await import("../plugin/hostSessionCoordinator.ts");
const { ForbiddenResponse, InvalidResponse, NotFoundResponse, UnauthorizedResponse, UnavailableResponse } = await import("../plugin/chat.ts");
const { RateLimitedResponse } = await import("../plugin/rateLimit.ts");
hooks.deregister();

const minute = 60_000, full = 15 * minute;
const flush = async () => { for (let i = 0; i < 10; i++) await null; };

// A host that answers from a list, and a clock that only the test moves.
function setup(t, { remaining = full, answers = [], left = full } = {}) {
    let monotonic = 5000;
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
    t.mock.method(performance, "now", () => monotonic);
    const controller = new AbortController();
    const sent = [], installed = [];
    let ended = 0;
    const renewal = createRenewal(remaining, {
        signal: controller.signal,
        ended: () => { ended++; controller.abort(); },
        install(result, bearer) {
            if (result !== "ok") return undefined;
            installed.push(bearer);
            return typeof left === "function" ? left() : left;
        },
        async send(digest) {
            sent.push(digest);
            const answer = answers.length ? answers.shift() : "ok";
            if (answer instanceof Error) throw answer;
            return answer;
        }
    });
    async function pass(ms) {
        monotonic += ms;
        t.mock.timers.tick(ms);
        await flush();
    }
    return { renewal, sent, installed, controller, pass, sleep: ms => t.mock.timers.setTime(Date.now() + ms), ended: () => ended };
}
const digest = bearer => createHash("sha256").update(bearer).digest("hex");
const lost = () => new UnavailableResponse("lost");

test("renews five to six minutes early with a new bearer each time, and sends only its digest", async t => {
    for (const random of [0, 0.999]) {
        await t.test("jitter " + random, async t => {
            t.mock.method(Math, "random", () => random);
            const s = setup(t);
            const wait = full - 5 * minute - random * minute;
            for (let round = 1; round <= 3; round++) {
                await s.pass(Math.floor(wait) - 1);
                assert.equal(s.sent.length, round - 1);
                await s.pass(2);
                assert.equal(s.sent.length, round);
            }
            assert.equal(new Set(s.sent).size, 3);
            assert.deepEqual(s.installed.map(digest), s.sent);
            for (const bearer of s.installed) assert.match(bearer, /^[\w-]{43}$/);
            assert.ok(s.renewal.safe());
        });
    }
});

test("a lost answer is followed by the same request until one arrives", async t => {
    const s = setup(t, { answers: [lost(), lost(), "not an answer", lost()] });
    await s.pass(full - 5 * minute);
    for (const wait of [2000, 4000, 8000, 16_000]) {
        assert.equal(s.installed.length, 0);
        await s.pass(wait);
    }
    assert.equal(s.sent.length, 5);
    assert.equal(new Set(s.sent).size, 1);
    assert.deepEqual(s.installed.map(digest), [s.sent[0]]);
});

test("without an answer the old bearer is not used after 20 seconds, on either clock, and the renewal is repeated at once", async t => {
    for (const asleep of [false, true]) {
        await t.test(asleep ? "the computer slept" : "the network was gone", async t => {
            const s = setup(t, { answers: [lost(), lost(), lost(), lost()] });
            await s.pass(full - 5 * minute);
            assert.equal(s.renewal.safe(), true);
            if (asleep) s.sleep(10 * minute);
            else for (let i = 0; i < 20; i++) await s.pass(1000);
            const before = s.sent.length;
            assert.equal(s.renewal.safe(), false);
            await s.pass(0);
            assert.equal(s.sent.length, before + 1);
            // The host answers again: the next bearer is in use, so requests may go on.
            while (!s.installed.length) await s.pass(30_000);
            assert.equal(s.renewal.safe(), true);
            assert.equal(new Set(s.sent).size, 1);
        });
    }
});

test("the end of a sign-in ends the session once", async t => {
    for (const error of [new UnauthorizedResponse("401"), new ForbiddenResponse("403")]) {
        await t.test(error.message, async t => {
            const s = setup(t, { answers: [error] });
            await s.pass(full);
            assert.equal(s.ended(), 1);
            await s.pass(full);
            assert.equal(s.sent.length, 1);
        });
    }
});

test("a host without renewal keeps the session until its own end", async t => {
    for (const error of [new NotFoundResponse("404"), new InvalidResponse("422")]) {
        await t.test(error.message, async t => {
            const s = setup(t, { answers: [error] });
            await s.pass(full);
            assert.deepEqual([s.sent.length, s.ended(), s.renewal.safe()], [1, 0, true]);
        });
    }
});

test("an early renewal waits as long as the host says, and the bearer in use stays good", async t => {
    const s = setup(t, { answers: [new RateLimitedResponse({ retryAfterMs: 45_000, slowmode: false })] });
    await s.pass(full - 5 * minute);
    // Nothing was accepted, so the current bearer is still the only one.
    await s.pass(30_000);
    assert.deepEqual([s.sent.length, s.renewal.safe()], [1, true]);
    await s.pass(15_000);
    assert.equal(s.sent.length, 2);
    assert.equal(s.installed.length, 1);
});

// Each of these looks like an answer, but none says what became of the first
// request. Asking for another bearer now would look like theft to the host.
test("after an unanswered renewal nothing but its own answer allows another request", async t => {
    const answers = {
        "the host's 429": () => new RateLimitedResponse({ retryAfterMs: 5000, slowmode: false }),
        "a 429 without a wait": () => new UnavailableResponse("429"),
        "a proxy's 408": () => new Error("Unexpected HTTP status 408"),
        "a proxy's 404": () => new NotFoundResponse("404"),
        "a 422": () => new InvalidResponse("422"),
        "a 200 that is not JSON": () => new Error("Invalid JSON response"),
        "a 200 about something else": () => "other"
    };
    for (const [name, answer] of Object.entries(answers)) {
        await t.test(name, async t => {
            const s = setup(t, { answers: [lost(), ...Array.from({ length: 8 }, answer)] });
            await s.pass(full - 5 * minute);
            await s.pass(21_000);
            assert.equal(s.renewal.safe(), false, "the old bearer is not used any more");
            while (!s.installed.length) await s.pass(30_000);
            assert.equal(s.sent.length, 10);
            assert.equal(new Set(s.sent).size, 1);
            assert.equal(s.renewal.safe(), true);
            // The next renewal is a new one.
            await s.pass(full);
            assert.equal(new Set(s.sent).size, 2);
        });
        await t.test(name + ", then the end", async t => {
            const s = setup(t, { answers: [lost(), answer(), new UnauthorizedResponse("401")] });
            await s.pass(full - 5 * minute);
            for (let i = 0; i < 4; i++) await s.pass(30_000);
            assert.deepEqual([s.sent.length, s.ended()], [3, 1]);
        });
    }
});

test("an unreadable first answer counts as unanswered", async t => {
    for (const error of [new Error("Unexpected HTTP status 408"), new Error("Invalid JSON response"), new UnavailableResponse("429")]) {
        await t.test(error.message, async t => {
            const s = setup(t, { answers: [error, error, error, error] });
            await s.pass(full - 5 * minute);
            await s.pass(21_000);
            assert.equal(s.renewal.safe(), false);
            while (!s.installed.length) await s.pass(30_000);
            assert.equal(new Set(s.sent).size, 1);
        });
    }
});

test("the last stretch before the seven days are over is not renewed again", async t => {
    const s = setup(t, { left: 9 * minute });
    await s.pass(full);
    await s.pass(full);
    assert.equal(s.sent.length, 1);
    const short = setup(t, { remaining: minute });
    await short.pass(full);
    assert.equal(short.sent.length, 0);
});

test("nothing is sent or installed after the visit ended", async t => {
    const s = setup(t);
    s.controller.abort();
    await s.pass(full);
    assert.equal(s.sent.length, 0);

    const answer = Promise.withResolvers();
    const late = setup(t, { answers: [answer.promise] });
    await late.pass(full - 5 * minute);
    late.controller.abort();
    answer.resolve("ok");
    await flush();
    assert.equal(late.installed.length, 0);
});

test("the coordinator changes the bearer only for a complete answer about the same session", async () => {
    let now = 1000;
    const scope = {
        accountId: "101", domain: "games.example", origin: "https://games.example", communityId: "retro", memberId: "m_" + "a".repeat(43)
    };
    const metadata = { origin: scope.origin, community_id: "retro", member_id: scope.memberId, remaining_ms: 60_000 };
    const [first, next] = ["A".repeat(43), "B".repeat(43)];
    const coordinator = createHostSessionCoordinator({
        now: () => now, operate: () => undefined, exchange: async () => ({ metadata, credential: first })
    });
    assert.equal(await coordinator.begin(scope).approve(scope), true);
    const used = () => {
        let bearer;
        coordinator.use(scope, (_destination, credential) => { bearer = credential; });
        return bearer;
    };
    const sent = { wall: Date.now(), monotonic: now };
    now += 100;
    for (const wrong of [
        undefined, null, "ok", {}, [metadata], { metadata, credential: next }, { metadata: { ...metadata, more: 1 } },
        { metadata: { ...metadata, origin: "https://other.example" } }, { metadata: { ...metadata, community_id: "other" } },
        { metadata: { ...metadata, member_id: "m_" + "b".repeat(43) } }, { metadata: { ...metadata, remaining_ms: 0 } },
        { metadata: { ...metadata, remaining_ms: 100 } }, { metadata: { ...metadata, remaining_ms: 3_600_001 } }
    ]) {
        assert.equal(coordinator.replace(scope, wrong, next, sent), undefined, JSON.stringify(wrong));
        assert.equal(used(), first);
    }
    assert.equal(coordinator.replace(scope, { metadata }, "short", sent), undefined);
    assert.equal(coordinator.replace(scope, { metadata }, next, { ...sent, monotonic: now + 1 }), undefined);
    assert.equal(used(), first);
    // The whole round trip counts.
    assert.equal(coordinator.replace(scope, { metadata: { ...metadata, remaining_ms: 90_000 } }, next, sent), 89_900);
    assert.equal(used(), next);
    assert.equal(coordinator.left(), 89_900);
    now += 89_900;
    assert.equal(used(), undefined);

    assert.equal(coordinator.replace(scope, { metadata }, first, { wall: Date.now(), monotonic: now }), undefined, "an ended session stays ended");
});

test("no renewal comes during an upload, and it follows at once", async t => {
    t.mock.method(Math, "random", () => 0);
    const s = setup(t);
    await s.pass(full - 8 * minute);
    const first = await s.renewal.hold(), second = await s.renewal.hold();
    assert.equal(s.sent.length, 0, "eight minutes are enough");
    await s.pass(4 * minute);
    assert.equal(s.sent.length, 0, "it was due a minute ago");
    first();
    first();
    await s.pass(1);
    assert.equal(s.sent.length, 0, "the other upload still runs");
    second();
    await s.pass(1);
    assert.equal(s.sent.length, 1);
    assert.ok(s.renewal.safe());
});

test("an upload renews first when the session may be too short for it", async t => {
    t.mock.method(Math, "random", () => 0);
    const s = setup(t);
    await s.pass(full - 6.5 * minute);
    const release = await s.renewal.hold();
    assert.equal(s.sent.length, 1);
    await s.pass(5 * minute);
    assert.equal(s.sent.length, 1);
    release();
    // Not twice, and the usual time goes on.
    await s.pass(5 * minute);
    assert.equal(s.sent.length, 2);

    // One that comes late waits for the uploads before it.
    const other = setup(t);
    await other.pass(full - 7.5 * minute);
    const early = await other.renewal.hold();
    await other.pass(minute);
    let late;
    void other.renewal.hold().then(given => { late = given; });
    await other.pass(3 * minute);
    assert.deepEqual([other.sent.length, late], [0, undefined]);
    early();
    await other.pass(1);
    assert.equal(other.sent.length, 1);
    assert.equal(typeof late, "function");
});

test("an upload never starts with a bearer that may be replaced already", async t => {
    t.mock.method(Math, "random", () => 0);
    const s = setup(t, { answers: [lost(), lost(), "ok"] });
    await s.pass(full - 5 * minute);
    assert.ok(s.renewal.safe(), "other requests are short enough");
    await assert.rejects(s.renewal.hold(), /Waiting for the session to be renewed/);
    assert.equal(s.installed.length, 0);
    const release = await s.renewal.hold();
    assert.equal(s.installed.length, 1);
    assert.equal(new Set(s.sent).size, 1, "always the same request");
    release();
});

test("an upload does not wait for a renewal that cannot come", async t => {
    t.mock.method(Math, "random", () => 0);
    // The last session of the seven days, and a host that does not know renewal.
    const last = setup(t, { remaining: 6 * minute });
    (await last.renewal.hold())();
    assert.equal(last.sent.length, 0);
    const old = setup(t, { answers: [new NotFoundResponse("404")] });
    await old.pass(full - 5 * minute);
    (await old.renewal.hold())();
    assert.equal(old.sent.length, 1);

    const over = setup(t);
    const release = await over.renewal.hold();
    await over.pass(full - 6 * minute);
    const waiting = assert.rejects(over.renewal.hold(), /No member session/);
    over.controller.abort();
    await waiting;
    release();
    await over.pass(minute);
    assert.equal(over.sent.length, 0);
});
