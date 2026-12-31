import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

import { createRuntime, modules } from "./componentRuntime.mjs";

const hooks = registerHooks({ resolve(name, context, next) { return next(/^\.\/\w+$/.test(name) ? name + ".ts" : name, context); } });
const { createMentionAlerts } = await import("../plugin/mentionAlert.ts");
const { createHostReads } = await import("../plugin/hostReads.ts");
const { mentionNames } = modules["./mentions"];
hooks.deregister();

const [alice, bob] = ["m_" + "A".repeat(43), "m_" + "B".repeat(43)];
const people = [{ id: alice, discordId: "11", name: "Ann", roleIds: [] }, { id: bob, discordId: "12", name: "Bo", roleIds: [] }];
const at = "2026-01-02T03:04:05.000Z";
const post = (number, { by = bob, to = [alice], ...more } = {}) => ({
    id: "msg-" + number, authorId: by, content: "Text " + number, createdAt: at, ...to.length && { mentions: { everyone: false, members: to, roles: [] } }, ...more
});
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

// `random` is 0 unless a test is about the waits.
function alerting(t, random = 0) {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    t.mock.method(Math, "random", () => random);
    const state = { pages: {}, muted: [], gone: false, open: "", attended: "", hidden: false, allowed: true, read: {}, reads: [], shown: [], counted: [], hold: undefined };
    const alerts = createMentionAlerts({
        async read(channel) {
            state.reads.push(channel);
            await state.hold;
            if (state.pages[channel] instanceof Error) throw state.pages[channel];
            return state.pages[channel];
        },
        room: channel => state.gone ? undefined : { names: mentionNames({ members: people }, alice), muted: state.muted.includes(channel) },
        open: channel => channel === state.open, hidden: () => state.hidden, allowed: () => state.allowed,
        attended: channel => channel === state.attended,
        isRead: (channel, number) => number <= BigInt(state.read[channel] ?? 0),
        counted: (channel, _newest, numbers) => state.counted.push([channel, ...numbers.map(Number)]),
        show: (channel, { id }) => state.shown.push(channel + " " + id)
    }, Date.now);
    t.after(alerts.stop);
    return Object.assign(state, alerts, {
        async pass(ms = 5000) {
            t.mock.timers.tick(ms);
            await settle();
        }
    });
}

test("a notice alerts once, only after the host gave the page, also when it comes again", async t => {
    const room = alerting(t);
    room.pages.news = [post(3), post(4, { to: [] }), post(5)];
    room.announced("news", "msg-5", 1);
    room.announced("news", "msg-5", 1);
    assert.deepEqual(room.shown, []);
    await room.pass();
    assert.deepEqual(room.shown, ["news msg-5"], "msg-3 was no news");
    assert.deepEqual(room.counted, [["news", 3, 5]]);
    room.announced("news", "msg-5", 1);
    await room.pass();
    assert.deepEqual(room.reads, ["news"], "a repeated notice asks for nothing");

    // One that comes while the page of the last is on its way.
    let answer;
    room.hold = new Promise(resolve => { answer = resolve; });
    room.pages.news.push(post(6), post(7));
    room.announced("news", "msg-6", 1);
    await room.pass();
    room.announced("news", "msg-6", 1);
    room.announced("news", "msg-7", 1);
    room.announced("news", "msg-6", 1);
    room.pages.other = [post(5)];
    room.announced("other", "msg-5", 1);
    await room.pass();
    assert.equal(room.reads.length, 2, "nothing else is read before the answer");
    answer();
    await settle();
    await room.pass(0);
    assert.deepEqual(room.reads.slice(2), ["other"], "this channel has a pause first");
    await room.pass();
    room.shown.splice(room.shown.indexOf("other msg-5"), 1);
    assert.deepEqual(room.shown, ["news msg-5", "news msg-6", "news msg-7"]);
    assert.equal(room.reads.length, 4);
    // The open view showed a message before its notice came. No alert twice.
    room.page("news", [post(7), post(8)]);
    room.pages.news.push(post(8), post(9));
    room.known("news", "msg-7");
    room.announced("news", "msg-9", 2);
    await room.pass();
    assert.deepEqual(room.shown.slice(3), ["news msg-8", "news msg-9"]);
});

