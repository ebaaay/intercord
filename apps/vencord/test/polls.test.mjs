import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createHookRuntime } from "../fixtures/hookRuntime.mjs";
import { address, alice, aliceVisit, base, fixture, id, native, origin } from "./desktopFixture.mjs";
import { createLoader } from "./pluginLoader.mjs";

const hooks = registerHooks({
    resolve: (specifier, context, next) => next(context.parentURL?.includes("/vencord/plugin/") && /^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context)
});
const { newPoll, parsePoll, pollResults, pollText, timeLeft, untilTimeChanges } = await import("../plugin/membershipPolls.ts");
const { refreshHistory } = await import("../plugin/historySync.ts");
hooks.deregister();

const time = "2026-12-01T12:00:00.000Z", ends = "2026-12-02T12:00:00.000Z", room = [address, origin, id, "general"];
const answer = (number, count = 0, me = false, more = {}) => ({ id: number, text: "Answer " + number, count, me, ...more });
const poll = (answers = [answer(1), answer(2)], more = {}) => ({
    question: "Which one?", answers, multiple: false, endsAt: ends, ended: false, voters: answers.reduce((sum, { count }) => sum + count, 0), ...more
});
const row = (number, more) => ({ id: "msg-" + number, authorId: alice, content: "Which one?", createdAt: time, ...more });
const page = (messages, more) => ({
    messages, authors: [alice], nextCursor: null, canManage: false, change: "0", updated: [], deleted: [], reset: false, canPoll: true, ...more
});

async function signedIn(t, options) {
    const host = fixture(t, { historyPagination: true, ...options });
    const event = { sender: new EventEmitter() };
    const state = async () => (await native.status(event, aliceVisit)).state;
    const wait = async wanted => {
        for (let i = 0; i < 40 && await state() !== wanted; i++) await setImmediate();
        assert.equal(await state(), wanted);
    };
    await native.observe(event, aliceVisit, "101", address);
    await native.signIn(event, aliceVisit, origin, id);
    await wait("inactive");
    await native.join(event, aliceVisit, origin, id);
    await wait("active");
    await native.community(event, address, aliceVisit);
    const before = host.requests.length;
    return {
        state, sent: () => host.requests.slice(before).map(({ method, path, body }) => [method, path.replace(base + "/channels/general/", ""), body]),
        history: since => native.history(event, ...room, aliceVisit, undefined, since),
        create: (asked, nonce = "n") => native.pollCreate(event, ...room, aliceVisit, asked, nonce),
        end: (message = "msg-1") => native.pollEnd(event, ...room, aliceVisit, message),
        vote: (answers, message = "msg-1") => native.pollVote(event, ...room, aliceVisit, message, answers)
    };
}

test("a poll with impossible counts or an odd shape is refused, and a long one is not", () => {
    const wide = poll(Array.from({ length: 10 }, (_, i) => answer(i + 1, 0, false, { text: "é".repeat(55), emoji: "👍" })), { question: "😀".repeat(300) });
    for (const good of [poll(), wide, poll([answer(1, 2, true), answer(2, 2, true)], { multiple: true, voters: 2 }), poll([answer(1)], { ended: true })]) assert.deepEqual(parsePoll(good), good);
    const one = [answer(1, 1, true), answer(2)];
    for (const bad of [
        null, {}, { ...poll(), extra: 1 }, poll([]), poll(Array.from({ length: 11 }, (_, i) => answer(i + 1))), poll([answer(2), answer(1)]),
        poll([answer(1, 0, true)]), poll([answer(1, -1)]), poll([answer(1, 1.5)]), poll(one, { voters: 0 }), poll(one, { voters: 2 }),
        poll([answer(1, 1, true), answer(2, 1, true)]), poll([answer(1, 0, false, { emoji: "a" })]), poll([answer(1, 0, false, { emoji: undefined })]),
        poll([answer(1, 0, false, { text: "a".repeat(56) })]), poll([answer(1, 0, false, { text: "a\nb" })]), poll([answer(1, 0, false, { text: "" })]),
        poll(undefined, { question: "a".repeat(301) }), poll(undefined, { endsAt: "tomorrow" }), poll(undefined, { ended: 1 })
    ]) assert.throws(() => parsePoll(bad), /Invalid/, JSON.stringify(bad)?.slice(0, 200));
});

