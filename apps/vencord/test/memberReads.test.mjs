import assert from "node:assert/strict";
import test from "node:test";

import * as unreadBadges from "../plugin/unreadBadge.ts";
import { createRuntime } from "./componentRuntime.mjs";

const alice = "m_" + "A".repeat(43);
const at = "2026-01-02T03:04:05.000Z";
const text = (id, latest) => ({ id, name: id, category: "Text", topic: "", type: "text", canSend: true, latestMessageId: latest && "msg-" + latest });

// One member's state on the host, shared by every device in a test.
function createHost(positions) {
    const host = {
        revision: 1, positions: new Map(Object.entries(positions)), saves: [], sockets: new Set(),
        state: () => ({ revision: host.revision, positions: [...host.positions].map(([channel, read]) => ({ channel, message: read ? "msg-" + read : null })) })
    };
    return host;
}

function openDevice(host, { readState = { version: 1 }, unreadNotices, memberTyping, latest = { general: 5, news: 3 }, globals, more, stubs, refreshWhenShown = () => () => {} } = {}) {
    const metadata = { readState, unreadNotices, memberTyping };
    const ui = createRuntime({ globals: { setTimeout: (run, ms) => ms <= 1000 && setImmediate(run), clearTimeout() {}, Math: Object.assign(Object.create(Math), { random: () => 0 }), ...globals } });
    const shown = {}, badges = [], notices = [], followed = [];
    let ending;
    const session = {
        visit: "visit", memberId: alice, id: "retro", origin: "https://host.test", domain: "host.test", disconnect() {}, check() {}, renamed() {},
        onEnding: ({ finish }) => { ending = finish; },
        reads: {
            async load() {
                host.loads = (host.loads ?? 0) + 1;
                return host.state();
            },
            async save(_revision, marks) {
                host.saves.push(structuredClone(marks));
                for (const { channel, message, unread } of marks) host.positions.set(channel, Number(message.slice(4)) - Number(unread));
                host.revision++;
                for (const socket of host.sockets) if (socket !== notify) socket();
                return host.state();
            }
        }
    };
    const notify = () => notices.shift()?.("reads");
    const wait = () => new Promise(resolve => notices.push(resolve));
    const { Session } = ui.load("Community.tsx", "Session", {
        api: { community: async () => (host.directories = (host.directories ?? 0) + 1, {
            id: "retro", origin: session.origin, domain: session.domain, name: "Retro", canSend: true, memberId: alice,
            members: [{ id: alice, name: "Alice", discordId: "11", roleIds: [] }, ...more?.members ?? []], channels: Object.entries(latest).map(([id, number]) => text(id, number)),
            ...metadata.readState && { readState: metadata.readState }, ...metadata.unreadNotices && { unreadNotices: metadata.unreadNotices },
            ...metadata.memberTyping && { memberTyping: metadata.memberTyping }, ...more?.directory
        }), history: more?.history },
        refreshWhenShown,
        directoryLive: { watchDirectory: (...args) => { followed.push(args[4]); return wait(); }, nextDirectoryUpdate: wait, unwatchDirectory() {} },
        useReadState: () => shown.local ??= {
            unread: new Set(["local"]), muted: new Set(), pinned: new Set(), hideMuted: false, markRead() {}, markAll() {}, beginDelete: () => () => {}
        },
        GuildSidebar: ({ list }) => list, GuildChannels: props => { shown.channels = props; return null; },
        Conversation: props => { shown.conversation = props; return null; },
        setUnreadBadge: (...args) => badges.push(args), ...stubs
    });
    host.sockets.add(notify);
    ui.render(Session, { reads: new Map(), address: "host.test", accountId: "1", session, sidebar: {} });
    return {
        ui, shown, badges, followed, metadata, tell: notice => notices.pop()(notice), end: () => ending(),
        unread: () => [...shown.channels.read.unread],
        read: () => shown.channels.read,
        see: number => shown.conversation.markRead("general", "msg-" + number, [{ id: "msg-" + number }])
    };
}

