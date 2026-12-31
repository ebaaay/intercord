import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { address, alice, aliceVisit, base, bob, fixture, historyCursor, id, native, origin } from "./desktopFixture.mjs";
import { createHookRuntime } from "../fixtures/hookRuntime.mjs";
import { directoryHost, everyone } from "./memberDirectoryHost.mjs";
import { createLoader } from "./pluginLoader.mjs";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { parseMessagePage } = await import("../plugin/chat.ts");
const { parsePins } = await import("../plugin/membershipPins.ts");
const { liveBridge } = await import("../plugin/liveBridge.ts");
hooks.deregister();

const time = "2026-12-01T12:00:00.000Z", later = "2026-12-01T12:05:00.000Z";
const row = (number, more = {}) => ({ id: "msg-" + number, authorId: alice, content: "text " + number, createdAt: time, ...more });
const page = (messages, more = {}) => ({
    messages, authors: messages.length ? [alice] : [], nextCursor: null, canManage: false, change: "0",
    updated: [], deleted: [], reset: false, ...more
});

async function signedIn(t, options) {
    const host = fixture(t, { historyPagination: true, messageAttachments: () => assert.fail("old route"), ...options });
    const event = { sender: new EventEmitter() };
    const wait = async state => {
        for (let i = 0; i < 40; i++) {
            await setImmediate();
            if ((await native.status(event, aliceVisit)).state === state) return;
        }
        assert.fail("still waiting for " + state);
    };
    await native.observe(event, aliceVisit, "101", address);
    await native.signIn(event, aliceVisit, origin, id);
    await wait("inactive");
    await native.join(event, aliceVisit, origin, id);
    await wait("active");
    await native.community(event, address, aliceVisit);
    const room = [address, origin, id, "general"], before = host.requests.length;
    return {
        ...host, state: async () => (await native.status(event, aliceVisit)).state,
        sent: () => host.requests.slice(before).map(({ method, path, body }) => [method, path.replace(base, ""), body]),
        pins: before => native.pins(event, ...room, aliceVisit, before),
        pin: (message, value) => native.pin(event, ...room, aliceVisit, message, value),
        history: (cursor, since) => native.history(event, ...room, aliceVisit, cursor, since),
        send: (content, reply, files, mention) => native.send(event, ...room, content, "n", reply, undefined, aliceVisit, files, mention),
        edit: (message, content, nonce = "n") => native.edit(event, ...room, message, content, undefined, aliceVisit, nonce),
        remove: (message, nonce = "n") => native.remove(event, ...room, message, undefined, aliceVisit, nonce)
    };
}

test("a member replies, edits, deletes and catches up through the community's routes", async t => {
    const file = { id: "att-" + "a".repeat(64), filename: "a.txt", contentType: "text/plain", size: 1, sha256: "b".repeat(64) };
    const answers = [
        [200, page([row(2)], { change: "3.0a" })],
        [200, page([], { change: "5.0b", updated: [row(1, { editedAt: later })], authors: [alice], deleted: ["msg-3"] })],
        [200, row(4, { content: "answer", replyTo: "msg-2" })],
        [200, row(5, { content: "", replyTo: "msg-2", parentDeleted: true, attachments: [file] })],
        [200, row(4, { content: "new", replyTo: "msg-2", editedAt: later })],
        // A repeated edit returns a version that is newer still.
        [200, row(4, { content: "newest", replyTo: "msg-2", editedAt: later })],
        [204]
    ];
    const member = await signedIn(t, { memberMessages: () => answers.shift() });
    const first = await member.history();
    assert.deepEqual(first, {
        messages: [row(2)], authors: [alice], nextCursor: null,
        changes: { latest: "3.0a", updated: [], deleted: [], reset: false, canManage: false }
    });
    const next = await member.history(historyCursor(2), "3.0a");
    assert.deepEqual(next.changes, {
        latest: "5.0b", updated: [row(1, { editedAt: later })], deleted: ["msg-3"], reset: false, canManage: false
    });
    assert.equal((await member.send("answer", "msg-2")).replyTo, "msg-2");
    assert.equal((await member.send("", "msg-2", [file.id])).parentDeleted, true);
    assert.equal((await member.edit("msg-4", "new")).content, "new");
    assert.equal((await member.edit("msg-4", "new")).content, "newest");
    assert.deepEqual(await member.remove("msg-4", "d"), { id: "msg-4" });
    const path = "/channels/general/messages";
    assert.deepEqual(member.sent(), [
        ["GET", path, undefined],
        ["GET", path + "?cursor=" + historyCursor(2) + "&since=3.0a", undefined],
        ["POST", path, { content: "answer", nonce: "n", replyTo: "msg-2" }],
        ["POST", path, { content: "", nonce: "n", attachments: [file.id], replyTo: "msg-2" }],
        ["PATCH", path + "/msg-4", { content: "new", nonce: "n" }],
        ["PATCH", path + "/msg-4", { content: "new", nonce: "n" }],
        ["DELETE", path + "/msg-4", { nonce: "d" }]
    ]);
});