test("percentages are shares of all votes, and all answers with the most votes win", () => {
    const results = (counts, ended, voters) => pollResults(poll(counts.map((count, i) => answer(i + 1, count)), { voters }), ended).map(({ percent, winner }) => [percent, winner]);
    assert.deepEqual(results([2, 1, 0], false), [[67, false], [33, false], [0, false]]);
    assert.deepEqual(results([2, 2, 1], true, 3), [[40, true], [40, true], [20, false]]);
    assert.deepEqual(results([0, 0], true), [[0, false], [0, false]], "nobody wins without a vote");
});

test("the time left has Discord's units and is read again when it changes", () => {
    const end = Date.parse(ends), minute = 60_000, hour = 60 * minute, day = 24 * hour;
    for (const [left, shown] of [[32 * day, { days: 32 }], [2 * day, { days: 2 }], [2 * day - 1, { hours: 47 }], [2 * hour, { hours: 2 }],
        [2 * hour - 1, { minutes: 119 }], [minute - 1, { minutes: 0 }], [1, { minutes: 0 }], [0, undefined], [-day, undefined]]) {
        assert.deepEqual(timeLeft(ends, end - left), shown, String(left));
        if (left <= 0) continue;
        const wait = untilTimeChanges(ends, end - left);
        assert.ok(wait > 0 && wait <= hour + 5, "a timer can wait that long");
        assert.notDeepEqual(timeLeft(ends, end - left + wait), shown);
    }
});

test("pages bring polls and the right to start one, and a vote sends the whole choice", async t => {
    const before = poll([answer(1, 1), answer(2)]), after = poll([answer(1, 1), answer(2, 1, true)]);
    const pages = [page([row(1, { poll: before })]), page([], { change: "1.0a", updated: [row(1, { poll: after })], canPoll: false })];
    const votes = [[200, { changed: true, poll: after }], [200, { changed: true, poll: before }]];
    const member = await signedIn(t, { memberMessages: () => [200, pages.shift()], memberPolls: () => votes.shift() });
    const first = await member.history();
    assert.deepEqual([first.messages, first.changes.canPoll], [[row(1, { poll: before })], true]);
    const second = await member.history("0");
    assert.deepEqual([second.changes.updated, second.changes.canPoll], [[row(1, { poll: after })], false]);
    assert.deepEqual(await member.vote([2]), after);
    assert.deepEqual(await member.vote([]), before);
    assert.deepEqual(member.sent(), [
        ["GET", "messages?with=polls", undefined], ["GET", "messages?since=0&with=polls", undefined],
        ["PUT", "polls/msg-1/vote", { answers: [2] }], ["PUT", "polls/msg-1/vote", { answers: [] }]
    ]);
});

test("a refused vote keeps the visit, and a wrong or bad one is no vote", async t => {
    let answers;
    const member = await signedIn(t, { memberMessages: () => [200, page([])], memberPolls: () => answers });
    for (const status of [403, 404, 422, 503]) {
        answers = [status, { error: "redacted" }];
        await assert.rejects(member.vote([1]), status === 403 ? /HTTP status 403/ : undefined);
    }
    answers = [409, { error: "Conflict" }];
    assert.equal(await member.vote([1]), "closed");
    answers = [429, { error: "Too Many Requests", retryAfterMs: 400, reason: "burst" }];
    assert.deepEqual(await member.vote([1]), { rateLimited: { retryAfterMs: 400, slowmode: false } });
    // The answer must be for this choice.
    answers = [200, { changed: true, poll: poll([answer(1, 1), answer(2, 1, true)]) }];
    await assert.rejects(member.vote([1]), /acknowledgement|failed/);
    const sent = member.sent().length;
    for (const choice of [[0], [11], [1, 1], ["1"], [1.5], null, "1"]) await assert.rejects(member.vote(choice));
    for (const target of ["msg-0", "guest-1", "msg-1/../msg-2"]) await assert.rejects(member.vote([1], target));
    assert.equal(member.sent().length, sent);
    assert.equal(await member.state(), "active");
});

test("a host without polls is asked for nothing new and may not send any", async t => {
    const { canPoll: _, ...plain } = page([row(1)]);
    const old = await signedIn(t, { memberMessages: () => [200, plain] });
    assert.equal((await old.history()).changes.canPoll, undefined);
    await assert.rejects(old.vote([1]), /Unsupported member polls/);
    assert.deepEqual(old.sent(), [["GET", "messages", undefined]]);
    await assert.rejects((await signedIn(t, { memberMessages: () => [200, { ...plain, messages: [row(1, { poll: poll() })] }] })).history());
});

const asked = { question: "Which one?", answers: [{ text: "This", emoji: "❤" }, { text: "That" }], multiple: true, hours: 72 };
const posted = (more, content = asked.question) => row(7, { content, poll: poll([answer(1, 0, false, { text: "This", emoji: "❤️" }), answer(2, 0, false, { text: "That" })], { multiple: true, ...more }) });