test("reading on one device clears the other device's marks and icon through the live notice", async () => {
    const host = createHost({ general: 4, news: 3 });
    const phone = openDevice(host), laptop = openDevice(host);
    for (const { ui } of [phone, laptop]) await ui.settle();
    assert.deepEqual(phone.followed.map(follow => ({ ...follow })), [{ reads: true }]);
    for (const { unread, badges, shown } of [phone, laptop]) {
        assert.deepEqual(unread(), ["general"]);
        assert.deepEqual(badges.at(-1), ["1", "host.test", true]);
        assert.deepEqual({ ...shown.conversation.newAfter }, { channel: "general", number: 4n });
    }
    phone.see(5);
    await phone.ui.settle();
    await laptop.ui.settle();
    assert.deepEqual(host.saves, [[{ channel: "general", message: "msg-5", unread: false }]]);
    for (const { unread, badges } of [phone, laptop]) {
        assert.deepEqual(unread(), []);
        assert.deepEqual(badges.at(-1), ["1", "host.test", false]);
    }

    laptop.shown.channels.read.markUnread("news");
    await laptop.ui.settle();
    await phone.ui.settle();
    assert.deepEqual(phone.unread(), ["news"]);
    assert.deepEqual(phone.badges.at(-1), ["1", "host.test", true]);
});

test("a message that only the other device knew brings a new directory, once a minute at most", async () => {
    const host = createHost({ general: 5, news: 3 }), latest = { general: 5, news: 3 };
    const { ui, unread, tell } = openDevice(host, { latest });
    await ui.settle();
    tell("idle");
    await ui.settle();
    const { directories } = host;
    // The other device read a new message and marked it as unread. This directory is from before.
    latest.general = 6;
    host.revision++;
    host.positions.set("general", 6);
    tell("reads");
    await ui.settle();
    assert.equal(host.directories, directories + 1);
    host.revision++;
    host.positions.set("general", 5);
    tell("reads");
    await ui.settle();
    assert.deepEqual(unread(), ["general"]);
    for (let number = 7; number < 10; number++) {
        host.revision++;
        host.positions.set("general", number);
        tell("reads");
        await ui.settle();
    }
    assert.equal(host.directories, directories + 1);
});

test("a visitor in Vencord Web keeps local marks, also on a host with read state", async () => {
    const local = { unread: new Set(["local"]), muted: new Set(), pinned: new Set(), hideMuted: false, markRead() {}, markAll() {}, beginDelete: () => () => {} };
    const ui = createRuntime(), shown = {}, badges = [];
    const { Session } = ui.load("Community.tsx", "Session", {
        api: { community: async () => ({
            id: "retro", origin: "https://host.test", domain: "host.test", name: "Retro", canSend: false, members: [], channels: [text("general", 5)],
            readState: { version: 1 }, liveDelivery: { version: 1, publicStream: 1 }
        }) },
        webLive: () => () => {},
        useReadState: () => local,
        GuildSidebar: ({ list }) => list, GuildChannels: props => { shown.channels = props; return null; },
        Conversation: props => { shown.conversation = props; return null; },
        createHostReads: () => { throw new Error("No host read state for a visitor"); },
        setUnreadBadge: (...args) => badges.push(args)
    });
    ui.render(Session, { reads: new Map(), address: "host.test", accountId: "1", sidebar: {} });
    await ui.settle();
    assert.deepEqual([...shown.channels.read.unread], ["local"]);
    assert.equal(shown.channels.read.markUnread, undefined);
    assert.equal(shown.conversation.markRead, local.markRead);
    assert.equal(shown.conversation.arrived, undefined);
    assert.ok(shown.conversation.room.publicDirectory, "the open channel follows the public stream");
    assert.ok(badges.every(([, , unread]) => !unread));
});

test("a new message in a channel that was never opened shows at once, without another request", async () => {
    const host = createHost({ general: 5, news: 3 });
    const { ui, unread, badges, followed, shown, tell } = openDevice(host, { unreadNotices: { version: 1 }, latest: { general: 5, news: 3, fresh: undefined } });
    await ui.settle();
    assert.deepEqual({ ...followed[0] }, { reads: true, unread: true });
    assert.deepEqual(unread(), []);
    const { directories } = host;
    tell({ unread: [["fresh", "msg-1"], ["news", "msg-2"], ["gone", "msg-9"]] });
    await ui.settle();
    assert.deepEqual(unread(), ["fresh"], "an older message changes nothing");
    assert.deepEqual(badges.at(-1), ["1", "host.test", true]);
    assert.equal(host.directories, directories);
    // "Mark As Read" uses the directory's newest message.
    const { latestMessageId } = shown.channels.channels.find(({ id }) => id === "fresh");
    shown.channels.read.markRead("fresh", latestMessageId);
    await ui.settle();
    assert.deepEqual(unread(), []);
});