test("a refused action or channel keeps the visit, and an ended session ends it", async t => {
    let status = 403;
    const member = await signedIn(t, { memberMessages: () => [status, { error: "redacted" }] });
    // MANAGE_MESSAGES was taken away a moment ago.
    await assert.rejects(member.remove("msg-1"));
    await assert.rejects(member.edit("msg-1", "x"));
    await assert.rejects(member.send("x"));
    assert.equal(await member.history(), "revoked");
    for (status of [404, 409, 422, 429, 503]) await assert.rejects(member.remove("msg-1"));
    assert.equal(await member.state(), "active");
    status = 401;
    await assert.rejects(member.remove("msg-1"));
    assert.equal(await member.state(), "disconnected");
});

test("nothing is sent for a bad target, a missing nonce, or a host without these routes", async t => {
    const member = await signedIn(t, { memberMessages: () => assert.fail("sent") });
    for (const target of ["msg-0", "msg-01", "guest-1", "msg-1/../msg-2", "msg-9223372036854775808", undefined]) {
        await assert.rejects(member.edit(target, "x"));
        await assert.rejects(member.remove(target));
        if (target !== undefined) await assert.rejects(member.send("x", target));
    }
    await assert.rejects(member.edit("msg-1", "x", ""));
    await assert.rejects(member.edit("msg-1", " \n"));
    await assert.rejects(member.remove("msg-1", null));
    for (const since of [1, "", "8.A", "1&x=1", null]) await assert.rejects(member.history(undefined, since));
    assert.deepEqual(member.sent(), []);
    assert.equal(await member.state(), "active");

    const old = await signedIn(t, {});
    await assert.rejects(old.edit("msg-1", "x"), /Unsupported member action/);
    await assert.rejects(old.remove("msg-1"), /Unsupported member action/);
    await assert.rejects(old.send("x", "msg-1"), /Unsupported member action/);
    await assert.rejects(old.history(undefined, "1.0a"), /Invalid message change/);
    assert.deepEqual(old.sent(), []);
    assert.equal(await old.state(), "active");
});

test("answers that do not fit the request are refused", async t => {
    let answer;
    const member = await signedIn(t, { memberMessages: () => answer });
    for (const wrong of [
        row(4, { content: "answer" }), row(4, { content: "answer", replyTo: "msg-1" }),
        row(4, { content: "other", replyTo: "msg-2" }), row(4, { content: "answer", replyTo: "msg-2", authorId: bob }),
        row(4, { content: "answer", replyTo: "msg-4" }), row(4, { content: "answer", replyTo: "msg-2", extra: 1 })
    ]) {
        answer = [200, wrong];
        await assert.rejects(member.send("answer", "msg-2"));
    }
    for (const wrong of [row(4, { content: "new" }), row(5, { content: "new", editedAt: later }),
        row(4, { content: "new", editedAt: "2026-12-01T11:59:59.999Z" }), row(4, { editedAt: later, authorId: bob })]) {
        answer = [200, wrong];
        await assert.rejects(member.edit("msg-4", "new"));
    }
    answer = [200, { id: "msg-4" }];
    await assert.rejects(member.remove("msg-4"));
});

test("a page with impossible changes is refused whole", () => {
    const good = page([row(9)], { change: "4.0a", updated: [row(2), row(5)], deleted: ["msg-3"] });
    assert.equal(parseMessagePage(good, undefined, "0").changes.updated.length, 2);
    assert.equal(parseMessagePage(page([row(9)], { reset: true }), undefined, "1.0a").changes.reset, true);
    for (const [bad, since] of [
        [good, undefined], [page([], { reset: true }), undefined], [{ ...good, reset: true }, "1.0a"],
        [{ ...good, deleted: ["msg-2"] }, "1.0a"], [{ ...good, deleted: ["msg-9"] }, "1.0a"], [{ ...good, deleted: ["msg-4", "msg-3"] }, "1.0a"],
        [{ ...good, deleted: [3] }, "1.0a"], [{ ...good, updated: [row(5), row(2)] }, "1.0a"], [{ ...good, change: 4 }, "1.0a"],
        [{ ...good, change: "4 x" }, "1.0a"], [{ ...good, canManage: 1 }, "1.0a"], [{ ...good, authors: [alice, bob] }, "1.0a"],
        [{ ...good, updated: [row(2, { authorId: bob })] }, "1.0a"], [{ ...good, extra: 1 }, "1.0a"],
        [page([row(3, { parentDeleted: true })]), undefined], [page([row(3, { replyTo: "msg-1", parentDeleted: false })]), undefined]
    ]) assert.throws(() => parseMessagePage(bad, undefined, since), JSON.stringify(bad));
});

