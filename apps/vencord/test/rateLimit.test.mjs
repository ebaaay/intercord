import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime, modules } from "./componentRuntime.mjs";

const { changeDraft, clearSentDraft, deliverDraft } = modules["./draft"];
const { formatWait, parseRateLimit, RateLimitedResponse, secondsLeft } = modules["./rateLimit"];
const body = (retryAfterMs, reason = "slowmode") => ({ error: "Too Many Requests", retryAfterMs, reason });
const alice = "m_" + "A".repeat(43);
const refusal = (retryAfterMs, slowmode = true) => new RateLimitedResponse({ retryAfterMs, slowmode });

test("only an exact body or a plain header gives a wait", () => {
    assert.deepEqual(parseRateLimit(body(1)), { retryAfterMs: 1, slowmode: true });
    assert.deepEqual(parseRateLimit(body(21_600_000, "burst"), "9"), { retryAfterMs: 21_600_000, slowmode: false });
    assert.deepEqual(parseRateLimit("proxy page", "30"), { retryAfterMs: 30_000, slowmode: false });
    for (const doc of [body(0), body(21_600_001), body(1.5), body("5"), body(5, "other"), { ...body(5), extra: 1 }, null, undefined,
        { error: "Too Many Requests" }]) assert.equal(parseRateLimit(doc), undefined);
    for (const header of ["", "0", "-1", "1.5", "21601", "Wed, 21 Oct 2026 07:28:00 GMT", "1 "]) {
        assert.equal(parseRateLimit(undefined, header), undefined, header);
    }
});

test("the countdown rounds up and ends at zero", () => {
    const limit = { retryAfterMs: 5_000, slowmode: true, until: 105_000 };
    assert.deepEqual([100_000, 100_001, 104_000, 104_999, 105_000, 200_000].map(now => secondsLeft(limit, now)),
        [5, 5, 1, 1, 0, 0]);
    assert.equal(secondsLeft(undefined), 0);
    assert.deepEqual([5, 65, 3_600, 21_600].map(formatWait), ["0:05", "1:05", "1:00:00", "6:00:00"]);
});

test("a refused message stays a draft, keeps its nonce and survives editing", async () => {
    let draft = { text: "Hello" };
    const update = change => { draft = typeof change === "function" ? change(draft) : change; };
    const nonces = [];
    const refuse = async (_draft, nonce) => { nonces.push(nonce); throw refusal(5_000); };
    assert.equal(await deliverDraft(draft, update, refuse), false);
    assert.equal(draft.text, "Hello");
    assert.equal(draft.sending, undefined);
    assert.equal(secondsLeft(draft.limited), 5);
    const edited = changeDraft(draft, "Changed");
    assert.equal(edited.limited, draft.limited);
    assert.equal(edited.failedNonce, undefined);
    assert.equal(await deliverDraft(draft, update, async (_draft, nonce) => { nonces.push(nonce); throw new Error("offline"); }), false);
    assert.equal(draft.limited, undefined, "another failure is not a wait");
    assert.equal(nonces[0], nonces[1]);
    assert.equal(clearSentDraft({ ...draft, limited: refusal(1).limited }).limited, undefined);
});

// A clock that the test moves. Timers run in order as it passes them. `wall` is
// the computer's date, which a person can change at any moment.
function clock() {
    let now = 1_000_000, next = 1, wall = 1_800_000_000_000;
    const timers = new Map();
    const FakeDate = class extends Date { static now() { return wall + now; } };
    return {
        globals: {
            Date: FakeDate,
            setTimeout: (run, delay) => { timers.set(next, { run, at: now + delay }); return next++; },
            clearTimeout: timer => timers.delete(timer)
        },
        now: () => now,
        date: () => wall + now,
        setDate(change) { wall += change; },
        async pass(ui, milliseconds) {
            const end = now + milliseconds;
            for (;;) {
                const due = [...timers].filter(([, { at }]) => at <= end).sort((a, b) => a[1].at - b[1].at)[0];
                if (!due) break;
                timers.delete(due[0]);
                now = due[1].at;
                due[1].run();
                await ui.settle();
            }
            now = end;
            await ui.settle();
        }
    };
}

const session = { visit: "visit", memberId: alice, memberLabel: "Alice", check() {}, disconnect() {} };
const server = { id: "retro", origin: "https://host.test", name: "Retro", canSend: true, members: [{ id: alice, name: "Alice" }] };
const at = "2026-01-02T03:04:05.000Z", event = { preventDefault() {}, stopPropagation() {} };
const timer = ui => ui.all(({ props }) => props.role === "timer").map(node => ui.text(node))[0];

// The view reads the test's clock, so waits must start on it too.
function mockNow(t, time) {
    t.mock.method(Date, "now", time.date);
    t.mock.method(performance, "now", time.now);
}