test("an old unread mention never alerts in place of a new one that was deleted or edited", async t => {
    const old = [post(3), post(4)];
    // A number is the time between two reads of the directory.
    for (const [known, page, to, count, shown] of [
        [["msg-4"], old, 5, 1, []], [["msg-4"], [...old, post(5, { editedAt: at })], 5, 1, []], [["msg-4"], [...old, post(5), post(6)], 6, 2, ["news msg-5", "news msg-6"]],
        // The directory was read between the message and its notice.
        [["msg-4", "msg-5"], [...old, post(5)], 5, 1, ["news msg-5"]], [["msg-4", "msg-5"], old, 5, 1, []],
        [["msg-3", "msg-4", "msg-5"], [post(3), post(4), post(5, { to: [] })], 5, 1, ["news msg-4"]], [["msg-3", "msg-4", 5000], old, 5, 1, []],
        [["msg-3", "msg-4", 5000, "msg-5"], [...old, post(5)], 6, 1, ["news msg-5"]], [[undefined], [post(1), post(2)], 2, 2, ["news msg-1", "news msg-2"]],
        // Nothing older is known.
        [[], [...old, post(5)], 5, 1, ["news msg-5"]], [[], old, 5, 1, []], [["msg-5"], [...old, post(5)], 5, 1, ["news msg-5"]], [["msg-9"], old, 5, 1, []]
    ]) {
        const room = alerting(t);
        for (const message of known) {
            if (typeof message === "number") await room.pass(message);
            else room.known("news", message);
        }
        room.pages.news = page;
        room.announced("news", "msg-" + to, count);
        await room.pass();
        assert.deepEqual(room.shown, shown, JSON.stringify([known, to]));
        t.mock.timers.reset();
    }
    // An alert and an ordinary message later, the next one is deleted.
    const room = alerting(t);
    room.known("news", "msg-2");
    room.pages.news = old;
    room.read.news = 3;
    room.announced("news", "msg-4", 1);
    await room.pass();
    // It mentions a role that the member got only later, so its notice had no number.
    room.pages.news = [...old, post(6)];
    room.announced("news", "msg-6");
    room.announced("news", "msg-7", 1);
    await room.pass();
    assert.deepEqual(room.shown, ["news msg-4"]);
});

test("a page or the directory may show a mention before its notice comes, and it still alerts", async t => {
    for (const directory of [false, true]) {
        const room = alerting(t);
        room.known("news", "msg-4");
        await room.pass();
        room.pages.news = [post(3), post(7), post(8)];
        room.announced("news", "msg-7", 1);
        await room.pass();
        assert.deepEqual(room.shown, ["news msg-7"]);
        room.known("news", "msg-8");
        if (directory) await room.pass(60_000);
        // It counts msg-8. The newest message is an ordinary one.
        room.pages.news.push(post(9, { to: [] }));
        room.announced("news", "msg-9", 1);
        await room.pass();
        assert.deepEqual(room.shown, ["news msg-7", "news msg-8"]);
        // And the next is deleted.
        room.announced("news", "msg-10", 1);
        await room.pass();
        assert.deepEqual(room.shown.length, 2);
        t.mock.timers.reset();
    }
});

test("after a lost connection the directory says again what is old", async t => {
    const room = alerting(t);
    room.known("news", "msg-1");
    room.pages.news = [post(2)];
    room.announced("news", "msg-2", 1);
    await room.pass();
    room.interrupted();
    // The notice of msg-6 was lost.
    room.known("news", "msg-6");
    await room.pass();
    room.pages.news = [post(2), post(6)];
    room.announced("news", "msg-7", 1);
    room.announced("news", "msg-2", 1);
    await room.pass();
    assert.deepEqual([room.shown, room.reads.length], [["news msg-2"], 2]);
    // An old notice comes again while a newer one waits.
    room.pages.news.push(post(8), post(9));
    room.announced("news", "msg-9", 2);
    room.interrupted();
    room.announced("news", "msg-8", 1);
    await room.pass();
    assert.deepEqual(room.shown.slice(1), ["news msg-8", "news msg-9"]);
});