test("the socket is opened for typing marks where the host has them, also without read state", async () => {
    for (const [options, follow] of [
        [{ memberTyping: { version: 1 } }, { reads: true, typing: true }], [{ memberTyping: { version: 1 }, readState: null }, { typing: true }]
    ]) {
        const { ui, followed } = openDevice(createHost({}), options);
        await ui.settle();
        assert.deepEqual({ ...followed[0] }, follow);
    }
});

test("a host without read state keeps the old behaviour and gets no request", async () => {
    const host = createHost({});
    const { ui, unread, followed, read } = openDevice(host, { readState: null });
    await ui.settle();
    assert.deepEqual(unread(), ["local"]);
    assert.deepEqual(followed, [undefined]);
    assert.equal(read().markUnread, undefined);
    assert.equal(read().newAfter, undefined);
    assert.equal(host.loads, undefined);
    assert.deepEqual(host.saves, []);
});

test("an outage of the feature keeps the host's state and not the local one", async () => {
    const host = createHost({ general: 4, news: 3 });
    const { ui, unread, metadata, shown, tell } = openDevice(host);
    await ui.settle();
    assert.deepEqual(unread(), ["general"]);
    // A gateway from before answers the next read of the directory.
    metadata.readState = undefined;
    tell("refresh");
    await ui.settle();
    assert.equal(shown.channels.channels.length, 2);
    assert.deepEqual(unread(), ["general"]);
});

test("the state is read again every minute and when shown, but not while hidden", async () => {
    const host = createHost({ general: 5, news: 3 }), timers = [], shows = [];
    const document = { hidden: false, addEventListener() {}, removeEventListener() {}, getElementById: () => null };
    const { ui } = openDevice(host, {
        globals: { document, setInterval: (run, ms) => timers.push([run, ms]) },
        refreshWhenShown: refresh => { shows.push(refresh); return () => {}; }
    });
    await ui.settle();
    const loads = async run => {
        host.loads = 0;
        run();
        await ui.settle();
        return host.loads;
    };
    const everyMinute = () => { for (const [run, ms] of timers) if (ms === 60_000) run(); };
    assert.equal(await loads(everyMinute), 1);
    document.hidden = true;
    assert.equal(await loads(everyMinute), 0);
    document.hidden = false;
    assert.equal(await loads(() => { for (const shown of shows) shown(); }), 1);
});

test("the icon forgets its mark when the host ends the session", async () => {
    const { ui, badges, tell } = openDevice(createHost({ general: 4, news: 3 }));
    await ui.settle();
    assert.deepEqual(badges.at(-1), ["1", "host.test", true]);
    tell("revoked");
    await ui.settle();
    assert.deepEqual(badges.at(-1), ["1", "host.test", false]);
});

test("the icon's mark belongs to one account, and Discord logout takes it away", async () => {
    const ui = createRuntime(), pin = { name: "Retro", address: "host.test", after: 0 };
    const store = {}, shown = {};
    const { Rail, default: plugin } = ui.load("index.tsx", "Rail", {
        __esModule: true, default: value => value.name === "Intercord" ? value : value.children ?? null,
        OptionType: {}, Tooltip: ({ children }) => children[0]({}), useRailItem: () => ({}),
        definePluginSettings: () => ({ use: () => ({ pins: [pin] }), plain: { pins: [pin], joinedCommunities: {} }, store }),
        useStateFromStores: () => shown.account + "/1/2",
        ...unreadBadges
    });
    const icon = () => ui.all(({ type }) => type === "button")[0].props;
    const show = async account => {
        shown.account = account;
        ui.render(Rail, { entries: [] });
        await ui.settle();
        return !!icon()["data-unread"];
    };
    unreadBadges.setUnreadBadge("101", "host.test", true);
    assert.equal(await show("101"), true);
    plugin.flux.LOGOUT();
    assert.equal(await show("101"), false);
    unreadBadges.setUnreadBadge("101", "host.test", true);
    assert.equal(await show("102"), false);
    assert.equal(await show("101"), false);
});

