import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { createHostReads } = await import("../plugin/hostReads.ts");
hooks.deregister();

const ids = number => "msg-" + number;
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

// The rules of docs/read-state.md, as the worker applies them.
function createHost() {
    const channels = new Map();
    let revision = 0;
    const host = {
        requests: [], loads: 0, offline: false, refuse: false,
        state: () => ({ revision, positions: [...channels].map(([channel, { read }]) => ({ channel, message: read ? ids(read) : null })) }),
        read: channel => channels.get(channel)?.read,
        apply(seen, marks) {
            host.requests.push([seen, marks.map(({ channel, message, unread }) => [channel, message, unread])]);
            let changed = false;
            for (const { channel, message, unread } of marks) {
                const number = Number(message.slice(4)), old = channels.get(channel);
                if (!unread && old && (old.read >= number || seen < (old.manual ?? 0))) continue;
                channels.set(channel, unread ? { read: number - 1, manual: revision + 1 } : { read: number });
                changed = true;
            }
            if (changed) revision++;
            return host.state();
        }
    };
    return host;
}

function device(t, host, latest = { general: 5, news: 3 }) {
    let renders = 0;
    const reads = createHostReads({
        async load() {
            host.loads++;
            if (host.offline) throw new Error("offline");
            return host.state();
        },
        async save(revision, marks) {
            if (host.offline) throw new Error("offline");
            if (host.refuse) return "refused";
            return host.apply(revision, marks);
        }
    }, () => renders++);
    const show = numbers => reads.updateChannels(Object.entries(numbers).map(([id, number]) =>
        ({ id, latestMessageId: number ? ids(number) : undefined })));
    show(latest);
    t.after(reads.finish);
    return {
        ...reads, show, renders: () => renders,
        unread: () => [...reads.snapshot().unread],
        line: () => reads.snapshot().newAfter,
        see: (channel, number) => reads.snapshot().markRead(channel, ids(number), [{ id: ids(number) }])
    };
}

function clock(t) {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    return async ms => {
        t.mock.timers.tick(ms);
        await settle();
    };
}

test("a second device shows what the first one read", async t => {
    const tick = clock(t), host = createHost();
    const phone = device(t, host), laptop = device(t, host);
    assert.deepEqual(phone.unread(), [], "nothing is unread before the host has answered");
    phone.start();
    laptop.start();
    await settle();
    assert.deepEqual(phone.unread(), ["general", "news"]);

    phone.see("general", 5);
    assert.deepEqual(phone.unread(), ["news"], "at once here");
    await tick(1000);
    assert.deepEqual(host.requests, [[0, [["general", "msg-5", false]]]]);
    laptop.snapshot().reload();
    await settle();
    assert.deepEqual(laptop.unread(), ["news"]);

    // A message number above JavaScript's safe integers.
    const big = 9_007_199_254_740_993n;
    laptop.updateChannels([{ id: "general", latestMessageId: "msg-" + (big + 1n) }]);
    laptop.snapshot().markRead("general", "msg-" + big, [{ id: "msg-" + big }]);
    assert.deepEqual(laptop.unread(), ["general"]);
});

test("reading a busy channel sends one request every five seconds", async t => {
    const tick = clock(t), host = createHost(), phone = device(t, host);
    phone.start();
    await settle();
    let newest = 5;
    for (let second = 0; second < 31; second++) {
        phone.show({ general: ++newest, news: 3 });
        phone.see("general", newest);
        phone.see("general", newest);
        await tick(1000);
    }
    assert.ok(host.requests.length >= 6 && host.requests.length <= 7, String(host.requests.length));
    await tick(5000);
    assert.equal(host.read("general"), newest);
    const sent = host.requests.length;
    phone.see("general", newest);
    await tick(60_000);
    assert.equal(host.requests.length, sent, "nothing new, nothing sent");
});

test("mark unread lasts until the channel is opened again, on both devices", async t => {
    const tick = clock(t), host = createHost();
    const phone = device(t, host), laptop = device(t, host);
    for (const { start, snapshot, see } of [phone, laptop]) {
        start();
        await settle();
        snapshot().opened("general");
        see("general", 5);
        await tick(1000);
    }
    phone.snapshot().markUnread("general");
    await tick(0);
    assert.deepEqual(host.requests.at(-1), [1, [["general", "msg-5", true]]]);
    assert.equal(host.read("general"), 4);
    phone.see("general", 5);
    assert.deepEqual(phone.unread(), ["general", "news"], "still open and in view");

    laptop.snapshot().reload();
    await settle();
    assert.deepEqual(laptop.unread(), ["general", "news"]);
    laptop.see("general", 5);
    await tick(60_000);
    assert.equal(host.read("general"), 4, "the open channel on the other device does not undo it");

    laptop.snapshot().opened("general");
    laptop.see("general", 5);
    await tick(5000);
    assert.equal(host.read("general"), 5);
});

test("a mark from before the other device's mark unread does not undo it", async t => {
    const tick = clock(t), host = createHost();
    const phone = device(t, host), laptop = device(t, host);
    phone.start();
    laptop.start();
    await settle();
    laptop.see("general", 5);
    host.apply(0, [{ channel: "general", message: "msg-5", unread: false }]);
    host.apply(1, [{ channel: "general", message: "msg-3", unread: true }]);
    host.requests.length = 0;
    // The notice arrives before the waiting mark is sent.
    laptop.snapshot().reload();
    await settle();
    await tick(1000);
    assert.deepEqual(host.requests, [[0, [["general", "msg-5", false]]]], "sent with what it knew then");
    assert.equal(host.read("general"), 2);
    assert.deepEqual(laptop.unread(), ["general", "news"]);
    laptop.see("general", 5);
    await tick(60_000);
    assert.equal(host.requests.length, 1, "and not sent again while the channel stays open");
});