test("a short message page can continue from its oldest message", () => {
    const cursor = historyCursor(7);
    assert.equal(parseMessagePage(page([row(7), row(8)], { nextCursor: cursor })).nextCursor, cursor);
    assert.throws(() => parseMessagePage(page([row(7), row(8)], { nextCursor: historyCursor(8) })));
    assert.throws(() => parseMessagePage(page([], { nextCursor: cursor })));
});

test("a full page and a hundred changed messages may all have different authors", () => {
    const author = number => "m_" + String(number).padStart(43, "A");
    const updated = Array.from({ length: 100 }, (_, i) => row(i + 1, { authorId: author(i + 1), editedAt: later }));
    const messages = Array.from({ length: 50 }, (_, i) => row(i + 101, { authorId: author(i + 101) }));
    const all = [...updated, ...messages].map(message => message.authorId);
    const most = page(messages, { authors: all, change: "2.0a", updated });
    assert.equal(parseMessagePage(most, undefined, "1.0a").authors.length, 150);
    const one = page(messages, { authors: [all[0], ...all.slice(100)], change: "2.0a", updated: updated.slice(0, 1) });
    assert.equal(parseMessagePage(one, undefined, "1.0a").authors.length, 51);
    // Not one more than the messages have.
    for (const extra of [{ ...most, authors: [...all, author(151)] }, page(messages, { authors: [...all.slice(100), author(151)] })])
        assert.throws(() => parseMessagePage(extra, undefined, extra.updated.length ? "1.0a" : undefined));
});

// One socket at a time, as liveBridge opens them.
function liveFixture(t) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const sockets = [];
    const bridge = liveBridge((_query, handlers) => {
        const socket = {
            sent: [], send: text => socket.sent.push(JSON.parse(text)), close() {}, drop: handlers.close,
            frame: value => handlers.message(JSON.stringify(value)),
            ready: () => socket.frame({ op: "ready", epoch: "e", seq: 0 })
        };
        sockets.push(socket);
        return socket;
    });
    t.after(() => bridge.stop());
    return { bridge, sockets, tick: ms => t.mock.timers.tick(ms) };
}

test("one socket carries the channel's notices, and asks again after a reconnect", { timeout: 5000 }, async t => {
    const { bridge, sockets, tick } = liveFixture(t);
    let notice = bridge.watchMessages("general");
    sockets[0].ready();
    assert.deepEqual(sockets[0].sent, [{ op: "watch", channel: "general" }]);
    sockets[0].frame({ op: "watching", channel: "general" });
    assert.equal(await notice, "refresh");
    // A burst while nobody waits is one notice.
    for (const kind of ["create", "update", "delete"]) sockets[0].frame({ op: "message", channel: "general", kind });
    assert.equal(await bridge.nextMessages("general"), "refresh");
    sockets[0].frame({ op: "message", channel: "staff", kind: "create" });
    notice = bridge.nextMessages("general");
    tick(20_000);
    assert.equal(await notice, "idle");

    notice = bridge.nextMessages("general");
    sockets[0].drop();
    assert.equal(await notice, "offline");
    notice = bridge.nextMessages("general");
    tick(1000);
    sockets[1].ready();
    assert.deepEqual(sockets[1].sent, [{ op: "watch", channel: "general" }]);
    sockets[1].frame({ op: "watching", channel: "general" });
    assert.equal(await notice, "refresh");

    // Moving to another channel ends the old request.
    notice = bridge.nextMessages("general");
    const other = bridge.watchMessages("news");
    assert.equal(await notice, "closed");
    assert.equal(await bridge.nextMessages("general"), "closed");
    bridge.unwatchMessages("general");
    sockets[1].frame({ op: "watching", channel: "news" });
    assert.equal(await other, "refresh");
    assert.deepEqual(sockets[1].sent.slice(1), [{ op: "watch", channel: null }, { op: "watch", channel: "news" }]);
});