// The whole view on a host that numbers mentions.
function openMentions({ positions = { general: 5, news: 3 }, muted = [], page, focused = true, hidden = false, clock = () => 0, latest, directory } = {}) {
    const bob = "m_" + "B".repeat(43), host = createHost(positions), shown = [], closed = [], asked = [], subscribers = new Set();
    const document = { hidden, hasFocus: () => focused, addEventListener() {}, removeEventListener() {}, getElementById: () => null };
    let wanted;
    const local = { unread: new Set(), muted: new Set(muted), pinned: new Set(), hideMuted: false, markRead() {}, markAll() {}, beginDelete: () => () => {} };
    const view = openDevice(host, {
        unreadNotices: { version: 1 }, latest, globals: { document, performance: { now: clock } },
        more: {
            members: [{ id: bob, name: "Bob", discordId: "12", roleIds: [] }],
            directory: { memberMentions: { version: 1 }, memberMentionCounts: { version: 1 }, ...directory },
            async history(...args) {
                asked.push(args[3]);
                return page?.(args[3]) ?? { messages: [6, 7].map(number => ({
                    id: "msg-" + number, authorId: bob, content: "Look <@11> " + number, createdAt: at, mentions: { everyone: false, members: [alice], roles: [] }
                })), authors: [bob], nextCursor: null };
            }
        },
        stubs: {
            useReadState: () => local, showMention: alert => shown.push(alert), closeReadAlerts: (_account, _address, isRead) => closed.push(isRead),
            iconSource: () => "data:icon", rememberIcon: async () => {},
            takeChannel: () => { const channel = wanted; wanted = undefined; return channel; },
            subscribePlaces: run => { subscribers.add(run); return () => subscribers.delete(run); }, mayAlert: () => true
        }
    });
    return { ...view, host, alerts: shown, closed, asked, numbers: () => ({ ...Object.fromEntries(view.read().mentions) }), click(channel) {
        wanted = channel;
        for (const run of subscribers) run();
    } };
}

test("a mention shows its number on the channel and the icon and one alert, and reading takes all of it away", async () => {
    const view = openMentions();
    const { ui, badges, followed, tell, alerts } = view;
    await ui.settle();
    assert.deepEqual({ ...followed[0] }, { reads: true, unread: true, mentions: true });
    assert.deepEqual(view.numbers(), {});
    tell({ unread: [["news", "msg-7", 1]] });
    await ui.settle();
    assert.deepEqual(view.asked, ["news"]);
    assert.deepEqual(view.numbers(), { news: 2 });
    assert.deepEqual(badges.at(-1), ["1", "host.test", true, 2]);
    assert.equal(alerts.length, 1);
    const { author, channel, community, message, number, icon } = alerts[0];
    assert.deepEqual([author.name, author.discordId, channel.id, community, message.id, number, icon], ["Bob", "12", "news", "Retro", "msg-7", 7n, "data:icon"]);
    assert.equal(view.closed.at(-1)("news", 7n), false);
    // The member reads it on another device.
    view.host.positions.set("news", 7);
    view.host.revision++;
    tell("reads");
    await ui.settle();
    assert.deepEqual(view.numbers(), {});
    assert.deepEqual(badges.at(-1), ["1", "host.test", false]);
    assert.equal(view.closed.at(-1)("news", 7n), true);
});

test("a muted, open, lost or older channel is not read for a notice, and a refused one shows nothing", async () => {
    for (const [options, channel, numbers, asked] of [
        [{ muted: ["news"] }, "news", {}, []], [{ page: () => "revoked" }, "news", {}, ["news"]], [{}, "general", {}, []], [{ focused: false }, "general", {}, []],
        [{}, "gone", {}, []], [{ directory: { memberMentionCounts: undefined } }, "news", {}, []]
    ]) {
        const view = openMentions(options);
        await view.ui.settle();
        view.tell({ unread: [[channel, "msg-7", 1]] });
        await view.ui.settle();
        assert.deepEqual(view.asked, asked);
        assert.deepEqual(view.numbers(), numbers, channel);
        assert.equal(view.alerts.length, 0, channel);
    }
    // An ordinary message names no mention.
    const view = openMentions();
    await view.ui.settle();
    view.tell({ unread: [["news", "msg-7"]] });
    await view.ui.settle();
    assert.deepEqual([view.asked, view.unread()], [[], ["news"]]);
});