test("a failed read keeps its notices for the next one, three times at most", async t => {
    const room = alerting(t);
    room.known("news", "msg-4");
    room.pages.news = new Error("offline");
    room.announced("news", "msg-5", 1);
    await room.pass();
    room.announced("news", "msg-6", 1);
    assert.equal(room.reads.length, 1);
    await room.pass(4999);
    assert.equal(room.reads.length, 1, "not before the pause is over");
    room.pages.news = [post(3), post(5), post(6)];
    await room.pass(1);
    assert.deepEqual(room.shown, ["news msg-5", "news msg-6"]);
    room.pages.news = new Error("offline");
    room.announced("news", "msg-7", 1);
    for (let count = 0; count < 8; count++) await room.pass();
    assert.equal(room.reads.length, 5);
    // Later ones have tries of their own. A newer one comes while a read fails.
    let fail;
    room.shown.length = room.reads.length = 0;
    room.announced("news", "msg-20", 1);
    room.hold = new Promise(resolve => { fail = resolve; });
    await room.pass();
    room.announced("news", "msg-20", 1);
    room.announced("news", "msg-21", 1);
    fail();
    await settle();
    room.pages.news = [post(20), post(21)];
    await room.pass();
    assert.deepEqual([room.shown, room.reads.length], [["news msg-20", "news msg-21"], 2]);
    // The same notice alone, while its page is on its way, asks for nothing more.
    room.pages.news.push(post(22));
    room.hold = new Promise(resolve => { fail = resolve; });
    room.announced("news", "msg-22", 1);
    await room.pass();
    room.announced("news", "msg-22", 1);
    fail();
    await settle();
    await room.pass();
    assert.deepEqual([room.shown.at(-1), room.reads.length], ["news msg-22", 3]);
});

test("one page at a time, a pause for each channel, and the notices in between together", async t => {
    const room = alerting(t);
    room.known("news", "msg-0");
    room.pages.news = Array.from({ length: 10 }, (_, i) => post(i + 1));
    for (let number = 1; number <= 10; number++) {
        room.announced("news", "msg-" + number, 1);
        await room.pass(1000);
    }
    assert.equal(room.reads.length, 2, "ten notices in ten seconds");
    await room.pass();
    assert.deepEqual([room.reads.length, room.shown.at(-1)], [3, "news msg-10"]);
    assert.deepEqual(room.shown.slice(1, 6), [2, 3, 4, 5, 6].map(number => "news msg-" + number), "every one of the joined notices counts");

    let answer;
    const names = ["a", "b", "c"];
    room.reads.length = 0;
    room.hold = new Promise(resolve => { answer = resolve; });
    for (const name of names) {
        room.pages[name] = [post(5)];
        room.announced(name, "msg-5", 1);
    }
    await room.pass();
    assert.deepEqual(room.reads, ["a"], "the others wait for the answer");
    answer();
    await settle();
    for (let count = 0; count < 3; count++) await room.pass(0);
    assert.deepEqual(room.reads, names, "the pause of one channel does not hold back another");
});

test("clients do not all read at the same moment", async t => {
    const room = alerting(t, 0.5);
    room.pages.news = [post(5)];
    room.announced("news", "msg-5", 1);
    await room.pass(1499);
    assert.deepEqual(room.reads, []);
    await room.pass(1);
    assert.deepEqual(room.reads, ["news"]);
    room.pages.news.push(post(6));
    room.announced("news", "msg-6", 1);
    await room.pass(7499);
    assert.equal(room.reads.length, 1);
    await room.pass(1);
    assert.equal(room.reads.length, 2);
});

test("no page is read when nothing can come of it", async t => {
    for (const [change, count = 1] of [
        [() => {}, 0], [() => {}, null], [room => { room.muted = ["news"]; }], [room => { room.gone = true; }], [room => { room.read.news = 5; }],
        [room => { room.open = "news"; }], [room => { Object.assign(room, { hidden: true, allowed: false }); }]
    ]) {
        for (const late of [false, true]) {
            if (late && !count) continue;
            const room = alerting(t);
            room.pages.news = [post(5)];
            if (!late) change(room);
            if (count === null) room.announced("news", "msg-5");
            else room.announced("news", "msg-5", count);
            if (late) change(room);
            await room.pass();
            assert.deepEqual([room.reads, room.shown], [[], []], change.toString());
            t.mock.timers.reset();
        }
    }
    for (const change of [{ hidden: true, open: "news" }, { hidden: true }, { allowed: false }]) {
        const room = alerting(t);
        Object.assign(room, change, { pages: { news: [post(5)] } });
        room.announced("news", "msg-5", 1);
        await room.pass();
        assert.deepEqual(room.reads, ["news"], "a hidden view of the channel does not read, and a visible client still wants the number");
        t.mock.timers.reset();
    }
});

