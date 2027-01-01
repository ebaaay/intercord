import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

const origin = "https://intercord.test", memberId = "m_" + "A".repeat(43);

async function community(t, { directory = {}, lists = async () => ({ threads: [], nextCursor: null }) } = {}) {
    let clock = 0;
    const document = { hidden: false, addEventListener() {}, removeEventListener() {}, getElementById: () => null };
    const ui = createRuntime({ globals: { performance: { now: () => clock }, document } });
    const notices = [], followed = [], asked = [], channels = [{ id: "general", name: "general", type: "text" }, { id: "crew", name: "crew", type: "text" }];
    const wait = () => new Promise(resolve => notices.push(resolve));
    const state = {};
    const { Session } = ui.load("Community.tsx", "Session", {
        directoryLive: { watchDirectory: (...args) => { followed.push(args[4]); return wait(); }, nextDirectoryUpdate: wait, unwatchDirectory() {} },
        forum: { forumList: (...args) => { asked.push(structuredClone([args[3], args[5]])); return lists(); } },
        createMentionAlerts: host => { state.alerts = host; return { stop() {}, known() {}, announced() {}, interrupted() {} }; },
        GuildSidebar: ({ list }) => list, GuildChannels: ({ newThreads, select }) => { state.marked = [...newThreads]; state.select = select; return null; },
        takeChannel: () => state.alerted, subscribePlaces: go => { state.go = go; return () => {}; },
        TextChannel: ({ room }) => { state.room = room; return null; },
        api: { async community() {
            return { id: "retro", origin, name: "Retro", domain: "intercord.test", memberId, members: [{ id: memberId, name: "Member", role: "Members" }], channels: [...channels],
                privateThreads: { version: 1 }, privateThreadNotices: { version: 1 }, ...directory };
        } }
    });
    t.after(() => ui.render(() => null, {}));
    ui.render(Session, { reads: new Map(), address: origin, accountId: "101", sidebar: {}, session: {
        visit: "visit", memberId, id: "retro", origin, domain: "intercord.test", check() {}, renamed() {}, disconnect: assert.fail, async ownership() {}
    } });
    await ui.settle();
    return { state, followed, asked, channels, document, pass: ms => { clock += ms; }, marks: () => [...state.room.threadNews.keys()], async notice(value) {
        notices.pop()(value);
        await ui.settle();
    } };
}

test("only hosts with the notices are asked for them, and a notice marks the thread and its channel", async t => {
    const view = await community(t);
    assert.equal(view.followed.at(-1).threads, true);
    await view.notice({ threads: [["thread-1", "crew", "fmsg-2"], ["thread-2", "general"]] });
    assert.deepEqual([view.marks(), view.state.marked], [["thread-1", "thread-2"], ["crew", "general"]]);
    const older = await community(t, { directory: { privateThreadNotices: undefined } });
    assert.ok(!older.followed.some(follow => follow?.threads));
});

test("a marked channel is asked again while the client is idle, and a lost thread loses its mark", async t => {
    let answer = async () => { throw new Error("Could not reach a public HTTPS host"); };
    const view = await community(t, { lists: () => answer() });
    await view.notice("idle");
    assert.deepEqual(view.asked, [], "Without a mark there is nothing to ask");
    await view.notice({ threads: [["thread-1", "crew"], ["thread-2", "crew"]] });
    await view.notice("idle");
    assert.deepEqual(view.marks(), ["thread-1", "thread-2"], "A failed request decides nothing");
    answer = async () => ({ threads: [{ thread: { id: "thread-2" } }], nextCursor: null });
    await view.notice("idle");
    assert.equal(view.asked.length, 1, "Not more than once a minute");
    view.pass(60_000);
    view.document.hidden = true;
    await view.notice("idle");
    assert.equal(view.asked.length, 1);
    view.document.hidden = false;
    await view.notice("idle");
    assert.deepEqual([view.asked.at(-1), view.marks()], [["crew", { visibility: "private", limit: 50 }], ["thread-2"]]);
    // A mark that came while the host was asked is newer than the answer.
    const late = Promise.withResolvers();
    answer = () => late.promise;
    view.pass(60_000);
    await view.notice("idle");
    await view.notice({ threads: [["thread-3", "crew"]] });
    late.resolve({ threads: [], nextCursor: null });
    await view.notice("reads");
    assert.deepEqual(view.marks(), ["thread-3"]);
});

test("a channel that is gone takes its marks along", async t => {
    const view = await community(t);
    await view.notice({ threads: [["thread-1", "crew"], ["thread-2", "general"]] });
    view.channels.pop();
    await view.notice("refresh");
    assert.deepEqual([view.marks(), view.state.marked], [["thread-2"], ["general"]]);
});

test("a channel under an open thread is not on the screen, so mentions in it alert", async t => {
    const view = await community(t, { directory: { memberMentionCounts: { version: 1 } } });
    assert.deepEqual([view.state.alerts.open("general"), view.state.alerts.open("crew")], [true, false]);
    view.state.room.covered.current = true;
    assert.deepEqual([view.state.alerts.open("general"), view.state.alerts.attended("general")], [false, false]);
});

test("choosing the channel of an open thread leaves the thread, also with an alert, and another channel does not", async t => {
    const view = await community(t);
    let left = 0;
    view.state.room.leaveThread.current = () => { left++; };
    view.state.select(view.channels[0]);
    await view.notice("idle");
    assert.equal(left, 1);
    view.state.alerted = "general";
    view.state.go();
    assert.equal(left, 2);
    view.state.select(view.channels[1]);
    await view.notice("idle");
    assert.deepEqual([left, view.state.room.channel.id], [2, "crew"]);
});