test("the open channel's own page alerts in a window without focus, and closing the view ends the waiting reads", async () => {
    const bob = "m_" + "B".repeat(43), row = number => ({
        id: "msg-" + number, authorId: bob, content: "Look", createdAt: at, mentions: { everyone: false, members: [alice], roles: [] }
    });
    const view = openMentions({ focused: false });
    await view.ui.settle();
    const { page } = view.shown.conversation.room.alerts;
    page("general", [row(5)]);
    page("general", [row(5), row(6)]);
    await view.ui.settle();
    assert.deepEqual(view.alerts.map(({ message }) => message.id), ["msg-6"]);
    assert.deepEqual(view.numbers(), { general: 1 });
    assert.deepEqual(view.badges.at(-1), ["1", "host.test", true, 1]);

    const closing = openMentions();
    await closing.ui.settle();
    closing.tell({ unread: [["news", "msg-7", 1]] });
    // The notice has arrived, and its read still waits.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    closing.ui.render(() => null, {});
    await closing.ui.settle();
    assert.deepEqual([closing.asked, closing.alerts.length], [[], 0]);
});

test("an old unread mention in the directory's newest message does not alert again", async () => {
    const view = openMentions({ positions: { general: 5, news: 2 }, page: () => ({ messages: [{
        id: "msg-3", authorId: "m_" + "B".repeat(43), content: "Old", createdAt: at, mentions: { everyone: false, members: [alice], roles: [] }
    }], authors: [], nextCursor: null }) });
    await view.ui.settle();
    view.tell({ unread: [["news", "msg-7", 1]] });
    await view.ui.settle();
    assert.deepEqual([view.asked, view.alerts.length, view.numbers()], [["news"], 0, { news: 1 }]);
    // Whatever came after the directory's newest message is new, not only the last.
    const both = openMentions();
    await both.ui.settle();
    both.tell({ unread: [["news", "msg-7", 2]] });
    await both.ui.settle();
    assert.deepEqual(both.alerts.map(({ message }) => message.id), ["msg-6", "msg-7"]);
});

test("a page that already shows the next mention does not swallow its alert, and an old one stays quiet", async () => {
    const bob = "m_" + "B".repeat(43), rows = [];
    const row = (number, mention = true) => ({
        id: "msg-" + number, authorId: bob, content: "Look", createdAt: at, ...mention && { mentions: { everyone: false, members: [alice], roles: [] } }
    });
    let time = 0;
    const view = openMentions({ positions: { general: 5, news: 2 }, page: () => ({ messages: [...rows], authors: [bob], nextCursor: null }), clock: () => time });
    await view.ui.settle();
    const notice = async (message, ...count) => {
        time += 20_000;
        view.tell({ unread: [["news", "msg-" + message, ...count]] });
        await view.ui.settle();
        return view.alerts.map(({ message }) => message.id);
    };
    rows.push(row(3), row(7), row(8));
    assert.deepEqual(await notice(7, 1), ["msg-7"]);
    rows.push(row(9, false));
    assert.deepEqual(await notice(9, 1), ["msg-7", "msg-8"]);
    assert.deepEqual(await notice(10), ["msg-7", "msg-8"]);
    assert.deepEqual(await notice(11, 1), ["msg-7", "msg-8"], "msg-11 was deleted, and the others are old");
    assert.deepEqual(view.numbers(), { news: 3 });
});

test("after a lost connection, what the directory names is old", async () => {
    let time = 0;
    const latest = { general: 5, news: 3 }, view = openMentions({ clock: () => time, latest });
    await view.ui.settle();
    view.tell({ unread: [["news", "msg-5"]] });
    await view.ui.settle();
    view.tell("offline");
    await view.ui.settle();
    latest.news = 7;
    view.tell("refresh");
    await view.ui.settle();
    time = 60_000;
    // The notices of msg-6 and msg-7 were lost, and msg-8 is gone.
    view.tell({ unread: [["news", "msg-8", 1]] });
    await view.ui.settle();
    assert.deepEqual([view.asked, view.alerts.length, view.numbers()], [["news"], 0, { news: 2 }]);
});