test("a refused channel falls back to polling and rereads the directory; odd frames reconnect", { timeout: 5000 }, async t => {
    const { bridge, sockets } = liveFixture(t);
    const notice = bridge.watchMessages("general");
    sockets[0].ready();
    assert.equal(await bridge.wait(), "refresh");
    const directory = bridge.wait();
    sockets[0].frame({ op: "unwatched", channel: "general" });
    assert.equal(await notice, "offline");
    assert.equal(await directory, "refresh");
    const next = bridge.watchMessages("general");
    sockets[0].frame({ op: "watching", channel: "general" });
    assert.equal(await next, "refresh");
    const lost = bridge.nextMessages("general");
    sockets[0].frame({ op: "message", channel: "general", kind: "text", content: "leak" });
    assert.equal(await lost, "offline");
});

let edits = 0;
const editTime = () => new Date(Date.parse(later) + edits++).toISOString();

test("a refused channel is asked for again once a minute and after a change of rights, not more often", { timeout: 5000 }, async t => {
    const { bridge, sockets, tick } = liveFixture(t);
    const [socket] = sockets, refuse = () => socket.frame({ op: "unwatched", channel: "general" });
    const asked = () => socket.sent.filter(({ op }) => op === "watch").length;
    let notice = bridge.watchMessages("general");
    socket.ready();
    refuse();
    assert.equal(await notice, "offline");
    notice = bridge.nextMessages("general");
    const pong = () => socket.frame({ op: "pong", epoch: "e", seq: 0 });
    for (let i = 0; i < 4; i++) {
        tick(14_999);
        assert.equal(asked(), 1);
        tick(1);
        pong();
    }
    assert.equal(asked(), 2);
    // Another refusal is no news to the view.
    assert.equal(await notice, "idle");
    notice = bridge.nextMessages("general");
    refuse();
    socket.frame({ op: "event", epoch: "e", seq: 1, kind: "update" });
    assert.equal(asked(), 3);
    socket.frame({ op: "watching", channel: "general" });
    assert.equal(await notice, "refresh");

    // Allowed again, so nothing more is asked, nor for a channel that was left.
    socket.frame({ op: "event", epoch: "e", seq: 2, kind: "update" });
    assert.equal(asked(), 3);
    refuse();
    bridge.unwatchMessages("general");
    const before = asked();
    for (let i = 0; i < 5; i++) {
        tick(15_000);
        socket.frame({ op: "pong", epoch: "e", seq: 2 });
    }
    assert.equal(asked(), before);
});

// The hook itself, against a small host that keeps messages and a change log.
function conversation(t, { live = true } = {}) {
    const runtime = createHookRuntime(), stub = () => {}, calls = [], timers = new Map();
    const channel = { rows: Array.from({ length: 120 }, (_, i) => row(i + 1)), log: [], fail: false };
    let waiting, queued = [], checks = 0;
    const receipts = new Set();
    const change = (number, next) => {
        channel.log.push(number);
        channel.rows = channel.rows.flatMap(message => message.id !== "msg-" + number ? message : next ? { ...message, ...next } : []);
    };
    const read = (cursor, since) => {
        const before = cursor === undefined ? Infinity : Number(cursor);
        const below = channel.rows.filter(message => Number(message.id.slice(4)) < before);
        const messages = below.slice(-50), touched = new Set(since === undefined ? [] : channel.log.slice(Number(since.split(".")[0])));
        const now = number => channel.rows.find(message => message.id === "msg-" + number);
        return {
            messages, authors: [alice], nextCursor: below.length > 50 ? messages[0].id.slice(4) : null,
            changes: {
                latest: channel.log.length + ".0a", canManage: false, canPin: channel.canPin, reset: !!channel.reset,
                updated: channel.reset ? [] : [...touched].map(now).filter(Boolean),
                deleted: channel.reset ? [] : [...touched].filter(number => !now(number)).map(number => "msg-" + number)
            }
        };
    };
    const api = {
        async history(...args) {
            calls.push(["history", args[5], args[6]]);
            if (channel.fail) throw new Error("offline");
            const answer = read(args[5], args[6]);
            if (args[5] !== undefined) await channel.slow?.();
            return answer;
        },
        async edit(...args) {
            calls.push(["edit", args[4], args[5], args[8]]);
            if (channel.fail) throw new Error("lost answer");
            // A known nonce answers with the message as it is now.
            if (!receipts.has(args[8])) change(Number(args[4].slice(4)), { content: args[5], editedAt: editTime() });
            receipts.add(args[8]);
            if (channel.silent) throw new Error("lost answer");
            return channel.rows.find(message => message.id === args[4]);
        },
        async remove(...args) {
            calls.push(["remove", args[4], args[7]]);
            if (channel.fail) throw new Error("lost answer");
            change(Number(args[4].slice(4)));
            return { id: args[4] };
        },
        async send(...args) {
            calls.push(["send", args[4], ...args.slice(9)]);
            throw new Error("Unexpected HTTP status 403");
        }
    };
    const notify = value => {
        const resolve = waiting;
        waiting = undefined;
        if (resolve) resolve(value);
        else queued.push(value);
    };
    const next = async () => queued.shift() ?? new Promise(resolve => { waiting = resolve; });
    const host = {
        api, messageLive: live ? { watchMessages: next, nextMessages: next, unwatchMessages: async () => {} } : undefined,
        ...runtime.react
    };
    const { useHistory } = createLoader({ host, globals: {
        document: { hidden: false, addEventListener: stub, removeEventListener: stub }, crypto,
        performance, setTimeout: (run, ms) => { timers.set(run, ms); return run; }, clearTimeout: run => timers.delete(run)
    } })("history.ts", "useHistory");
    const room = {
        address, session: { visit: "visit", memberId: alice, check: () => { checks++; }, disconnect: stub }, liveKey: "key",
        server: { origin, id, members: [{ id: alice }], memberMessageActions: { version: 1 } },
        channel: { id: "general", type: "text" }, revoked: stub, refreshDirectory: { current: stub },
        messageRefresh: { current: stub }, beginDelete: () => stub
    };
    const settle = async () => {
        for (let i = 0; i < 12; i++) await setImmediate();
        return runtime.view;
    };
    t.after(runtime.unmount);
    runtime.mount(() => useHistory(room));
    return {
        calls, channel, change, notify, settle, room, timers, checks: () => checks, view: () => runtime.view,
        ids: view => Array.from(view.messages, message => message.id),
        async poll() {
            const due = [...timers.keys()];
            timers.clear();
            for (const run of due) run();
            return settle();
        }
    };
}

