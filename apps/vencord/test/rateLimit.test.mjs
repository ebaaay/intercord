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

const session = { visit: "visit", memberId: alice, check() {}, disconnect() {} };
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

// One forum with two threads. `answers` are the host's replies to writes, in order.
async function openForum(t, answers) {
    const time = clock();
    mockNow(t, time);
    const ui = createRuntime({ globals: time.globals });
    const thread = number => ({ id: "thread-" + number, channelId: "help", title: "Thread " + number, authorId: alice, tags: [],
        starterId: "fmsg-" + number + "0", pinned: false, locked: false, archived: false, visibility: "public", createdAt: at, activityAt: at });
    const starter = number => ({ id: "fmsg-" + number + "0", authorId: alice, content: "Details", createdAt: at });
    const calls = [];
    const write = make => async (...args) => {
        const input = args.find(value => value?.nonce);
        calls.push(input);
        const answer = answers.shift();
        return answer ? answer() : make(input);
    };
    const ForumConversation = ui.drafted(ui.load("ForumConversation.tsx", "ForumConversation", { forum: {
        forumList: async () => ({ threads: [1, 2].map(number => ({ thread: thread(number), starter: starter(number) })), nextCursor: null }),
        forumThread: async (...args) => ({ thread: thread(args[4].slice(7)), messages: [starter(args[4].slice(7))] }),
        forumReply: write(({ content }) => ({ thread: thread(1), message: { id: "fmsg-11", authorId: alice, content, createdAt: at } })),
        forumPost: write(({ title, content }) => ({ thread: { ...thread(3), title }, starter: { ...starter(3), content } }))
    } }).ForumConversation);
    const channel = { id: "help", name: "Help", type: "forum", canPost: true, canModerate: false, forum: { guidelines: "Hi.", tags: [] } };
    const ended = [];
    const show = room => ui.render(ForumConversation, { room: { ids: {}, address: "host.test", server, channel, session,
        revoked: () => ended.push(true), ...room }, expanded: false, toggle() {} });
    show();
    await ui.settle();
    const press = async node => { node.props.onClick(); await ui.settle(); };
    return {
        ui, time, calls, ended, press,
        async show(room) { show(room); await ui.settle(); },
        submit: async () => { await ui.all(({ type }) => type === "form")[0].props.onSubmit(event); await ui.settle(); },
        open: index => press(ui.all(({ props }) => props.className === "ic-forum-thread")[index]),
        back: () => press(ui.button("Back to threads")),
        async type(label, value) { ui.find(label).props.onChange({ target: { value } }); await ui.settle(); }
    };
}
const limited = (retryAfterMs, slowmode = true) => () => ({ rateLimited: { retryAfterMs, slowmode } });

test("a refused reply keeps its text and nonce, also after going back, and holds back posts too", async t => {
    const { ui, time, calls, ended, submit, open, back, type } = await openForum(t, [limited(2_000)]);
    await open(0);
    await type("Reply to thread", "Hello");
    await submit();
    assert.equal(ui.find("Reply to thread").props.value, "Hello");
    assert.match(ui.text(), /Your message was kept/);
    assert.equal(ui.button("Reply").props.disabled, true);
    await submit();
    assert.equal(calls.length, 1);

    await back();
    assert.equal(ui.button("Create post").props.disabled, true);
    assert.equal(timer(ui), "0:02");
    await type("New thread title", "Title");
    await type("Starter message", "Text");
    await submit();
    assert.equal(calls.length, 1, "no post during the wait");

    await open(1);
    assert.equal(ui.find("Reply to thread").props.value, "", "the text belongs to its thread");
    await back();
    await time.pass(ui, 2_010);
    assert.equal(ui.button("Create post").props.disabled, false);
    await open(0);
    assert.equal(ui.find("Reply to thread").props.value, "Hello");
    await submit();
    assert.deepEqual([calls.length, calls[1]], [2, calls[0]], "the same reply with the same nonce");
    assert.equal(ui.find("Reply to thread").props.value, "");
    assert.doesNotMatch(ui.text(), /You can send again/);
    assert.deepEqual(ended, []);
});