test("a hidden window reads its open channel for a counted notice", async () => {
    const view = openMentions({ hidden: true });
    await view.ui.settle();
    view.tell({ unread: [["general", "msg-7", 1]] });
    await view.ui.settle();
    assert.deepEqual([view.asked, view.alerts.map(({ message }) => message.id)], [["general"], ["msg-7"]]);
});

test("a clicked alert opens its channel, and one of a lost channel changes nothing", async () => {
    const view = openMentions();
    await view.ui.settle();
    assert.equal(view.shown.conversation.room.channel.id, "general");
    for (const [wanted, open] of [["news", "news"], ["gone", "news"]]) {
        view.click(wanted);
        await view.ui.settle();
        assert.equal(view.shown.conversation.room.channel.id, open);
    }
});

test("the sidebar shows the number and opens the community of a clicked alert", async () => {
    const ui = createRuntime(), pin = { name: "Retro", address: "host.test", after: 0 };
    const subscribers = [], place = {};
    let opened;
    const { Rail } = ui.load("index.tsx", "Rail", {
        __esModule: true, default: value => value.children ?? null,
        OptionType: {}, Tooltip: ({ children }) => children[0]({}), useRailItem: () => ({}),
        definePluginSettings: () => ({ use: () => ({ pins: [pin] }), plain: { pins: [pin], joinedCommunities: {} }, store: {} }),
        useStateFromStores: () => "101/1/2", Workspace: props => { opened = props.pin.address; return null; },
        subscribePlaces: run => { subscribers.push(run); return () => {}; }, wantedPlace: () => place, ...unreadBadges
    });
    unreadBadges.setUnreadBadge("101", "host.test", true, 120);
    ui.render(Rail, { entries: [] });
    await ui.settle();
    const [{ props }] = ui.all(({ type }) => type === "button");
    assert.equal(props["aria-description"], "99+ mentions");
    assert.equal(ui.text(ui.all(({ props }) => props.className === "ic-mention-count")[0]), "99+");
    for (const [accountId, address, expected] of [["102", "host.test", undefined], ["101", "other.test", undefined], ["101", "host.test", "host.test"]]) {
        Object.assign(place, { accountId, address, channel: "news" });
        for (const run of subscribers) run();
        await ui.settle();
        assert.equal(opened, expected);
    }
    unreadBadges.keepUnreadBadgesOf();
});

test("a new visit starts from the host's state, not from the one before", async () => {
    const ui = createRuntime(), local = { unread: new Set(), muted: new Set(), pinned: new Set() };
    const { useMemberReads } = ui.load("memberReads.ts", "");
    const visit = read => ({ onEnding() {}, reads: { load: async () => ({ revision: 1, positions: [{ channel: "general", message: "msg-" + read }] }) } });
    let reads;
    const channels = [text("general", 5)], server = { readState: { version: 1 }, channels };
    const View = ({ session }) => { reads = useMemberReads(local, server, session); return null; };
    ui.render(View, { session: visit(5) });
    await ui.settle();
    assert.deepEqual([...reads.unread], []);
    ui.render(View, { session: visit(4) });
    await ui.settle();
    assert.deepEqual([...reads.unread], ["general"]);
});

test("a muted channel does not light the icon", async () => {
    const host = createHost({ general: 5 });
    const device = openDevice(host);
    device.shown.local = {
        unread: new Set(), muted: new Set(["news"]), pinned: new Set(), hideMuted: false, markRead() {}, markAll() {}, beginDelete: () => () => {}
    };
    await device.ui.settle();
    assert.deepEqual(device.unread(), ["news"]);
    assert.deepEqual(device.badges.at(-1), ["1", "host.test", false]);
});

test("marks that still wait are sent when the visit ends", async () => {
    const host = createHost({ general: 4, news: 3 });
    const device = openDevice(host);
    await device.ui.settle();
    device.see(5);
    await device.end();
    assert.equal(host.saves.length, 1);
    await device.ui.settle();
    assert.equal(host.saves.length, 1);
});