test("a deletion and an edit missed while away reach the pages that were scrolled back to", async t => {
    const chat = conversation(t);
    let view = await chat.settle();
    view.loadOlder(() => {});
    view = await chat.settle();
    assert.equal(view.messages.length, 100);
    chat.channel.rows[39].replyTo = "msg-30";
    chat.notify("refresh");
    await chat.settle();

    // The connection drops, and others go on: message 25 is deleted, 30 as
    // well, which 40 answers, and 35 is edited. All are older than the newest page.
    chat.notify("offline");
    chat.channel.fail = true;
    view = await chat.settle();
    assert.ok(chat.ids(view).includes("msg-25"));
    chat.change(25);
    chat.change(30);
    chat.change(35, { content: "corrected", editedAt: later });
    chat.channel.fail = false;
    chat.notify("refresh");
    view = await chat.settle();
    assert.deepEqual(chat.calls.at(-1), ["history", undefined, "0.0a"]);
    const ids = chat.ids(view);
    assert.deepEqual([ids.includes("msg-25"), ids.includes("msg-30"), ids.length], [false, false, 98]);
    assert.equal(view.messages.find(message => message.id === "msg-35").content, "corrected");
    assert.equal(view.offline, false);

    // Only later changes are asked for, and a reset drops the older pages.
    chat.notify("refresh");
    await chat.settle();
    assert.deepEqual(chat.calls.at(-1), ["history", undefined, "3.0a"]);
    chat.channel.reset = true;
    chat.notify("refresh");
    view = await chat.settle();
    assert.equal(view.messages.length, 50);
    assert.equal(typeof view.loadOlder, "function");
});

test("a reply shows that its parent was deleted elsewhere", async t => {
    const chat = conversation(t);
    chat.channel.rows[89].replyTo = "msg-60";
    let view = await chat.settle();
    view.loadOlder(() => {});
    view = await chat.settle();
    assert.equal(view.messages.find(message => message.id === "msg-60").content, "text 60");
    chat.change(60);
    // The host marks replies in its answers. This one is outside them.
    chat.channel.rows = chat.channel.rows.concat(Array.from({ length: 45 }, (_, i) => row(121 + i)));
    chat.notify("refresh");
    view = await chat.settle();
    assert.equal(chat.ids(view).includes("msg-60"), false);
    assert.equal(view.messages.find(message => message.id === "msg-90").parentDeleted, true);
});