test("the whole community is marked as read and unread in one request", async t => {
    const tick = clock(t), host = createHost();
    const latest = Object.fromEntries(Array.from({ length: 200 }, (_, n) => ["c" + n, n + 1]));
    const phone = device(t, host, { ...latest, empty: 0 });
    phone.start();
    await settle();
    assert.equal(phone.unread().length, 200);
    phone.snapshot().markAll();
    assert.deepEqual(phone.unread(), []);
    await tick(0);
    assert.equal(host.requests.length, 1);
    assert.equal(host.requests[0][1].length, 200);
    phone.snapshot().markAllUnread();
    assert.equal(phone.unread().length, 200);
    await tick(5000);
    assert.equal(host.requests.length, 2);
    assert.equal(host.read("c0"), 0);
});

test("the last click wins while an earlier one is being sent", async t => {
    const tick = clock(t), host = createHost(), phone = device(t, host);
    phone.start();
    await settle();
    phone.see("general", 5);
    await tick(1000);
    phone.snapshot().markUnread("general");
    t.mock.timers.tick(0);
    phone.snapshot().markRead("general", "msg-5");
    await settle();
    await tick(5000);
    assert.equal(host.read("general"), 5);
    assert.deepEqual(phone.unread(), ["news"]);
});

test("an answer from before the last change is ignored", async t => {
    const tick = clock(t), host = createHost(), answers = [];
    const phone = createHostReads({
        load: () => new Promise(resolve => answers.push(resolve)),
        save: async (revision, marks) => host.apply(revision, marks)
    }, () => {});
    t.after(phone.finish);
    phone.updateChannels([{ id: "general", latestMessageId: "msg-5" }]);
    phone.start();
    answers.shift()(host.state());
    await settle();
    phone.snapshot().reload();
    const old = host.state();
    phone.snapshot().markRead("general", "msg-5");
    await tick(0);
    assert.equal(host.read("general"), 5);
    answers.shift()(old);
    await settle();
    assert.deepEqual([...phone.snapshot().unread], []);
});

test("marks survive an outage, and refused ones are dropped", async t => {
    const tick = clock(t), host = createHost(), phone = device(t, host);
    host.offline = true;
    phone.start();
    await settle();
    phone.see("general", 5);
    await tick(14_999);
    assert.equal(host.loads, 1);
    host.offline = false;
    await tick(1);
    assert.deepEqual(phone.unread(), ["news"]);
    host.offline = true;
    await tick(1000);
    assert.deepEqual(phone.unread(), ["news"]);
    host.offline = false;
    await tick(15_000);
    assert.equal(host.read("general"), 5);

    host.refuse = true;
    phone.see("news", 3);
    await tick(5000);
    assert.deepEqual(phone.unread(), ["news"], "the host's answer counts");
    assert.equal(host.loads, 3);
});

test("closing sends what is left once", async t => {
    const tick = clock(t), host = createHost(), phone = device(t, host);
    phone.start();
    await settle();
    phone.see("general", 5);
    await Promise.all([phone.finish(), phone.finish()]);
    assert.deepEqual(host.requests, [[0, [["general", "msg-5", false]]]]);
    phone.see("news", 3);
    await tick(60_000);
    assert.equal(host.requests.length, 1);
});

test("new messages start after the last one read when the channel was opened", async t => {
    const tick = clock(t), host = createHost();
    host.apply(0, [{ channel: "general", message: "msg-3", unread: false }]);
    const phone = device(t, host);
    phone.snapshot().opened("general");
    assert.equal(phone.line(), undefined);
    phone.see("general", 5); // The page can come before the read state.
    phone.start();
    await settle();
    assert.deepEqual(phone.line(), { channel: "general", number: 3n });
    await tick(1000);
    phone.show({ general: 6, news: 3 });
    phone.see("general", 6);
    await tick(5000);
    assert.deepEqual(phone.line(), { channel: "general", number: 3n }, "it stays while the member reads on");

    // Nothing was new, so a message that arrives in view gets no line.
    phone.snapshot().opened("general");
    phone.see("general", 6);
    assert.equal(phone.line(), undefined);
    phone.see("general", 7);
    assert.equal(phone.line(), undefined);

    // Except when the window was hidden.
    phone.snapshot().opened("general");
    phone.snapshot().arrived("general", "msg-8");
    assert.deepEqual(phone.line(), { channel: "general", number: 7n });
    phone.snapshot().arrived("general", "msg-9");
    assert.deepEqual(phone.line(), { channel: "general", number: 7n });
    phone.show({ general: 9, news: 3 });
    phone.snapshot().markRead("general", "msg-9");
    assert.equal(phone.line(), undefined);

    phone.snapshot().markUnread("general");
    assert.equal(phone.line(), undefined, "marked as read by hand, so no channel holds the line");
    phone.snapshot().opened("news");
    phone.see("news", 3);
    assert.equal(phone.line(), undefined, "a channel that was never read has no line");
});
