import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

const hooks = registerHooks({ resolve: (name, context, next) => next(context.parentURL?.includes("/vencord/plugin/") && /^\.\/\w+$/.test(name) ? name + ".ts" : name, context) });
const state = await import("../plugin/onboardingState.ts");
hooks.deregister();
const { choose, createOnboardingState, dropStarted, follow, keepStarted, listedChannels, listOf, SETTLE_MS, startedAnswers, unanswered, waiting } = state;

const answer = (id, ...channels) => ({ id, title: id, channels });
const question = { id: "90", title: "Games", menu: false, single: true, required: true, joining: true, answers: [answer("91", "3"), answer("92", "4")] };
const later = { id: "80", title: "Topics", menu: false, single: false, required: false, joining: false, answers: [answer("81", "5"), answer("82", "3", "6")] };
const setup = { enabled: true, defaults: ["1", "2"], questions: [question, later], revision: 4 };
const nothing = { answers: [], added: [], removed: [], all: false };
const own = { ...nothing, enabled: true, pending: true, channels: ["1", "2"], revision: 0, of: 4 };
const numbers = ["1", "2", "3", "4", "5", "6"];
const settle = async () => { for (let i = 0; i < 20; i++) await setImmediate(); };

test("the list is what the host makes of the wishes", () => {
    const list = wishes => { const all = listOf(setup, { ...nothing, ...wishes }); return all && [...all].sort(); };
    assert.deepEqual(list({}), ["1", "2"]);
    assert.deepEqual(list({ answers: ["91", "82"], added: ["5"], removed: ["2", "3"] }), ["1", "5", "6"]);
    assert.equal(list({ all: true }), null);
    const channels = numbers.map(number => ({ id: "c" + number, number })), view = shown => ({ settled: true, own: { ...own, channels: shown } });
    assert.deepEqual([...listedChannels([...channels, { id: "old" }], view(["2", "6", "99"]))], ["c2", "c6"]);
    for (const all of [undefined, { settled: true }, view(null)]) assert.equal(listedChannels(channels, all), undefined);
});

test("showing and hiding a channel changes nothing else, also while everything is shown", () => {
    const after = (wishes, ...change) => follow(setup, { ...nothing, ...wishes }, ...change, numbers);
    assert.deepEqual(after({}, ["5", "1"], true), { ...nothing, added: ["5"] });
    assert.deepEqual(after({ answers: ["91"], added: ["5"] }, ["3", "5"], false), { ...nothing, answers: ["91"], removed: ["3"] });
    assert.deepEqual(after({ answers: ["91"], removed: ["3"] }, ["3"], true), { ...nothing, answers: ["91"] });
    const one = after({ all: true }, ["2"], false);
    assert.deepEqual(one, { ...nothing, added: ["3", "4", "5", "6"], removed: ["2"] });
    assert.deepEqual([...listOf(setup, one)].sort(), ["1", "3", "4", "5", "6"]);
    // A channel that is hidden from the member now would be refused.
    assert.deepEqual(after({ added: ["99"] }, ["5"], true).added, ["5"]);
});

test("a single choice replaces the other one, and only required questions hold up a new member", () => {
    assert.deepEqual(choose(question, ["91", "81"], "92"), ["81", "92"]);
    assert.deepEqual(choose(question, ["91"], "91"), ["91"]);
    assert.deepEqual(choose(later, ["91", "81"], "82"), ["91", "81", "82"]);
    assert.deepEqual(choose(later, ["91", "81"], "81"), ["91"]);
    const needed = (change, chosen = []) => unanswered([{ ...question, ...change }, later], chosen).map(({ id }) => id);
    assert.deepEqual([needed({}), needed({}, ["92"]), needed({ required: false }), needed({ joining: false })], [["90"], [], [], []]);
    const view = (own, questions) => ({ settled: true, own, onboarding: { ...setup, questions } });
    assert.deepEqual([view(own, [question]), view(own, [later]), view({ ...own, pending: false }, [question]), undefined].map(waiting), [true, false, false, false]);
});

// A host with real revisions. `next` answers the next request instead.
function open(t, { first } = {}) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const calls = [], host = { setup, own, next: first ? [first] : [], held: undefined };
    const visit = {
        async onboarding(action) {
            calls.push(action);
            await host.held;
            const other = host.next.shift();
            if (other) return typeof other === "function" ? other(action) : other;
            if (action.action === "read") return structuredClone({ state: "read", onboarding: host.setup, own: host.own });
            if (action.action === "save") {
                host.setup = { ...action.setup, revision: host.setup.revision + 1 };
                return { state: "saved", onboarding: host.setup };
            }
            if (action.revision !== host.own.revision || action.of !== host.setup.revision) return { state: "conflict" };
            const shown = listOf(host.setup, action.wishes);
            host.own = { ...host.own, ...action.wishes, pending: false, revision: host.own.revision + 1, channels: shown && [...shown] };
            return structuredClone({ state: "answered", own: host.own });
        }
    };
    const store = createOnboardingState(visit, "9"), views = [];
    store.subscribe(view => views.push(view));
    return { store, calls, host, views, kinds: () => calls.splice(0).map(({ action }) => action) };
}

test("a community opens after the first answer, a failure or a short wait", async t => {
    const good = open(t);
    assert.equal(good.store.view().settled, false);
    await good.store.refresh();
    assert.deepEqual(good.store.view(), { settled: true, onboarding: setup, own });
    await good.store.refresh();
    assert.equal(good.views.length, 1, "the same answer draws nothing");
    t.mock.timers.reset();

    const bad = open(t, { first: { state: "unclear" } });
    assert.equal(await bad.store.refresh(), false);
    assert.deepEqual(bad.store.view(), { settled: true });
    t.mock.timers.tick(10_000);
    await settle();
    assert.deepEqual(bad.store.view().own, own, "it asks again by itself");
    t.mock.timers.reset();

    const slow = open(t);
    slow.host.held = new Promise(() => {});
    void slow.store.refresh();
    t.mock.timers.tick(SETTLE_MS - 1);
    assert.equal(slow.store.view().settled, false);
    t.mock.timers.tick(1);
    assert.deepEqual(slow.views, [{ settled: true }]);
});