test("one read a minute while changes are announced, and polling takes over when they are not", async t => {
    const chat = conversation(t);
    const waits = () => [...chat.timers.values()];
    await chat.settle();
    assert.deepEqual(waits(), [4000]);
    chat.notify("refresh");
    await chat.settle();
    assert.deepEqual(waits(), [60_000]);
    const reads = chat.calls.length;
    chat.notify("idle");
    await chat.settle();
    assert.equal(chat.calls.length, reads);
    // A change that nobody announced still arrives.
    chat.change(118);
    assert.equal(chat.ids(await chat.poll()).includes("msg-118"), false);
    assert.deepEqual(waits(), [60_000]);

    chat.notify("offline");
    await chat.settle();
    assert.equal(chat.calls.length, reads + 2);
    assert.deepEqual(waits(), [4000]);
    chat.change(119);
    assert.equal(chat.ids(await chat.poll()).includes("msg-119"), false);

    // Another notice, such as a role change, reads the member's rights again.
    chat.notify("refresh");
    await chat.settle();
    const before = chat.calls.length;
    chat.room.messageRefresh.current();
    await chat.settle();
    assert.equal(chat.calls.length, before + 1);

    const alone = conversation(t, { live: false });
    await alone.settle();
    assert.equal(alone.timers.size, 1);
});

test("the same action after a lost answer keeps its nonce, and a new one gets its own", async t => {
    const chat = conversation(t);
    const view = await chat.settle();
    const target = view.messages.at(-1);
    chat.channel.fail = true;
    await assert.rejects(view.edit(target, "first"));
    await assert.rejects(view.remove(target));
    assert.equal(chat.checks(), 2);
    chat.channel.fail = false;
    await view.edit(target, "first");
    await view.edit(target, "second");
    await view.edit(target, "first");
    await view.remove(target);
    const nonces = kind => chat.calls.filter(call => call[0] === kind).map(call => call.at(-1));
    const [lost, again, second, third] = nonces("edit");
    assert.equal(lost, again);
    assert.equal(new Set([again, second, third]).size, 3);
    assert.equal(new Set(nonces("remove")).size, 1);
    assert.equal(chat.ids(await chat.settle()).includes(target.id), false);
});

test("an edit whose answer was lost does not swallow the same text later", async t => {
    const chat = conversation(t);
    const newest = async () => (await chat.settle()).messages.at(-1);
    const stored = () => chat.channel.rows.at(-1).content;
    chat.channel.silent = true;
    const target = await newest();
    await assert.rejects(chat.view().edit(target, "A"));
    chat.channel.silent = false;
    chat.notify("refresh");
    assert.equal((await newest()).content, "A");
    await chat.view().edit(target, "B");
    assert.equal(stored(), "B");
    await chat.view().edit(target, "A");
    assert.equal(stored(), "A");
    assert.equal((await newest()).content, "A");

    // Nor when another device made the edit in between.
    chat.channel.silent = true;
    await assert.rejects(chat.view().edit(await newest(), "C"));
    chat.channel.silent = false;
    chat.change(120, { content: "from the phone", editedAt: editTime() });
    chat.notify("refresh");
    assert.equal((await newest()).content, "from the phone");
    await chat.view().edit(await newest(), "C");
    assert.equal(stored(), "C");
});

test("after an own deletion the replies lose their quote at once", async t => {
    const chat = conversation(t);
    chat.channel.rows[119].replyTo = "msg-115";
    const view = await chat.settle();
    const reads = chat.calls.length;
    await view.remove(view.messages.find(message => message.id === "msg-115"));
    const { messages } = await chat.settle();
    assert.equal(messages.at(-1).parentDeleted, true);
    assert.equal(chat.calls.length, reads + 1, "nothing was read again");
});

test("a failed read is tried again soon, also while changes are announced", async t => {
    const chat = conversation(t);
    await chat.settle();
    chat.channel.fail = true;
    chat.notify("refresh");
    assert.equal((await chat.settle()).offline, true);
    assert.deepEqual([...chat.timers.values()], [4000]);
    chat.channel.fail = false;
    assert.equal((await chat.poll()).offline, false);
    assert.deepEqual([...chat.timers.values()], [60_000]);
});

async function loadOlder(chat, view) {
    view.loadOlder(() => {});
    do view = await chat.settle(); while (view.older === "loading");
    return view;
}