test("no alert for a refused, lost, muted or read channel, one's own message, an edit or a deleted message", async t => {
    for (const [change, counts] of [
        [room => { room.pages.news = undefined; }], [room => { room.gone = true; }],
        [room => { room.muted = ["news"]; }, [["news", 5]]], [room => { room.read.news = 5; }], [room => { room.attended = "news"; }],
        [room => { room.pages.news = [post(5, { by: alice })]; }], [room => { room.pages.news = [post(5, { editedAt: at })]; }],
        [room => { room.pages.news = [post(4, { to: [] })]; }], [room => { room.pages.news = [post(5, { to: [bob] })]; }], [room => { room.pages.news = []; }]
    ]) {
        const room = alerting(t);
        let answer;
        room.hold = new Promise(resolve => { answer = resolve; });
        room.pages.news = [post(5)];
        room.announced("news", "msg-5", 1);
        await room.pass();
        // It happens while the page is on its way.
        const page = room.pages.news;
        change(room);
        if (page !== room.pages.news && Array.isArray(room.pages.news)) assert.notDeepEqual(room.pages.news, page);
        answer();
        await settle();
        assert.deepEqual(room.shown, [], change.toString());
        assert.deepEqual(room.counted, counts ?? [], change.toString());
        t.mock.timers.reset();
    }
});

test("nothing alerts after the visit ended while the page was on its way", async t => {
    const room = alerting(t);
    let answer;
    room.hold = new Promise(resolve => { answer = resolve; });
    room.pages.news = [post(5)];
    room.announced("news", "msg-5", 1);
    await room.pass();
    room.stop();
    answer();
    await settle();
    assert.deepEqual([room.shown, room.counted], [[], []]);
});

test("the open channel alerts from its own pages while the member looks elsewhere", async t => {
    const room = alerting(t);
    room.page("general", [post(1)]);
    assert.deepEqual(room.shown, [], "what was there before is no news");
    room.page("general", [post(1), post(2)]);
    room.page("general", [post(1), post(2)]);
    assert.deepEqual(room.shown, ["general msg-2"]);
    room.attended = "general";
    room.page("general", [post(2), post(3)]);
    room.attended = "";
    room.page("general", [post(2), post(3)]);
    assert.deepEqual(room.shown, ["general msg-2"], "msg-3 came in front of the member");
    room.page("general", Array.from({ length: 20 }, (_, i) => post(5 + i)));
    assert.equal(room.shown.length, 6, "a long absence brings at most five");
    room.muted = ["general"];
    room.page("general", [post(30)]);
    assert.equal(room.shown.length, 6);
});

// The numbers of one member on one device. `state` is the host's next answer.
function device(t, state) {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    t.mock.method(Math, "random", () => 0);
    const asked = [];
    const reads = createHostReads({
        load: async mentions => (asked.push(["load", mentions]), state.answer),
        save: async (_revision, _marks, mentions) => (asked.push(["save", mentions]), state.answer)
    }, () => {}, () => {}, () => !state.old);
    t.after(reads.stop);
    const show = latest => reads.updateChannels(Object.entries(latest).map(([id, number]) => ({ id, latestMessageId: "msg-" + number })));
    return {
        asked, show, start: reads.start, reload: async () => { await reads.snapshot().reload(); },
        numbers: () => Object.fromEntries(reads.snapshot().mentions), act: () => reads.snapshot(),
        async tick(ms) {
            t.mock.timers.tick(ms);
            await settle();
        }
    };
}
const answer = (revision, positions) => ({ revision, positions: Object.entries(positions).map(([channel, [read, mentions]]) => ({
    channel, message: read ? "msg-" + read : null, ...mentions !== undefined && { mentions }
})) });