test("a limit on reading is waited for", async t => {
    const { store, kinds } = open(t, { first: { state: "limited", seconds: 60 } });
    await store.refresh();
    t.mock.timers.tick(59_999);
    await settle();
    assert.deepEqual(kinds(), ["read"]);
    t.mock.timers.tick(60_001);
    await settle();
    assert.deepEqual(kinds(), ["read"], "and then it asks again");
});

test("quick changes go one after the other, and none is lost", async t => {
    const { store, host, kinds } = open(t);
    await store.refresh();
    const show = number => store.answer((setup, own) => follow(setup, state.wishesNow(own), [number], true, numbers));
    const results = await Promise.all([show("5"), show("6"), show("4")]);
    assert.deepEqual(results.map(({ state }) => state), ["answered", "answered", "answered"]);
    assert.deepEqual(host.own.added, ["4", "5", "6"]);
    assert.deepEqual(store.view().own.channels, ["1", "2", "4", "5", "6"]);
    assert.deepEqual(kinds(), ["read", "answer", "answer", "answer"]);
});

test("a change on another device or of the questions is read, and the same change is made on it once", async t => {
    const { store, host, kinds } = open(t);
    await store.refresh();
    host.own = { ...own, pending: false, revision: 3, added: ["6"] };
    host.setup = { ...setup, revision: 5 };
    host.own.of = 5;
    assert.equal((await store.answer((setup, own) => follow(setup, state.wishesNow(own), ["5"], true, numbers))).state, "answered");
    assert.deepEqual(host.own.added, ["5", "6"]);
    assert.deepEqual(kinds(), ["read", "answer", "read", "answer"]);
    host.next = [{ state: "conflict" }, undefined, { state: "conflict" }];
    assert.equal((await store.answer((_setup, own) => own)).state, "conflict");
    assert.deepEqual(kinds(), ["answer", "read", "answer", "read"]);
});

test("a change that was made for older questions than the member's own answers is made again", async t => {
    const { store, host, kinds } = open(t);
    // A save came between the two halves of one reading.
    host.next = [() => structuredClone({ state: "read", onboarding: setup, own: { ...own, of: 5 } })];
    await store.refresh();
    host.setup = { ...setup, defaults: ["1", "2", "5"], revision: 5 };
    host.own = { ...own, of: 5 };
    await store.answer((setup, own) => follow(setup, state.wishesNow(own), ["5"], false, numbers));
    assert.deepEqual([host.own.removed, kinds()], [["5"], ["read", "answer", "read", "answer"]]);
});

test("after a failed change the list is what the host has, and a switched off one takes none", async t => {
    const { store, host, kinds } = open(t);
    assert.equal((await store.answer(() => nothing)).state, "conflict");
    await store.refresh();
    // The answer was lost on the way back.
    host.next = [() => { host.own = { ...own, pending: false, revision: 1, added: ["5"], channels: ["1", "2", "5"] }; return { state: "unclear" }; }];
    assert.equal((await store.answer(() => ({ ...nothing, added: ["5"] }))).state, "unclear");
    assert.deepEqual(store.view().own.added, ["5"]);
    assert.deepEqual(kinds(), ["read", "answer", "read"]);
    host.next = [{ state: "limited", seconds: 3 }];
    assert.equal((await store.answer(() => nothing)).state, "limited");
    assert.deepEqual(kinds(), ["answer"], "a limit must not cause another request");
    host.own = { ...host.own, enabled: false, channels: null };
    await store.refresh();
    kinds();
    assert.equal((await store.answer(() => nothing)).state, "conflict");
    assert.deepEqual(kinds(), []);
});

test("a read that began before a change does not undo it", async t => {
    const { store, host } = open(t);
    await store.refresh();
    let go;
    const old = structuredClone({ state: "read", onboarding: setup, own });
    host.next = [() => new Promise(resolve => { go = () => resolve(old); })];
    const reading = store.refresh();
    await settle();
    await store.answer(() => ({ ...nothing, added: ["5"] }));
    go();
    await reading;
    assert.deepEqual(store.view().own.added, ["5"]);
});

test("a save reads the member's own list again, and a closed view hears nothing", async t => {
    const { store, views, kinds, host } = open(t);
    await store.refresh();
    assert.equal((await store.save({ enabled: false, defaults: [], questions: [] }, 4)).state, "saved");
    assert.deepEqual(kinds(), ["read", "save", "read"]);
    assert.equal(store.view().onboarding.enabled, false);
    const count = views.length;
    store.stop();
    host.setup = setup;
    assert.equal(await store.refresh(), false);
    assert.deepEqual([(await store.answer(() => nothing)).state, (await store.save(setup, 1)).state, views.length], ["unauthorized", "unauthorized", count]);
});

test("unsent answers stay with their account and community", () => {
    const here = { accountId: "1", address: "a.test" }, there = { accountId: "2", address: "a.test" };
    keepStarted(here, { chosen: ["91"], step: 1, left: "a visit" });
    assert.deepEqual(startedAnswers(here).chosen, ["91"]);
    assert.equal(startedAnswers(there), undefined);
    dropStarted(({ accountId }) => accountId !== "1");
    assert.ok(startedAnswers(here));
    dropStarted(({ address }) => address === "a.test");
    assert.equal(startedAnswers(here), undefined);
});