test("older messages load in a busy channel, and never bring back what was deleted meanwhile", async t => {
    const chat = conversation(t);
    let view = await chat.settle();
    // While the older page is on its way, others post and the newest page is read.
    let during = [() => {}];
    chat.channel.slow = async () => {
        const next = during.shift();
        if (!next) return;
        next();
        chat.notify("refresh");
        await chat.settle();
    };
    const older = () => chat.calls.filter(call => call[1] !== undefined).length;
    view = await loadOlder(chat, view);
    assert.equal(view.older, "idle");
    assert.equal(view.messages.length, 100);
    assert.equal(older(), 1);

    // Message 10 is deleted after the page was read, so the page is read again.
    during = [() => chat.change(10)];
    view = await loadOlder(chat, view);
    assert.equal(view.older, "end");
    assert.equal(older(), 3);
    assert.equal(view.messages.length, 119);
    assert.equal(chat.ids(view).includes("msg-10"), false);
});

test("older messages stop trying in a channel that changes all the time, and can be asked for again", async t => {
    const chat = conversation(t);
    let view = await chat.settle(), next = 1;
    chat.channel.slow = async () => {
        if (next > 8) return;
        chat.change(next++);
        chat.notify("refresh");
        await chat.settle();
    };
    view = await loadOlder(chat, view);
    assert.equal(view.older, "failed");
    assert.equal(view.messages.length, 50);
    next = 9;
    view = await loadOlder(chat, view);
    assert.equal(view.older, "idle");
    assert.equal(view.messages.length, 100);
});

const pinRow = (id, pinnedAt) => ({ pinnedAt, by: alice, message: row(id) });

test("pin pagination validates a strict descending cursor and unique member messages", () => {
    const first = pinRow(1, later), second = pinRow(2, time);
    assert.deepEqual(parsePins({ pins: [first, second], more: true }), {
        pins: [{ pinnedAt: later, message: row(1) }, { pinnedAt: time, message: row(2) }], next: time
    });
    const tooMany = Array.from({ length: 51 }, (_, i) => pinRow(i + 1, new Date(Date.parse(later) - i).toISOString()));
    for (const pins of [[second, first], [first, { ...second, pinnedAt: later }], [first, { ...second, message: first.message }],
        [{ ...first, by: "stranger" }], [{ ...first, pinnedAt: "2026-02-30T12:00:00.000Z" }], tooMany, []]) {
        assert.throws(() => parsePins({ pins, more: true }), /Invalid/);
    }
    assert.throws(() => parsePins({ pins: [second], more: false }, time), /order/);
});

test("pins and reactions can be requested together and rights stay in the member history page", () => {
    const reactions = [{ emoji: "👍", count: 1, me: false }];
    const message = row(2, { pinned: true, reactions });
    const doc = page([message], { canPin: false });
    const result = parseMessagePage(doc, undefined, undefined, true, true);
    assert.deepEqual(result.messages, [message]);
    assert.equal(result.changes.canPin, false);
    assert.throws(() => parseMessagePage(doc, undefined, undefined, true));
    assert.throws(() => parseMessagePage({ ...doc, canPin: "yes" }, undefined, undefined, true, true));
    assert.throws(() => parseMessagePage(page([row(1)]), undefined, undefined, false, true));
    assert.throws(() => parseMessagePage(page([row(1, { pinned: false })], { canPin: true }), undefined, undefined, false, true));
    assert.equal(parseMessagePage(page([row(1)], { canPin: true, updated: [message] }), undefined, "0", true, true)
        .changes.updated[0].pinned, true);
});

test("pin calls are scoped to the member channel and only an empty acknowledgement confirms a write", async t => {
    const answers = [[200, { pins: [pinRow(2, later)], more: true }], [200, { pins: [pinRow(1, time)], more: false }],
        [204], [204], [200, {}], [409], [403], [503],
        [429, { error: "Too Many Requests", retryAfterMs: 1200, reason: "burst" }], [403]];
    const member = await signedIn(t, {
        memberReactions: true, memberMessages: () => [200, page([], { canPin: true })],
        memberPins: () => answers.shift()
    });
    assert.equal((await member.history()).changes.canPin, true);
    assert.equal((await member.pins()).next, later);
    assert.equal((await member.pins(later)).pins[0].message.id, "msg-1");
    assert.equal(await member.pin("msg-1", true), "confirmed");
    assert.equal(await member.pin("msg-1", false), "confirmed");
    await assert.rejects(member.pin("msg-1", true), /acknowledgement/);
    assert.equal(await member.pin("msg-1", true), "full");
    assert.equal(await member.pin("msg-1", false), "refused");
    await assert.rejects(member.pin("msg-1", true));
    assert.deepEqual(await member.pin("msg-1", true), { rateLimited: { retryAfterMs: 1200, slowmode: false } });
    assert.equal(await member.pins(), "revoked");
    await assert.rejects(member.pin("msg-1", "yes"));
    await assert.rejects(member.pin("msg-1/../../x", true));
    await assert.rejects(member.pins("bad&before=" + time));
    assert.equal(await member.state(), "active");
    const prefix = "/channels/general/pins";
    assert.deepEqual(member.sent(), [
        ["GET", "/channels/general/messages?with=reactions,pins", undefined],
        ["GET", prefix, undefined], ["GET", prefix + "?before=" + encodeURIComponent(later), undefined],
        ...["PUT", "DELETE", "PUT", "PUT", "DELETE", "PUT", "PUT"].map(method => [method, prefix + "/msg-1", undefined]),
        ["GET", prefix, undefined]
    ]);
});