test("an answer without numbers keeps the last ones, and reading here or elsewhere clears them", async t => {
    const state = { answer: answer(3, { general: [4, 2], news: [1, 100], other: [0, 1] }) };
    const phone = device(t, state);
    phone.show({ general: 9, news: 9, other: 2 });
    await phone.start();
    assert.deepEqual(phone.numbers(), { general: 2, news: 100, other: 1 });
    state.answer = answer(3, { general: [4], news: [1], other: [0] });
    await phone.reload();
    assert.deepEqual(phone.numbers(), { general: 2, news: 100, other: 1 });
    // Another device read a part. Nobody knows how many mentions are left.
    state.answer = answer(4, { general: [4], news: [5], other: [0] });
    await phone.reload();
    assert.deepEqual(phone.numbers(), { general: 2, other: 1 });
    phone.act().markRead("general", "msg-9");
    assert.deepEqual(phone.numbers(), { other: 1 }, "at once here");
    state.answer = answer(5, { general: [9, 0], news: [5, 3], other: [0, 1] });
    await phone.tick(0);
    assert.deepEqual(phone.numbers(), { news: 3, other: 1 });
    assert.deepEqual(phone.asked, [["load", true], ["load", true], ["load", true], ["save", true]]);
});

test("a page raises a number and never counts a message twice", async t => {
    const state = { answer: answer(3, { general: [4, 1], news: [6, 0] }) };
    const phone = device(t, state);
    phone.show({ general: 9, news: 9 });
    await phone.start();
    const { mentioned } = phone.act();
    mentioned("general", [5n]);
    assert.deepEqual(phone.numbers(), { general: 1 }, "the host's number had this one");
    for (let count = 0; count < 2; count++) mentioned("general", [3n, 5n, 8n]);
    mentioned("news", [5n, 6n]);
    assert.deepEqual(phone.numbers(), { general: 2 }, "read messages do not count");
    // A page holds the newest messages only, so the host may know of more.
    state.answer = answer(3, { general: [4, 7], news: [6, 0] });
    await phone.reload();
    mentioned("general", [8n, 9n]);
    mentioned("news", [7n, 8n]);
    assert.deepEqual(phone.numbers(), { general: 7, news: 2 });
    state.answer = answer(4, { general: [4], news: [7] });
    await phone.reload();
    assert.deepEqual(phone.numbers(), { general: 7 }, "another device read a part of what the page showed");
});

test("a lost channel or a deleted message takes the number away", async t => {
    const state = { answer: answer(3, { general: [4, 2], news: [1, 5] }) };
    const phone = device(t, state);
    phone.show({ general: 9, news: 9 });
    await phone.start();
    state.answer = answer(3, { general: [4], news: [1] });
    phone.show({ general: 9 });
    assert.deepEqual(phone.numbers(), { general: 2 });
    phone.show({ general: 9, news: 9 });
    await settle();
    assert.deepEqual(phone.numbers(), { general: 2 }, "an old number does not come back");
    phone.show({ general: 8, news: 9 });
    assert.deepEqual(phone.numbers(), {});
    await settle();
    assert.equal(phone.asked.length, 3, "the host is asked again");
});

test("a host that stops counting takes its old numbers along", async t => {
    for (const directory of [false, true]) {
        const state = { answer: answer(3, { general: [4, 2] }) }, phone = device(t, state);
        phone.show({ general: 9 });
        await phone.start();
        assert.deepEqual(phone.numbers(), { general: 2 });
        Object.assign(state, { old: true, answer: answer(3, { general: [4] }) });
        if (directory) phone.show({ general: 9 });
        else await phone.reload();
        assert.deepEqual(phone.numbers(), {});
        t.mock.timers.reset();
    }
});

test("a late answer does not bring the numbers back after the host stopped counting", async t => {
    const state = { answer: answer(3, { general: [4, 2] }) }, phone = device(t, state);
    phone.show({ general: 9 });
    await phone.start();
    let arrive;
    state.answer = new Promise(resolve => { arrive = resolve; });
    const late = phone.reload();
    state.old = true;
    phone.show({ general: 9 });
    assert.deepEqual(phone.numbers(), {});
    arrive(answer(3, { general: [4, 2] }));
    await late;
    assert.deepEqual(phone.numbers(), {});
});