test("the line for new messages comes before the first unread one, not in a search", () => {
    const ui = createRuntime();
    const message = number => ({ id: "msg-" + number, authorId: alice, content: "hello " + number, createdAt: at });
    const { Transcript } = ui.load("Transcript.tsx", "Transcript", {
        findComponentByCodeLazy: () => "divider", findByCodeLazy: () => () => false, useStateFromStores: () => 16, AccessibilityStore: {}, LocaleStore: { locale: "en" },
        ScrollerAuto: ({ children }) => children, DiscordMessage: ({ message, groupId }) => message.id + (groupId === message.id ? "*" : "") + " ",
        observeReadTail: () => {}
    });
    const show = (newAfter, filter = "", numbers = [3, 4, 5]) => {
        ui.render(Transcript, {
            ids: { message: id => id }, record: {}, messages: numbers.map(message), channel: text("general"), people: [], filter, newAfter,
            markRead() {}, find() {}
        });
        return ui.all(({ type }) => type === "divider").map(({ props }) => [!!props.isUnread, props.children[0] !== undefined]);
    };
    assert.deepEqual(show(undefined), [[false, true]]);
    assert.deepEqual(show(4n), [[false, true], [true, false]]);
    assert.match(ui.text(), /msg-3\* msg-4 .*msg-5\* /, "the first new message starts a group");
    assert.deepEqual(show(2n), [[true, true]], "it shares the date's line");
    assert.deepEqual(show(5n), [[false, true]]);
    assert.deepEqual(show(4n, "hello"), [[false, true]]);
});

test("the open transcript looks at its end again once the host's state is known", async () => {
    const host = createHost({ general: 4, news: 3 }), answer = Promise.withResolvers(), state = host.state();
    host.state = () => answer.promise;
    const { ui, shown } = openDevice(host);
    await ui.settle();
    const before = shown.conversation.markRead;
    answer.resolve(state);
    await ui.settle();
    const after = shown.conversation.markRead;

    const looks = [];
    const view = createRuntime({ commit: (tree, all) => { for (const { props } of all(({ props }) => props?.ref && "current" in props.ref)) props.ref.current ??= {}; } });
    const { Transcript } = view.load("Transcript.tsx", "Transcript", {
        findComponentByCodeLazy: () => "divider", findByCodeLazy: () => () => false, useStateFromStores: () => 16, AccessibilityStore: {}, LocaleStore: { locale: "en" },
        ScrollerAuto: ({ children }) => children, DiscordMessage: () => null, observeReadTail: (...args) => { looks.push(args); }
    });
    const props = {
        ids: { message: id => id }, record: {}, messages: [{ id: "msg-5", authorId: alice, content: "text", createdAt: at }],
        channel: text("general"), people: [], filter: "", find() {}
    };
    for (const markRead of [before, before, after, after]) view.render(Transcript, { ...props, markRead });
    assert.equal(looks.length, 2);
});

test("only a message that comes while nobody looks can start the line", () => {
    const message = number => ({ id: "msg-" + number, authorId: alice, content: "text", createdAt: at });
    const document = { hidden: false, focus: true, hasFocus: () => document.focus, addEventListener() {}, removeEventListener() {}, getElementById: () => null };
    const ui = createRuntime({ globals: { document } }), arrived = [];
    const { Transcript } = ui.load("Transcript.tsx", "Transcript", {
        findComponentByCodeLazy: () => "divider", findByCodeLazy: () => () => false, useStateFromStores: () => 16, AccessibilityStore: {}, LocaleStore: { locale: "en" },
        ScrollerAuto: ({ children }) => children, DiscordMessage: () => null, observeReadTail: () => {}
    });
    const show = (...numbers) => ui.render(Transcript, {
        ids: { message: id => id }, record: {}, messages: numbers.map(message), channel, people: [], filter: "", markRead() {}, find() {},
        arrived: (...args) => arrived.push(args)
    });
    const channel = text("general");
    show(1);
    assert.deepEqual(arrived, []);
    document.focus = false;
    show(1, 2);
    document.focus = true;
    document.hidden = true;
    show(1, 2, 3);
    assert.deepEqual(arrived, [["general", "msg-2"], ["general", "msg-3"]]);
});