test("a host without the pins capability receives no pin calls or page fields", async t => {
    const member = await signedIn(t, { memberMessages: () => [200, page([])] });
    assert.equal((await member.history()).changes.canPin, undefined);
    await assert.rejects(member.pins());
    await assert.rejects(member.pin("msg-1", true));
    assert.deepEqual(member.sent(), [["GET", "/channels/general/messages", undefined]]);
});

test("the history hook follows the host's pin permission across live pages", async t => {
    const chat = conversation(t);
    chat.channel.canPin = true;
    chat.notify("refresh");
    assert.equal((await chat.settle()).pinState?.allowed, true);
    chat.channel.canPin = false;
    chat.notify("refresh");
    assert.equal((await chat.settle()).pinState?.allowed, false);
});

test("a host with mentions gets the reply's switch and is asked for mentions, and another host gets neither", async t => {
    const reply = row(4, { content: "answer", replyTo: "msg-2" }), mentions = { everyone: false, members: [alice], roles: [] };
    const answers = () => [[200, page([row(2, { mentions })])], [200, reply], [200, reply], [200, reply]];
    const host = directoryHost();
    host.members = [{ id: alice, roleIds: [], discordId: "11" }];
    host.head = { ...host.head, owner: alice, roles: [{ ...everyone, discordId: "23" }] };
    const queries = [];
    let next = answers();
    const member = await signedIn(t, {
        memberMentions: true, memberMessages: () => next.shift(),
        directory({ path }) {
            const query = new URL(path, origin).searchParams;
            queries.push(query.get("roleIds"));
            return [200, host.answer(query.get("known") ?? undefined)];
        }
    });
    assert.deepEqual((await member.history()).messages[0].mentions, mentions);
    for (const mention of [true, false, undefined]) await member.send("answer", "msg-2", undefined, mention);
    const path = "/channels/general/messages", body = { content: "answer", nonce: "n", replyTo: "msg-2" };
    assert.deepEqual(member.sent().filter(([, to]) => to.startsWith(path)), [
        ["GET", path + "?with=mentions", undefined], ["POST", path, { ...body, mentionAuthor: true }], ["POST", path, { ...body, mentionAuthor: false }], ["POST", path, body]
    ]);
    assert.ok(queries.length && queries.every(value => value === "true"));

    next = [[200, page([])], [200, reply]];
    const old = await signedIn(t, { memberMessages: () => next.shift() });
    await old.history();
    await old.send("answer", "msg-2", undefined, true);
    assert.deepEqual(old.sent(), [["GET", path, undefined], ["POST", path, body]]);
});

test("a post sends the IDs of the picked names and the reply's switch, also once more after a refusal", async t => {
    const chat = conversation(t);
    const view = await chat.settle(), own = view.messages.at(-1), other = { ...own, authorId: bob };
    const draft = { text: "hi @Ann", picked: [{ label: "@Ann", token: "<@11>" }] };
    const send = async more => { await assert.rejects(view.send({ ...draft, ...more }, "n")); };
    await send();
    await send({ reply: other });
    assert.deepEqual(chat.calls.filter(([kind]) => kind === "send"), [["send", "hi <@11>"], ["send", "hi <@11>"]], "an older host gets no switch");
    chat.calls.length = 0;
    chat.room.server.memberMentions = { version: 1 };
    // A changed row draws the view again.
    chat.change(120, { content: "new", editedAt: later });
    chat.notify("refresh");
    const newer = await chat.settle();
    for (const more of [{ reply: other }, { reply: other, quiet: true }, { reply: own }, {}]) await assert.rejects(newer.send({ ...draft, ...more }, "n"));
    assert.deepEqual(chat.calls.filter(([kind]) => kind === "send").map(([, ...rest]) => rest),
        [["hi <@11>", undefined, true], ["hi <@11>", undefined, false], ["hi <@11>", undefined, false], ["hi <@11>"]]);
});