test("a host without numbers is asked as before", async t => {
    const phone = device(t, { old: true, answer: answer(3, { general: [4] }) });
    phone.show({ general: 9 });
    await phone.start();
    assert.deepEqual(phone.numbers(), {});
    phone.act().markRead("general", "msg-9");
    await phone.tick(0);
    assert.deepEqual(phone.asked, [["load", undefined], ["save", undefined]]);
});

// Discord's part. What it is given must hold nothing that it would send on.
function notices({ status = "online", quiet = false, night = false, type = "ALL", blocked = [], silent = false, broken = false, streamer = {}, relations = { isBlockedOrIgnored: id => blocked.includes(id) }, util } = {}) {
    const ui = createRuntime(), calls = [], sounds = [];
    const loaded = ui.load("mentionNotice.tsx", "", {
        SelfPresenceStore: { getStatus: () => status }, getUserSettingLazy: () => ({ getSetting: () => quiet }),
        StreamerModeStore: streamer, RelationshipStore: relations,
        findStoreLazy: name => ({
            FamilyCenterStore: broken ? {} : { isCurrentUserInRestrictedHours: () => night },
            NotificationSettingsStore: { getDesktopType: () => type, isSoundDisabled: () => silent }
        })[name],
        findByPropsLazy: () => util ?? ({
            async showNotification(icon, title, body, tracking, options) {
                const call = { icon, title, body, tracking, options, closed: 0 };
                calls.push(call);
                return { notification: { close() { call.closed++; } } };
            },
            playNotificationSound: (...args) => sounds.push(args)
        }),
        askForPlace: place => calls.places.push({ ...place })
    });
    calls.places = [];
    const show = (number = 5, more) => loaded.showMention({
        accountId: "1", address: "host.test", community: "Retro", channel: { id: "news", name: "news" }, author: { name: "Bo", discordId: "12" },
        number: BigInt(number), message: post(number), names: mentionNames({ members: people }, alice), ...more
    });
    return { ...loaded, calls, sounds, show };
}

test("the alert is plain text without tracking, and a click asks for its channel", async () => {
    const { calls, show } = notices();
    show(5, { author: { name: "Bo\u202e\n" }, channel: { id: "news", name: "ne\u2066ws" }, community: "Re\u202etro", message: post(5, { content: "<@11> **<b>look</b>** ||the end|| `<@11>`" }), icon: "data:image/png;base64,AA" });
    await settle();
    const [{ title, body, tracking, options, icon }] = calls;
    assert.equal(title, "Bo (#news, Retro)");
    assert.equal(body, "@Ann **<b>look</b>** (spoiler) `<@11>`");
    assert.equal(icon, "data:image/png;base64,AA");
    assert.deepEqual({ ...tracking }, {});
    const { onClick, ...rest } = options;
    assert.deepEqual({ ...rest }, {
        omitViewTracking: true, omitClickTracking: true, isUserAvatar: false, tag: "intercord host.test news msg-5", sound: "message1", volume: 0.4
    });
    onClick();
    onClick();
    assert.deepEqual(calls.places, [{ accountId: "1", address: "host.test", channel: "news" }]);
    show(6, { message: post(6, { content: "", attachments: [{ filename: "reef.png" }] }) });
    show(7, { message: post(7, { content: "é".repeat(900) }) });
    await settle();
    assert.equal(calls[1].body, "Uploaded reef.png");
    assert.equal(calls[2].body.length, 500);
});

test("Discord's settings decide, and an unknown Discord build stays silent", async () => {
    for (const settings of [{ status: "dnd" }, { quiet: true }, { night: true }, { blocked: ["12"] }, { broken: true }]) {
        const { calls, sounds, show } = notices(settings);
        show();
        await settle();
        assert.deepEqual([calls.length, sounds.length], [0, 0], JSON.stringify(settings));
    }
    const off = notices({ type: "NEVER" }), silent = notices({ silent: true }), both = notices({ type: "NEVER", silent: true });
    for (const { show } of [off, silent, both]) show();
    await settle();
    assert.deepEqual([off.calls.length, off.sounds], [0, [["message1", 0.4]]], "as in Discord, the sound has its own switch");
    assert.deepEqual([silent.calls.length, silent.calls[0].options.sound], [1, undefined]);
    assert.deepEqual([both.calls.length, both.sounds.length], [0, 0]);
});