test("a refused post keeps its text and nonce and does not end the visit", async t => {
    const { ui, time, calls, ended, submit, type } = await openForum(t, [limited(1_000, false)]);
    await type("New thread title", "Title");
    await type("Starter message", "Text");
    await submit();
    assert.deepEqual(["New thread title", "Starter message"].map(label => ui.find(label).props.value), ["Title", "Text"]);
    assert.match(ui.text(), /sending messages too quickly/);
    await submit();
    assert.equal(calls.length, 1);
    await time.pass(ui, 1_010);
    await submit();
    assert.deepEqual([calls.length, calls[1]], [2, calls[0]]);
    assert.deepEqual(ended, []);
});

test("a reply that is accepted after going back clears only the text that was sent", async t => {
    for (const later of [undefined, "Something else"]) {
        const pending = Promise.withResolvers();
        const { ui, submit, open, back, type } = await openForum(t, [() => pending.promise]);
        await open(0);
        await type("Reply to thread", "Hello");
        const sending = submit();
        await ui.settle();
        await back();
        await open(0);
        if (later) await type("Reply to thread", later);
        pending.resolve({ thread: { id: "thread-1" }, message: { authorId: alice } });
        await sending;
        assert.equal(ui.find("Reply to thread").props.value, later ?? "");
        t.mock.restoreAll();
    }
});

test("a change of the host's rules ends a long wait in a forum", async t => {
    const forum = await openForum(t, [limited(21_600_000), limited(4_000)]);
    const { ui, calls, submit, type } = forum;
    await type("New thread title", "Title");
    await type("Starter message", "Text");
    await submit();
    assert.equal(timer(ui), "6:00:00");
    await forum.show({ server: { ...server, name: "Renamed" } });
    assert.equal(timer(ui), "6:00:00", "another change of the community is not a change of the rules");
    await forum.show({ server: { ...server, catalogRevision: 2 } });
    assert.equal(timer(ui), undefined);
    assert.match(ui.text(), /You can send again/);
    await submit();
    assert.equal(calls.length, 2);
    assert.equal(timer(ui), "0:04", "the host still decides");
});

test("a change of the host's rules ends the composer's wait, also while the channel was closed", async t => {
    const time = clock();
    mockNow(t, time);
    const channel = { id: "general", name: "general", type: "text", canSend: true };
    let draft = { text: "Hello", plain: true };
    const mount = () => {
        const ui = createRuntime({ globals: time.globals });
        const { Composer } = ui.load("Composer.tsx", "Composer", { Tooltip: ({ children }) => children[0]({}) });
        let room = { channel, session, server: { ...server, catalogRevision: 4 }, ownership: { owner: "someone", revision: 1 } };
        const update = change => { draft = typeof change === "function" ? change(draft) : change; show(); };
        const show = () => ui.render(Composer, { room, people: [], draft, update, send: async () => { throw refusal(3_600_000); }, sent() {} });
        show();
        return { ui, locked: () => ui.find("Send message").props.disabled, change(next) { room = { ...room, ...next }; show(); },
            async send() { ui.find("Send message").props.onClick(); await ui.settle(); } };
    };
    const first = mount();
    await first.send();
    assert.equal(first.locked(), true);
    first.change({ ownership: { owner: "someone else", revision: 2 } });
    assert.equal(first.locked(), true);
    first.change({ ownership: undefined });
    assert.equal(first.locked(), true, "the owner is only being read again");
    first.change({ ownership: { owner: alice, revision: 3 } });
    assert.equal(first.locked(), false, "an owner has no slowmode");

    const second = mount();
    assert.equal(second.locked(), true);
    second.change({ server: { ...server, catalogRevision: 5 } });
    assert.equal(second.locked(), false);
    assert.equal(draft.text, "Hello");
});