test("the composer keeps the message, counts down and sends the same one afterwards", async t => {
    const time = clock();
    mockNow(t, time);
    const ui = createRuntime({ globals: time.globals });
    const { Composer } = ui.load("Composer.tsx", "Composer", { Tooltip: ({ children }) => children[0]({}) });
    const channel = { id: "general", name: "general", type: "text", canSend: true };
    let draft = { text: "Hello", plain: true };
    const sent = [], answers = [[3_000], [1_200, false]];
    const send = async (attempt, nonce) => { sent.push([attempt.text, nonce]); const wait = answers.shift(); if (wait) throw refusal(...wait); };
    const update = change => { draft = typeof change === "function" ? change(draft) : change; show(); };
    function show() { ui.render(Composer, { room: { channel, server, session }, people: [], draft, update, send, sent() {} }); }
    const button = () => ui.find("Send message");
    const press = async () => { button().props.onClick(); await ui.settle(); };
    show();
    await press();
    assert.equal(draft.text, "Hello");
    assert.match(ui.text(), /Slowmode is on in this channel/);
    assert.doesNotMatch(ui.text(), /Couldn’t confirm delivery/);
    assert.equal(timer(ui), "0:03");
    assert.equal(button().props.disabled, true);
    await press();
    assert.equal(sent.length, 1, "nothing is sent while waiting");
    await time.pass(ui, 1_100);
    assert.equal(timer(ui), "0:02");
    await time.pass(ui, 1_800);
    assert.equal(button().props.disabled, true, "never early");
    await time.pass(ui, 110);
    assert.equal(timer(ui), undefined);
    assert.match(ui.text(), /You can send again/);
    assert.equal(button().props.disabled, false);
    await press();
    assert.match(ui.text(), /sending messages too quickly/);
    assert.equal(timer(ui), "0:02");
    await time.pass(ui, 1_300);
    await press();
    assert.deepEqual([draft.text, draft.limited], ["", undefined]);
    assert.equal(new Set(sent.map(([, nonce]) => nonce)).size, 1);
    assert.doesNotMatch(ui.text(), /You can send again/);
});

test("changing the computer's clock neither locks the box nor opens it early", async t => {
    for (const change of [-3_600_000, 3_600_000]) {
        const time = clock();
        mockNow(t, time);
        const ui = createRuntime({ globals: time.globals });
        const { Composer } = ui.load("Composer.tsx", "Composer", { Tooltip: ({ children }) => children[0]({}) });
        const channel = { id: "general", name: "general", type: "text", canSend: true };
        let draft = { text: "Hello", plain: true };
        const send = async () => { throw refusal(5_000); };
        const update = next => { draft = typeof next === "function" ? next(draft) : next; show(); };
        const show = () => ui.render(Composer, { room: { channel, server, session }, people: [], draft, update, send, sent() {} });
        show();
        ui.find("Send message").props.onClick();
        await ui.settle();
        await time.pass(ui, 1_010);
        assert.equal(timer(ui), "0:04");
        time.setDate(change);
        await time.pass(ui, 1_000);
        assert.equal(timer(ui), "0:03", "the countdown goes on");
        await time.pass(ui, 2_900);
        assert.equal(ui.find("Send message").props.disabled, true);
        await time.pass(ui, 110);
        assert.equal(timer(ui), undefined);
        assert.equal(ui.find("Send message").props.disabled, false);
        t.mock.restoreAll();
    }
});

test("a refused forum reply keeps its text, and the wait also holds back new posts", async t => {
    const time = clock();
    mockNow(t, time);
    const ui = createRuntime({ globals: time.globals });
    const thread = { id: "thread-1", channelId: "help", title: "One", authorId: alice, tags: [], starterId: "fmsg-10", pinned: false,
        locked: false, archived: false, visibility: "public", createdAt: at, activityAt: at };
    const starter = { id: "fmsg-10", authorId: alice, content: "Details", createdAt: at };
    const replies = [{ rateLimited: { retryAfterMs: 2_000, slowmode: true } },
        { thread, message: { id: "fmsg-11", authorId: alice, content: "Hello", createdAt: at } }];
    const calls = [];
    const { ForumConversation } = ui.load("ForumConversation.tsx", "ForumConversation", { forum: {
        forumList: async () => ({ threads: [{ thread, starter }], nextCursor: null }),
        forumThread: async () => ({ thread, messages: [starter] }),
        forumReply: async (...args) => { calls.push(args[5]); return replies.shift(); }
    } });
    const channel = { id: "help", name: "Help", type: "forum", canPost: true, canModerate: false, forum: { guidelines: "Hi.", tags: [] } };
    ui.render(ForumConversation, { room: { ids: {}, address: "host.test", server, channel, session, revoked() {} }, expanded: false, toggle() {} });
    await ui.settle();
    const press = async node => { node.props.onClick(); await ui.settle(); };
    const submit = async () => { await ui.all(({ type }) => type === "form")[0].props.onSubmit(event); await ui.settle(); };
    const open = () => press(ui.all(({ props }) => props.className === "ic-forum-thread")[0]);
    await open();
    ui.find("Reply to thread").props.onChange({ target: { value: "Hello" } });
    await ui.settle();
    await submit();
    assert.equal(ui.find("Reply to thread").props.value, "Hello");
    assert.equal(timer(ui), "0:02");
    assert.equal(ui.button("Reply").props.disabled, true);
    await submit();
    assert.equal(calls.length, 1);
    await press(ui.button("Back to threads"));
    assert.equal(ui.button("Create post").props.disabled, true);
    assert.equal(timer(ui), "0:02");
    await time.pass(ui, 2_010);
    assert.equal(ui.button("Create post").props.disabled, false);
    await open();
    ui.find("Reply to thread").props.onChange({ target: { value: "Hello" } });
    await ui.settle();
    await submit();
    assert.equal(calls.length, 2);
    assert.equal(ui.find("Reply to thread").props.value, "");
    assert.doesNotMatch(ui.text(), /You can send again/);
});