test("a Discord build without one of these parts leaves alerts silent and throws nothing", async () => {
    // Without the function itself nobody can tell before.
    for (const [settings, may] of [
        [{ broken: true }, false], [{ streamer: null }, false], [{ relations: null }, true], [{ relations: {} }, true], [{ util: {} }, true], [{ util: {}, type: "NEVER" }, true]
    ]) {
        const { calls, sounds, show, mayAlert } = notices(settings);
        assert.equal(mayAlert(), may, JSON.stringify(settings));
        show();
        await settle();
        assert.deepEqual([calls.length, sounds.length], [0, 0], JSON.stringify(settings));
    }
});

test("whether an alert could show or sound now", () => {
    for (const [settings, expected] of [
        [{}, true], [{ type: "NEVER" }, true], [{ silent: true }, true], [{ type: "NEVER", silent: true }, false], [{ status: "dnd" }, false], [{ quiet: true }, false], [{ broken: true }, false],
        [{ streamer: { disableNotifications: true } }, true], [{ streamer: { disableNotifications: true, disableSounds: true } }, false],
        [{ silent: true, streamer: { disableNotifications: true } }, false], [{ type: "NEVER", streamer: { disableSounds: true } }, false]
    ]) assert.equal(notices(settings).mayAlert(), expected, JSON.stringify(settings));
});

test("communities and accounts with a channel of the same ID keep their own alerts", async () => {
    const loaded = notices();
    for (const place of [{}, { address: "other.test" }, { accountId: "2" }]) loaded.show(5, place);
    await settle();
    const closed = () => loaded.calls.map(call => call.closed);
    assert.deepEqual(closed(), [0, 0, 0]);
    loaded.closeReadAlerts("1", "other.test", () => true);
    assert.deepEqual(closed(), [0, 1, 0]);
    loaded.show(6);
    assert.deepEqual(closed().slice(0, 3), [1, 1, 0]);
});

test("a clicked channel is taken once, by its own community", () => {
    const { askForPlace, takeChannel } = createRuntime().load("openPlace.ts");
    askForPlace({ accountId: "1", address: "host.test", channel: "news" });
    assert.equal(takeChannel("2", "host.test"), undefined);
    assert.equal(takeChannel("1", "other.test"), undefined);
    assert.equal(takeChannel("1", "host.test"), "news");
    assert.equal(takeChannel("1", "host.test"), undefined);
});

test("a channel has one open alert, and reading, leaving or another account closes it", async () => {
    for (const [close, stays] of [
        [loaded => loaded.closeReadAlerts("1", "host.test", (channel, number) => channel === "news" && number <= 6n)],
        [loaded => loaded.closeReadAlerts("1", "host.test", (_channel, number) => number <= 5n), true],
        [loaded => loaded.dropAlerts("1", "host.test")], [loaded => loaded.dropAlerts(undefined, "host.test")], [loaded => loaded.dropAlerts("1", "other.test"), true],
        [loaded => loaded.keepAlertsOf("1"), true], [loaded => loaded.keepAlertsOf("2")], [loaded => loaded.keepAlertsOf()]
    ]) {
        const loaded = notices();
        loaded.show(5);
        await settle();
        loaded.show(6);
        await settle();
        assert.equal(loaded.calls[0].closed, 1);
        close(loaded);
        assert.equal(loaded.calls[1].closed, stays ? 0 : 1, close.toString());
    }
    // Signing out while Discord is still preparing the notification.
    const loaded = notices();
    loaded.show(5);
    loaded.dropAlerts();
    await settle();
    assert.equal(loaded.calls[0].closed, 1);
});

test("another account, a logout and a forgotten community reach the open alerts", async () => {
    const ended = [], stub = () => {};
    const { keepOnlyAccount, forgetCommunity } = createRuntime().load("memberLifetime.ts", "", {
        membership: undefined, dropDrafts: stub, keepInvitesOf: stub, keepUnreadBadgesOf: stub, keepIconsOf: stub, forgetInvite: stub, forgetUnreadBadges: stub,
        keepAlertsOf: account => ended.push(["keep", account]), dropAlerts: (...place) => ended.push(["drop", ...place])
    });
    keepOnlyAccount("2");
    keepOnlyAccount();
    await forgetCommunity("host.test");
    assert.deepEqual(ended, [["keep", "2"], ["keep", undefined], ["drop", undefined, "host.test"]]);
});

