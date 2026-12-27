import assert from "node:assert/strict";
import test from "node:test";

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

function openDevice(host, { readState = { version: 1 }, latest = { general: 5, news: 3 } } = {}) {
    const ui = createRuntime({ globals: { setTimeout: (run, ms) => ms <= 1000 && setImmediate(run), clearTimeout() {} } });
    const shown = {}, badges = [], notices = [], followed = [];
    let ending;
    const session = {
        visit: "visit", memberId: alice, id: "retro", origin: "https://host.test", domain: "host.test", disconnect() {}, check() {},
        onEnding: finish => { ending = finish; },
        reads: {
            load: async () => host.state(),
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
        api: { community: async () => ({
            id: "retro", origin: session.origin, domain: session.domain, name: "Retro", canSend: true, memberId: alice,
            members: [{ id: alice, name: "Alice" }], channels: Object.entries(latest).map(([id, number]) => text(id, number)),
            ...readState && { readState }
        }) },
        directoryLive: { watchDirectory: (...args) => { followed.push(args[4]); return wait(); }, nextDirectoryUpdate: wait, unwatchDirectory() {} },
        useReadState: () => shown.local ??= {
            unread: new Set(["local"]), muted: new Set(), pinned: new Set(), hideMuted: false, markRead() {}, markAll() {}, beginDelete: () => () => {}
        },
        GuildSidebar: ({ list }) => list, GuildChannels: props => { shown.channels = props; return null; },
        Conversation: props => { shown.conversation = props; return null; },
        setUnreadBadge: (...args) => badges.push(args)
    });
    host.sockets.add(notify);
    ui.render(Session, { reads: new Map(), address: "host.test", accountId: "1", session, sidebar: {} });
    return {
        ui, shown, badges, followed, end: () => ending(),
        unread: () => [...shown.channels.read.unread],
        read: () => shown.channels.read,
        see: number => shown.conversation.markRead("general", "msg-" + number, [{ id: "msg-" + number }])
    };
}

test("reading on one device clears the other device's marks and icon through the live notice", async () => {
    const host = createHost({ general: 4, news: 3 });
    const phone = openDevice(host), laptop = openDevice(host);
    for (const { ui } of [phone, laptop]) await ui.settle();
    assert.deepEqual(phone.followed, [true]);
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

test("a host without read state keeps the old behaviour and gets no request", async () => {
    const host = createHost({});
    const { ui, unread, followed, read } = openDevice(host, { readState: null });
    await ui.settle();
    assert.deepEqual(unread(), ["local"]);
    assert.deepEqual(followed, [false]);
    assert.equal(read().markUnread, undefined);
    assert.equal(read().newAfter, undefined);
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