test("screen readers hear the reason and the end, not the seconds", async t => {
    const { ui, time, submit, type } = await openForum(t, [limited(3_000)]);
    const status = () => ui.all(({ props }) => props.role === "status").map(node => ui.text(node));
    assert.deepEqual(status(), [""], "the element is there before its text");
    await type("New thread title", "Title");
    await type("Starter message", "Text");
    await submit();
    const said = status();
    assert.equal(said.length, 1);
    assert.doesNotMatch(said[0], /\d/);
    const clockNode = ui.all(({ props }) => props.role === "timer")[0];
    assert.equal(clockNode.props["aria-live"], undefined);
    assert.equal(ui.all(({ props }) => props.role === "timer", ui.all(({ props }) => props.role === "status")).length, 0);
    await time.pass(ui, 1_010);
    assert.equal(timer(ui), "0:02");
    assert.deepEqual(status(), said, "nothing new to read out");
    await time.pass(ui, 2_000);
    assert.deepEqual(status(), ["You can send again."]);
});

test("a refused text or attachment message stays refused in the channel view", async () => {
    const file = { file: new File(["hello"], "hello.txt"), nonce: "upload-1" };
    const refused = { rateLimited: { retryAfterMs: 5_000, slowmode: true } };
    // The message, or already the upload of its file.
    for (const [attachments, uploaded] of [[undefined], [[file], { id: "att-" + "a".repeat(64) }], [[file], refused]]) {
        const ui = createRuntime(), ended = [];
        let history;
        const page = { messages: [], authors: [], nextCursor: null };
        const { useHistory } = ui.load("history.ts", "useHistory", {
            api: { history: async () => page, send: async () => refused },
            attachmentApi: { attachmentUpload: async () => uploaded, send: async () => refused }
        });
        const room = { address: "host.test", server, channel: { id: "general", name: "general", type: "text" }, revoked() {},
            session: { ...session, disconnect: () => ended.push(true) }, refreshDirectory: { current() {} },
            attachmentReceipts: new WeakMap(), beginDelete() {} };
        ui.render(function Probe() { history = useHistory(room); return null; }, {});
        await ui.settle();
        let draft = { text: "Hello", ...attachments && { attachments } };
        const update = change => { draft = typeof change === "function" ? change(draft) : change; };
        assert.equal(await deliverDraft(draft, update, history.send, "rules"), false);
        assert.deepEqual([draft.text, draft.attachments, draft.limited.retryAfterMs, draft.limited.rules], ["Hello", attachments, 5_000, "rules"]);
        assert.deepEqual(ended, [], "a refusal is not another member's message");
        assert.equal(draft.limited.uploading, uploaded === refused ? true : undefined);
        const { RateLimitNotice } = ui.load("RateLimitNotice.tsx", "RateLimitNotice");
        ui.render(RateLimitNotice, { limit: { ...draft.limited, slowmode: false }, seconds: 2 });
        // Others may have used the places, so do not blame the person.
        assert.match(ui.text(), uploaded === refused ? /Too many files are being uploaded here right now\. Your message was kept/ : /You’re sending messages too quickly/);
    }
});

test("a refused change of a thread says how long to wait", async () => {
    const { RateLimitedResponse, reportLimit } = modules["./rateLimit"];
    const refuse = () => Promise.reject(new RateLimitedResponse({ retryAfterMs: 2_500, slowmode: false }));
    for (const forumUpdate of [refuse, () => reportLimit(refuse())]) {
        const ui = createRuntime();
        const thread = { id: "thread-1", channelId: "help", title: "Title", authorId: alice, tags: [], starterId: "fmsg-1",
            pinned: false, locked: false, archived: false, visibility: "public", createdAt: at, activityAt: at };
        const { ForumThreadView } = ui.load("ForumThreadView.tsx", "ForumThreadView", { forum: {
            forumThread: async () => ({ thread, messages: [{ id: "fmsg-1", authorId: alice, content: "Details", createdAt: at }] }), forumUpdate
        } });
        ui.render(ForumThreadView, { room: { address: "host.test", server, session, channel: { id: "help", canModerate: true }, revoked: assert.fail },
            thread, tags: [], onBack() {}, onMissing() {}, onUpdated: assert.fail, threadReload: { current() {} },
            waitSeconds: 0, setLimited() {}, draft: { text: "" }, update() {} });
        await ui.settle();
        ui.button("Lock").props.onClick();
        await ui.settle();
        assert.match(ui.text(), /Too many requests\. Try again in 3 seconds\./);
    }
});