test("the open channel hands on its pages, and a hidden view leaves the channel to the host's notices", async () => {
    const listeners = new Set(), calls = [], timers = [];
    let now = 0, wait = [];
    const document = { hidden: false, addEventListener: (_name, run) => listeners.add(run), removeEventListener: (_name, run) => listeners.delete(run) };
    const ui = createRuntime({ globals: { document, performance: { now: () => now }, setTimeout: (run, ms) => timers.push([run, ms]) } });
    const next = () => new Promise(resolve => wait.push(resolve)), seen = [];
    const { useHistory } = ui.load("history.ts", "", {
        api: { history: async () => (calls.push("read"), { messages: [post(5)], authors: [bob], nextCursor: null }) }, live: undefined, webLive: undefined, attachmentApi: undefined,
        messageLive: {
            watchMessages: () => (calls.push("watch"), next()), nextMessages: next,
            async unwatchMessages() {
                calls.push("unwatch");
                for (const resolve of wait.splice(0)) resolve("closed");
            }
        }, refreshWhenShown: () => () => {}
    });
    const room = {
        address: "host.test", server: { origin: "https://host.test", id: "retro", memberMessageActions: { version: 1 }, members: people }, channel: { id: "news" },
        session: { visit: "visit", check() {} }, liveKey: "key", revoked: assert.fail, refreshDirectory: { current() {} }, beginDelete: () => () => {},
        alerts: { page: (channel, page) => seen.push([channel, page.at(-1).id]) }
    };
    const View = ({ room }) => { useHistory(room); return null; };
    const turn = async hidden => {
        document.hidden = hidden;
        for (const run of [...listeners]) run();
        await ui.settle();
    };
    const due = async () => { for (const [run] of timers.splice(0)) run(); await ui.settle(); };
    ui.render(View, { room });
    await ui.settle();
    assert.deepEqual(seen, [["news", "msg-5"]]);
    calls.length = timers.length = 0;
    await turn(true);
    assert.deepEqual(calls, ["unwatch"]);
    now = 1000;
    for (let count = 0; count < 2; count++) {
        calls.length = 0;
        await turn(false);
        assert.deepEqual(calls.filter(call => call === "watch"), ["watch"], "at once, before any timer");
        await turn(true);
    }
    // A window that comes and goes all the time waits.
    calls.length = timers.length = 0;
    await turn(false);
    assert.ok(!calls.includes("watch"));
    assert.equal(timers.at(-1)[1], 9000);
    now = 10_000;
    await due();
    assert.equal(calls.filter(call => call === "watch").length, 1);
    // Without notices the view reads by itself, at once.
    wait.shift()("refresh");
    await ui.settle();
    calls.length = 0;
    for (const resolve of wait.splice(0)) resolve("closed");
    await ui.settle();
    assert.deepEqual(calls, ["read"]);
    now = 60_000;
    await turn(true);
    await turn(false);
    assert.equal(calls.at(-1), "watch");
    // Shown again before the last request has ended.
    calls.length = timers.length = 0;
    document.hidden = true;
    for (const run of [...listeners]) run();
    document.hidden = false;
    for (const run of [...listeners]) run();
    await ui.settle();
    assert.deepEqual(calls.filter(call => call !== "read"), ["unwatch", "watch"]);
    // A channel that opens in a hidden window is not watched before it is shown.
    now = 120_000;
    document.hidden = true;
    ui.render(() => null, {});
    await ui.settle();
    calls.length = 0;
    ui.render(View, { room });
    await ui.settle();
    assert.deepEqual(calls, []);
    await turn(false);
    assert.ok(calls.includes("watch"));
    // A host without numbers has no such notices, so its channel stays watched.
    calls.length = 0;
    document.hidden = true;
    ui.render(View, { room: { ...room, alerts: undefined } });
    await ui.settle();
    assert.equal(calls.at(-1), "watch");
    calls.length = 0;
    await turn(true);
    assert.deepEqual(calls, []);
});