test("a new poll is one line of visible text each, within Discord's limits", () => {
    assert.deepEqual(newPoll(asked), asked);
    assert.equal(pollText("  a\r\nb\u2028c\ud83d \t"), "a b c");
    assert.equal(pollText("\u200f\u05e9\u05dc\u05d5\u05dd\u202c"), "\u05e9\u05dc\u05d5\u05dd", "the host refuses direction marks");
    for (const mark of "\u061c\u200e\u200f\u202a\u202e\u2066\u2069") assert.throws(() => newPoll({ ...asked, question: "a" + mark + "b" }), /Invalid/);
    for (const empty of ["", " ", "\u200b", "\n", "\ufe0f"]) assert.equal(pollText(empty), "");
    const ten = Array.from({ length: 11 }, () => ({ text: "a" }));
    assert.equal(newPoll({ ...asked, answers: ten.slice(1), question: "😀".repeat(300) }).answers.length, 10);
    for (const bad of [{ question: " a" }, { question: "" }, { question: "a".repeat(301) }, { question: "a\nb" }, { answers: [] }, { answers: ten }, { answers: [{ text: "a".repeat(56) }] },
        { answers: [{ text: "\u200b" }] }, { answers: [{ text: "a", emoji: "a" }] }, { answers: [{ text: "a", id: 1 }] }, { hours: 0 }, { hours: 769 }, { hours: 1.5 }, { multiple: 1 }, { more: 1 }]) {
        assert.throws(() => newPoll({ ...asked, ...bad }), /Invalid/, JSON.stringify(bad));
    }
});

test("a poll is posted with its nonce and ended by its author, and refusals keep the visit", async t => {
    let reply;
    const member = await signedIn(t, { memberMessages: () => [200, page([])], memberPolls: () => reply });
    reply = [200, posted()];
    assert.equal((await member.create(asked)).poll.answers[0].emoji, "❤️", "the host may write an emoji in another way");
    reply = [200, posted({ answers: [answer(1, 0, false, { text: "This", emoji: "🧡" }), answer(2, 0, false, { text: "That" })] })];
    assert.equal((await member.create(asked)).poll.answers[0].emoji, "🧡");
    const thing = more => posted({ answers: [answer(1, 0, false, { text: "This", ...more }), answer(2, 0, false, { text: "That" })] });
    for (const other of [posted({ question: "Another?" }), thing({ emoji: undefined }), thing({}), thing({ emoji: "❤️", text: "Thus" })]) {
        reply = [200, other];
        await assert.rejects(member.create(asked));
    }
    reply = [200, { ...posted(), authorId: "m_" + "x".repeat(43) }];
    await assert.rejects(member.create(asked));
    reply = [409, { error: "Conflict" }];
    assert.equal(await member.create(asked), "posted");
    reply = [422, { error: "Unprocessable Entity", code: "automod", message: "Not here" }];
    assert.deepEqual(await member.create(asked), { autoModMessage: "Not here" });
    reply = [429, { error: "Too Many Requests", retryAfterMs: 5000, reason: "slowmode" }];
    assert.deepEqual(await member.create(asked), { rateLimited: { retryAfterMs: 5000, slowmode: true } });
    reply = [403, { error: "Forbidden" }];
    await assert.rejects(member.create(asked), /HTTP status 403/);
    await assert.rejects(member.end(), /HTTP status 403/);
    reply = [200, { changed: false, poll: poll(undefined, { ended: true }) }];
    assert.equal((await member.end()).ended, true);
    reply = [200, { changed: true, poll: poll() }];
    await assert.rejects(member.end());
    const sent = member.sent();
    assert.deepEqual([sent[0], sent.at(-1)], [["POST", "polls", { nonce: "n", ...asked }], ["POST", "polls/msg-1/end", undefined]]);
    await assert.rejects(member.create({ ...asked, hours: 0 }));
    await assert.rejects(member.create(asked, "a b"));
    await assert.rejects(member.end("msg-1/../msg-2"));
    assert.equal(member.sent().length, sent.length);
    assert.equal(await member.state(), "active");

    const { canPoll: _, ...plain } = page([]);
    const old = await signedIn(t, { memberMessages: () => [200, plain] });
    for (const call of [old.create(asked), old.end()]) await assert.rejects(call, /Unsupported member polls/);
    assert.deepEqual(old.sent(), []);
});

// The hook of an open channel, against a small host with one poll.
async function channel(t) {
    const runtime = createHookRuntime(), calls = [], stub = () => {};
    const host = { poll: poll([answer(1, 1), answer(2)]) };
    let directory = 0, reads = 0;
    const read = () => ({ messages: [row(1, { poll: host.poll }), ...host.more ?? []], authors: [alice], nextCursor: null,
        changes: { latest: "0", updated: [], deleted: [], reset: false, canManage: false, canPoll: host.canPoll ?? true } });
    const api = {
        async history() {
            reads++;
            return read();
        },
        pollCreate: async () => host.saved,
        async pollVote(...args) {
            calls.push(args.slice(4));
            if (host.fail) throw host.fail;
            if (host.closed) return "closed";
            const had = host.poll.answers.map(({ count, me }) => count - Number(me));
            host.poll = poll(had.map((count, i) => answer(i + 1, count + Number(args[6].includes(i + 1)), args[6].includes(i + 1))));
            if (host.lose) throw new Error("lost answer");
            return host.poll;
        }
    };
    const { useHistory } = createLoader({ host: { api, memberPolls: api, messageLive: undefined, ...runtime.react }, globals: {
        document: { hidden: false, addEventListener: stub, removeEventListener: stub }, crypto, Error, setTimeout: () => 0, clearTimeout: stub
    } })("history.ts", "useHistory");
    runtime.mount(() => useHistory({
        address, session: { visit: "visit", memberId: alice, check: stub, disconnect: stub }, liveKey: undefined,
        server: { origin, id, members: [{ id: alice }], memberMessageActions: { version: 1 }, memberPolls: { version: 1 } },
        channel: { id: "general", type: "text" }, revoked: stub, refreshDirectory: { current: () => { directory++; } },
        messageRefresh: { current: stub }, beginDelete: () => stub
    }));
    t.after(() => runtime.unmount());
    const settle = async () => { for (let i = 0; i < 12; i++) await setImmediate(); };
    await settle();
    return { host, calls, settle, view: () => runtime.view, counts: () => runtime.view.messages[0].poll.answers.map(({ count, me }) => [count, me]),
        directory: () => directory, reads: () => reads };
}

test("a vote counts once the host has it, and an unclear answer is settled by a new page", async t => {
    const chat = await channel(t);
    const message = chat.view().messages[0];
    const voting = chat.view().vote(message, [2]);
    assert.deepEqual(chat.counts(), [[1, false], [0, false]], "nothing is counted in advance");
    await voting;
    await chat.settle();
    assert.deepEqual(chat.counts(), [[1, false], [1, true]]);
    assert.deepEqual(chat.calls, [["visit", "msg-1", [2]]]);

    chat.host.lose = true;
    await assert.rejects(chat.view().vote(message, [1]));
    await chat.settle();
    assert.deepEqual(chat.counts(), [[2, true], [0, false]], "the host has it");
    assert.equal(chat.calls.length, 2, "and nobody asked again");

    chat.host.lose = false;
    chat.host.fail = new Error("Unexpected HTTP status 403");
    await assert.rejects(chat.view().vote(message, []));
    assert.equal(chat.directory(), 1, "the rights are read again");
    chat.host.fail = undefined;
    chat.host.closed = true;
    chat.host.poll = { ...chat.host.poll, ended: true };
    await assert.rejects(chat.view().vote(message, []), /closed/);
    await chat.settle();
    assert.equal(chat.view().messages[0].poll.ended, true);
});

test("a vote changes one message, the host gives the right to start, and a repeated post is read again", async t => {
    const chat = await channel(t);
    assert.equal(chat.view().canPoll, true);
    chat.host.more = [row(2, { poll: poll() })];
    chat.host.canPoll = false;
    chat.view().refresh();
    await chat.settle();
    assert.equal(chat.view().canPoll, false);
    await chat.view().vote(chat.view().messages[0], [2]);
    assert.deepEqual(chat.view().messages[1].poll, poll());
    // The poll of the first attempt may be older than this page, or gone.
    chat.host.saved = row(3, { poll: poll() });
    const reads = chat.reads();
    await chat.view().createPoll(asked, "n", true);
    await chat.settle();
    assert.deepEqual([chat.view().messages.map(({ id: message }) => message), chat.reads() > reads], [["msg-1", "msg-2"], true]);
});

test("a page that only has other votes redraws the row, and an equal one does not", () => {
    const old = [row(1, { poll: poll() })];
    assert.equal(refreshHistory(old, [row(1, { poll: poll() })], false), old);
    assert.notEqual(refreshHistory(old, [row(1, { poll: poll([answer(1, 1), answer(2)]) })], false), old);
});
