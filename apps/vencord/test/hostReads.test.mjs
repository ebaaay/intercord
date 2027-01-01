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
// It has been used before, unless a test says that this is the first visit.
function createHost({ first = false } = {}) {
    const channels = new Map(first ? [] : [["old", { read: 1, at: 0, unreadAt: 0 }]]);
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
                const read = unread ? number - 1 : number, missed = old && seen < old.at;
                if (old && (unread ? missed || old.unread && old.read === read : old.read >= read || seen < old.unreadAt)) continue;
                const unreadAt = unread ? revision + 1 : old?.unreadAt ?? 0;
                channels.set(channel, { read, at: revision + 1, unread, unreadAt });
                changed = true;
            }
            if (changed) revision++;
            return host.state();
        }
    };
    return host;
}

function device(t, host, latest = { general: 5, news: 3 }, overrides = {}) {
    let renders = 0, behind = 0;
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
        },
        ...overrides
    }, () => renders++, () => behind++);
    const show = numbers => reads.updateChannels(Object.entries(numbers).map(([id, number]) =>
        ({ id, latestMessageId: number ? ids(number) : undefined })));
    show(latest);
    t.after(reads.stop);
    return {
        ...reads, show, renders: () => renders, behind: () => behind,
        unread: () => [...reads.snapshot().unread],
        line: () => reads.snapshot().newAfter,
        see: (channel, number) => reads.snapshot().markRead(channel, ids(number), [{ id: ids(number) }])
    };
}

// The waits have a random part. Most tests are about their shortest form.
function clock(t, still = true) {
    // As in a real client, the two clocks are far apart, so a mix of them fails.
    const now = 1_800_000_000_000;
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
    t.mock.method(performance, "now", () => new Date().getTime() - now);
    if (still) t.mock.method(Math, "random", () => 0);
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

test("a device learns that another one has read a message it has not heard of", async t => {
    const tick = clock(t), host = createHost();
    const phone = device(t, host, { general: 6 }), laptop = device(t, host, { general: 5 });
    phone.start();
    laptop.start();
    await settle();
    phone.see("general", 5);
    await tick(1000);
    await laptop.snapshot().reload();
    assert.equal(laptop.behind(), 0, "it knows this one");
    phone.see("general", 6);
    await tick(5000);
    await laptop.snapshot().reload();
    assert.equal(laptop.behind(), 1);
    await laptop.snapshot().reload();
    assert.equal(laptop.behind(), 1, "the same position is no news");

    laptop.show({ general: 6 });
    phone.snapshot().markUnread("general");
    await tick(5000);
    await laptop.snapshot().reload();
    assert.deepEqual(laptop.unread(), ["general"]);
    assert.equal(laptop.behind(), 1);

    phone.snapshot().opened("general");
    phone.see("general", 9);
    await tick(5000);
    assert.equal(host.read("general"), 9);
    assert.equal(phone.behind(), 0, "its own reading is ahead of the directory all the time");
});

test("two devices with one channel open do not mark it in turns", async t => {
    const tick = clock(t), host = createHost(), devices = [device(t, host), device(t, host)];
    // Each notice makes the other device read its state, and both keep the newest message in view.
    const minute = async () => {
        for (let second = 0; second < 60; second++) {
            for (const { snapshot, see } of devices) {
                void snapshot().reload();
                see("general", 5);
            }
            await tick(1000);
        }
    };
    for (const { start, snapshot } of devices) {
        await start();
        snapshot().opened("general");
    }
    await minute();
    const read = host.requests.length;
    assert.ok(read <= 2, String(read));
    devices[0].snapshot().markUnread("general");
    await minute();
    assert.equal(host.requests.length, read + 1, "only the click");
    assert.equal(host.read("general"), 4);
});

test("a channel that comes back is not shown as unread when it was read", async t => {
    clock(t);
    const host = createHost(), phone = device(t, host);
    host.apply(0, [{ channel: "general", message: "msg-5", unread: false }, { channel: "news", message: "msg-3", unread: false }]);
    // The host leaves out what the member cannot see.
    const all = host.state;
    host.state = () => ({ ...all(), positions: all().positions.filter(({ channel }) => channel !== "news") });
    phone.show({ general: 5 });
    await phone.start();
    assert.deepEqual(phone.unread(), []);
    host.state = all;
    const { loads } = host;
    phone.show({ general: 5, news: 3 });
    await settle();
    assert.equal(host.loads, loads + 1);
    assert.deepEqual(phone.unread(), []);
    phone.show({ general: 6, news: 3 });
    await settle();
    assert.equal(host.loads, loads + 1, "a new message needs no request");
    phone.show({ general: 6 });
    assert.deepEqual(phone.unread(), ["general"], "a lost channel leaves no mark");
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

test("ten minutes of continuous reading sends 120 batches at the shortest delay", async t => {
    const tick = clock(t), host = createHost(), phone = device(t, host);
    await phone.start();
    for (let second = 1; second <= 600; second++) {
        const newest = 5 + second;
        phone.show({ general: newest });
        phone.see("general", newest);
        await tick(1000);
    }
    assert.equal(host.requests.length, 120);
    await tick(5000);
    assert.equal(host.read("general"), 605);
    assert.equal(host.requests.length, 121, "one last batch covers the end of the interval");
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

test("an ignored stale read restores the host position even after another device read forward", async t => {
    const tick = clock(t), host = createHost();
    host.apply(0, [{ channel: "general", message: "msg-5", unread: false }]);
    const phone = device(t, host, { general: 9 });
    await phone.start();
    phone.snapshot().opened("general");
    phone.see("general", 9);
    assert.deepEqual(phone.unread(), [], "the pending read clears the local mark");

    host.apply(1, [{ channel: "general", message: "msg-3", unread: true }]);
    host.apply(2, [{ channel: "general", message: "msg-4", unread: false }]);
    const before = host.requests.length;
    await tick(1000);
    assert.deepEqual(host.requests.slice(before), [[1, [["general", "msg-9", false]]]]);
    assert.equal(host.read("general"), 4);
    assert.deepEqual(phone.unread(), ["general"], "the write reply restores the host's unread state");

    phone.see("general", 9);
    await tick(60_000);
    assert.equal(host.requests.length, before + 1, "the open transcript does not keep sending the ignored mark");
    phone.snapshot().opened("general");
    phone.see("general", 9);
    await tick(5000);
    assert.deepEqual(host.requests.at(-1), [3, [["general", "msg-9", false]]]);
    assert.deepEqual(phone.unread(), []);
});

test("positions compare the channel's own numbers, never Discord-shaped IDs", async t => {
    const tick = clock(t), host = createHost();
    host.apply(0, [{ channel: "general", message: "msg-9", unread: false }]);
    host.requests.length = 0;
    const phone = device(t, host, { general: 10 });
    await phone.start();
    assert.deepEqual(phone.unread(), ["general"], "10 comes after 9, although it sorts before it as text");
    // The Discord-shaped history names the same message by its time.
    phone.snapshot().markRead("general", "1456789012345678901");
    await tick(5000);
    assert.deepEqual(host.requests, []);
    assert.deepEqual(phone.unread(), ["general"]);
    phone.see("general", 10);
    await tick(5000);
    assert.deepEqual(host.requests, [[1, [["general", "msg-10", false]]]]);
    phone.show({ general: 9 });
    assert.deepEqual(phone.unread(), [], "an older directory brings no mark back");
});

test("the whole community is marked as read in one request", async t => {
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
    assert.equal(host.read("c199"), 200);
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

for (const status of [429, 503]) {
    test(`an HTTP ${status} keeps queued marks for the next batch after backoff`, async t => {
        const tick = clock(t), host = createHost(), attempts = [];
        const phone = device(t, host, { general: 5, news: 3 }, { async save(revision, marks) {
            attempts.push([revision, marks]);
            if (attempts.length === 1) throw new Error(`Unexpected HTTP status ${status}`);
            return host.apply(revision, marks);
        } });
        await phone.start();
        phone.see("general", 5);
        await tick(1000);
        phone.snapshot().markRead("news", "msg-3");
        assert.deepEqual(phone.unread(), [], "manual marks update the screen immediately");
        await tick(14_999);
        assert.equal(attempts.length, 1);
        assert.deepEqual(phone.unread(), [], "pending marks still count locally");
        await tick(1);
        assert.equal(attempts.length, 2);
        assert.deepEqual(host.requests, [[0, [["general", "msg-5", false], ["news", "msg-3", false]]]]);
    });
}

test("manual marks and polling wait for the host's retry interval", async t => {
    const tick = clock(t), host = createHost();
    let attempts = 0;
    const phone = device(t, host, undefined, { async save(revision, marks) {
        if (++attempts === 1) return { retryAfterMs: 30_000 };
        return host.apply(revision, marks);
    } });
    await phone.start();
    phone.see("general", 5);
    await tick(1000);
    phone.snapshot().markRead("news", "msg-3");
    await phone.snapshot().reload();
    await tick(29_999);
    assert.equal(attempts, 1);
    assert.equal(host.loads, 1);
    assert.deepEqual(phone.unread(), []);
    await tick(1);
    assert.equal(attempts, 2);
    assert.deepEqual(host.requests, [[0, [["general", "msg-5", false], ["news", "msg-3", false]]]]);
});

test("a read-state GET refusal defers manual writes without delaying the local mark", async t => {
    const tick = clock(t), host = createHost();
    let answered = false;
    const phone = device(t, host, undefined, { async load() {
        if (!answered) {
            answered = true;
            return host.state();
        }
        return { retryAfterMs: 0 };
    } });
    await phone.start();
    await phone.snapshot().reload();
    phone.snapshot().markRead("general", "msg-5");
    assert.deepEqual(phone.unread(), ["news"]);
    await tick(14_999);
    assert.deepEqual(host.requests, []);
    await tick(1);
    assert.deepEqual(host.requests, [[0, [["general", "msg-5", false]]]]);
});

test("closing sends a deferred mark only if backoff ends within the close deadline", async t => {
    const tick = clock(t), host = createHost();
    let attempts = 0;
    const phone = device(t, host, undefined, { async save(revision, marks) {
        if (++attempts === 1) return { retryAfterMs: 0 };
        return host.apply(revision, marks);
    } });
    await phone.start();
    phone.see("general", 5);
    await tick(1000);
    await tick(12_000);
    const closed = phone.finish();
    await tick(2999);
    assert.equal(attempts, 1);
    await tick(1);
    await closed;
    assert.equal(attempts, 2);
    assert.equal(host.read("general"), 5);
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

test("a hundred clients that see one message do not mark it at the same moment", async t => {
    const tick = clock(t, false), host = createHost(), at = [];
    let failing = true;
    const all = Array.from({ length: 100 }, () => device(t, host, { general: 5 }, { save: async () => {
        at.push(Date.now());
        if (failing) throw new Error("503");
        return host.state();
    } }));
    for (const { start } of all) start();
    await settle();
    const seconds = async count => {
        at.length = 0;
        const from = Date.now();
        for (let i = 0; i < count * 10; i++) await tick(100);
        const buckets = Object.values(Object.groupBy(at, time => Math.floor(time / 1000))).map(times => times.length);
        return { count: at.length, most: Math.max(...buckets), first: Math.min(...at) - from };
    };
    for (const { see } of all) see("general", 5);
    const marks = await seconds(7);
    assert.equal(marks.count, 100);
    assert.ok(marks.first >= 1000);
    assert.ok(marks.most <= 45, `${marks.most} in one second`);
    failing = false;
    const retries = await seconds(35);
    assert.equal(retries.count, 100);
    assert.ok(retries.most <= 25, `${retries.most} retries in one second`);
});

test("reading on does not shorten the wait that spreads the marks", async t => {
    const tick = clock(t), host = createHost(), phone = device(t, host, { general: 9 });
    phone.start();
    await settle();
    Math.random.mock.mockImplementationOnce(() => 0.8);
    phone.see("general", 5);
    phone.see("general", 6);
    await tick(4999);
    assert.deepEqual(host.requests, []);
    await tick(1);
    assert.deepEqual(host.requests, [[0, [["general", "msg-6", false]]]]);
});

test("a failing host is asked no more often because the member reads on", async t => {
    const tick = clock(t), host = createHost();
    let tries = 0;
    const phone = device(t, host, { general: 5 }, { save: async () => { tries++; throw new Error("503"); } });
    phone.start();
    await settle();
    for (let second = 0, newest = 5; second < 60; second++) {
        phone.show({ general: ++newest });
        phone.see("general", newest);
        await tick(1000);
    }
    assert.ok(tries >= 3 && tries <= 4, `${tries} tries in a minute`);
});

test("an open channel is marked again once another device has read it", async t => {
    const tick = clock(t), host = createHost();
    const phone = device(t, host, { general: 5 }), desktop = device(t, host, { general: 5 });
    for (const { start, snapshot, see } of [phone, desktop]) {
        start();
        await settle();
        snapshot().opened("general");
        see("general", 5);
        await tick(1000);
    }
    for (const marker of [phone, desktop]) {
        const newest = host.read("general");
        marker.snapshot().markUnread("general");
        await tick(5000);
        for (const { snapshot } of [phone, desktop]) snapshot().reload();
        await settle();
        phone.snapshot().opened("general");
        phone.see("general", newest);
        await tick(6000);
        desktop.snapshot().reload();
        await settle();
        assert.deepEqual(desktop.unread(), []);
        for (const { show } of [phone, desktop]) show({ general: newest + 1 });
        desktop.see("general", newest + 1);
        await tick(6000);
        assert.equal(host.read("general"), newest + 1);
        phone.snapshot().reload();
        await settle();
    }
});

test("a page that comes before the read state is read once that is known", async t => {
    const tick = clock(t), host = createHost();
    host.apply(0, [{ channel: "general", message: "msg-5", unread: true }, { channel: "news", message: "msg-3", unread: false }]);
    host.requests.length = 0;
    const desktop = device(t, host);
    desktop.snapshot().opened("general");
    desktop.see("general", 5);
    desktop.see("news", 3);
    desktop.start();
    await settle();
    assert.deepEqual(desktop.unread(), ["general"], "until the open transcript has looked again");
    desktop.see("general", 5);
    await tick(6000);
    assert.deepEqual(host.requests, [[1, [["general", "msg-5", false]]]], "and what was read already is not sent");
    assert.equal(host.read("general"), 5);
});

test("closing before the first host reply waits for it and lets the host decide about the mark", async t => {
    const tick = clock(t), host = createHost(), first = Promise.withResolvers();
    host.apply(0, [{ channel: "general", message: "msg-4", unread: false }]);
    host.requests.length = 0;
    const phone = device(t, host, { general: 5 }, { load: () => first.promise });
    void phone.start();
    phone.see("general", 5);
    const closed = phone.finish();
    await tick(4999);
    assert.deepEqual(host.requests, []);
    first.resolve(host.state());
    await closed;
    assert.deepEqual(host.requests, [[0, [["general", "msg-5", false]]]]);
    assert.equal(host.read("general"), 5);
});

test("the close deadline also applies to the first host reply", async t => {
    const tick = clock(t), host = createHost(), first = Promise.withResolvers();
    const phone = device(t, host, { general: 5 }, { load: () => first.promise });
    void phone.start();
    phone.see("general", 5);
    const closed = phone.finish();
    await tick(5000);
    await closed;
    first.resolve(host.state());
    await settle();
    assert.deepEqual(host.requests, []);
});

test("a change of mind just before closing comes after the mark on its way", async t => {
    const tick = clock(t), host = createHost(), answers = [];
    const phone = device(t, host, { general: 5 }, { save: (revision, marks) => new Promise(resolve => {
        answers.push(() => resolve(host.apply(revision, marks)));
    }) });
    host.apply(0, [{ channel: "general", message: "msg-5", unread: false }]);
    phone.start();
    await settle();
    phone.snapshot().markUnread("general");
    await tick(0);
    phone.snapshot().opened("general");
    phone.see("general", 5);
    const closed = phone.finish();
    answers.shift()();
    await settle();
    answers.shift()();
    await closed;
    assert.equal(host.read("general"), 5);
});

test("closing waits for an in-flight read before saving an unread mark at the acknowledged revision", async t => {
    const tick = clock(t), host = createHost();
    const gate = Promise.withResolvers(), applied = Promise.withResolvers();
    let sends = 0;
    const phone = device(t, host, { general: 5 }, { async save(revision, marks) {
        if (++sends !== 1) {
            await applied.promise;
            return host.apply(revision, marks);
        }
        await gate.promise;
        const state = host.apply(revision, marks);
        applied.resolve();
        return state;
    } });
    await phone.start();
    phone.see("general", 5);
    await tick(1000);
    host.apply(0, [{ channel: "news", message: "msg-3", unread: false }]);
    phone.snapshot().markUnread("general");
    const closed = phone.finish(), twice = phone.finish();
    await settle();
    const before = sends;
    gate.resolve();
    await Promise.all([closed, twice]);
    assert.equal(host.read("general"), 4);
    assert.equal(before, 1, "finishing waits for the first save");
    assert.equal(twice, closed, "both callers wait for the same flush");
    assert.deepEqual(host.requests.slice(1), [[0, [["general", "msg-5", false]]], [2, [["general", "msg-5", true]]]]);
});

test("when an in-flight save rejects, finish can send a waiting mark at its original revision", async t => {
    const tick = clock(t), host = createHost(), gate = Promise.withResolvers();
    let sends = 0;
    const phone = device(t, host, { general: 5 }, { async save(revision, marks) {
        if (++sends === 1) return gate.promise;
        return host.apply(revision, marks);
    } });
    await phone.start();
    phone.see("general", 5);
    await tick(1000);
    phone.snapshot().markUnread("general");
    const closed = phone.finish();
    gate.reject(new Error("offline"));
    await closed;
    assert.deepEqual(host.requests, [[0, [["general", "msg-5", true]]]]);
});

test("closing times out without another send if the running save never answers", async t => {
    const tick = clock(t), host = createHost(), gate = Promise.withResolvers();
    let sends = 0;
    const phone = device(t, host, { general: 5 }, { async save(revision, marks) {
        if (++sends === 1) return gate.promise;
        return host.apply(revision, marks);
    } });
    await phone.start();
    phone.see("general", 5);
    await tick(1000);
    phone.snapshot().markUnread("general");
    let closed = false;
    const waiting = phone.finish().then(() => { closed = true; });
    await tick(4999);
    assert.equal(sends, 1);
    assert.equal(closed, false);
    await tick(1);
    assert.equal(closed, true);
    await waiting;
    gate.resolve(host.state());
    await settle();
    assert.equal(sends, 1, "a late reply cannot restart the flush");
});

test("on the first visit nothing is new, and later messages are", async t => {
    const tick = clock(t), host = createHost({ first: true }), phone = device(t, host);
    phone.start();
    await settle();
    assert.deepEqual(phone.unread(), []);
    await tick(1000);
    assert.deepEqual(host.requests, [[0, [["general", "msg-5", false], ["news", "msg-3", false]]]]);
    phone.show({ general: 6, news: 3, fresh: 1 });
    assert.deepEqual(phone.unread(), ["general", "fresh"]);
    const laptop = device(t, host, { general: 6, news: 3 });
    laptop.start();
    await settle();
    assert.deepEqual(laptop.unread(), ["general"]);
});

test("a late retry of mark unread does not undo what was read on another device", async t => {
    const tick = clock(t), host = createHost();
    let lose = true;
    const phone = device(t, host, { general: 5 }, { async save(revision, marks) {
        const answer = host.apply(revision, marks);
        if (!lose || !marks[0].unread) return answer;
        lose = false;
        throw new Error("timeout");
    } });
    const laptop = device(t, host, { general: 9 });
    phone.start();
    await settle();
    phone.see("general", 5);
    await tick(1000);
    phone.snapshot().markUnread("general");
    await tick(0);
    laptop.start();
    await settle();
    laptop.snapshot().opened("general");
    laptop.see("general", 9);
    await tick(1000);
    assert.equal(host.read("general"), 9);
    await tick(16_000);
    assert.equal(host.read("general"), 9);
    assert.deepEqual(phone.unread(), []);
});

test("a read that waits behind a save does not undo the other device's mark unread", async t => {
    const tick = clock(t), host = createHost(), answer = Promise.withResolvers();
    host.apply(0, [{ channel: "general", message: "msg-4", unread: false }]);
    host.requests.length = 0;
    let sends = 0;
    const laptop = device(t, host, { general: 6 }, { async save(revision, marks) {
        if (++sends === 1) await answer.promise;
        return host.apply(revision, marks);
    } });
    await laptop.start();
    laptop.see("general", 5);
    await tick(1000);
    laptop.see("general", 6);
    host.apply(1, [{ channel: "general", message: "msg-4", unread: true }]);
    answer.resolve();
    await settle();
    await tick(60_000);
    assert.equal(host.read("general"), 3);
    assert.deepEqual(laptop.unread(), ["general"]);
    assert.deepEqual(host.requests.slice(1).map(([revision]) => revision), [1, 1], "the mark that waited keeps its revision, and the host ignores it");
});

test("a notice of the other device's mark unread drops the read that waits here", async t => {
    const tick = clock(t), host = createHost();
    host.apply(0, [{ channel: "general", message: "msg-5", unread: false }]);
    const laptop = device(t, host, { general: 6 });
    await laptop.start();
    laptop.see("general", 6);
    host.apply(1, [{ channel: "general", message: "msg-3", unread: true }]);
    host.requests.length = 0;
    await laptop.snapshot().reload();
    assert.deepEqual(laptop.unread(), ["general"], "at once");
    laptop.see("general", 6);
    await tick(60_000);
    assert.deepEqual(host.requests, []);
});

test("a read from before the first answer does not undo the other device's mark unread", async t => {
    const tick = clock(t), host = createHost(), answer = Promise.withResolvers();
    host.apply(0, [{ channel: "general", message: "msg-5", unread: false }]);
    const laptop = device(t, host, { general: 5 }, { load: () => answer.promise });
    void laptop.start();
    laptop.see("general", 5);
    host.apply(1, [{ channel: "general", message: "msg-5", unread: true }]);
    answer.resolve(host.state());
    await settle();
    await tick(60_000);
    assert.equal(host.read("general"), 4);
    assert.deepEqual(laptop.unread(), ["general"]);
});

test("the open channel is read again after the first answer, which a view hears of", async t => {
    const tick = clock(t), host = createHost();
    // It was marked as unread earlier, so the host ignores marks from before that.
    host.apply(0, [{ channel: "general", message: "msg-5", unread: true }]);
    const laptop = device(t, host, { general: 5 });
    laptop.snapshot().opened("general");
    const { markRead } = laptop.snapshot();
    laptop.see("general", 5);
    await laptop.start();
    assert.notEqual(laptop.snapshot().markRead, markRead, "a transcript watches its end again");
    assert.equal(laptop.line().number, 4n);
    laptop.see("general", 5);
    await tick(5000);
    assert.equal(host.read("general"), 5);
    assert.deepEqual(laptop.unread(), []);
});

test("a read made after the other device's mark unread is known survives an older save's answer", async t => {
    const tick = clock(t), host = createHost(), answer = Promise.withResolvers();
    host.apply(0, [{ channel: "general", message: "msg-4", unread: false }]);
    let sends = 0;
    const laptop = device(t, host, { general: 6 }, { async save(revision, marks) {
        if (++sends === 1) await answer.promise;
        return host.apply(revision, marks);
    } });
    await laptop.start();
    laptop.see("general", 5);
    await tick(1000);
    host.apply(1, [{ channel: "general", message: "msg-4", unread: true }]);
    await laptop.snapshot().reload();
    assert.deepEqual(laptop.unread(), ["general"]);
    laptop.snapshot().markRead("general", "msg-6");
    answer.resolve();
    await settle();
    await tick(60_000);
    assert.equal(host.read("general"), 6);
    assert.deepEqual(laptop.unread(), []);
});

test("a change of mind is dropped when another device wrote meanwhile", async t => {
    const tick = clock(t), host = createHost(), answer = Promise.withResolvers();
    host.apply(0, [{ channel: "general", message: "msg-5", unread: false }]);
    let sends = 0;
    const laptop = device(t, host, { general: 5 }, { async save(revision, marks) {
        if (++sends === 1) await answer.promise;
        return host.apply(revision, marks);
    } });
    await laptop.start();
    laptop.snapshot().markUnread("general");
    await tick(0);
    laptop.snapshot().markRead("general", "msg-5");
    host.apply(1, [{ channel: "general", message: "msg-5", unread: true }]);
    host.apply(2, [{ channel: "news", message: "msg-3", unread: false }]);
    answer.resolve();
    await settle();
    await tick(60_000);
    assert.equal(host.read("general"), 4);
    assert.deepEqual(laptop.unread(), ["general"], "in doubt it is unread");
});

test("a channel that comes back shows what another device marked as unread meanwhile", async t => {
    clock(t);
    const host = createHost(), laptop = device(t, host);
    host.apply(0, [{ channel: "general", message: "msg-5", unread: false }, { channel: "news", message: "msg-3", unread: false }]);
    await laptop.start();
    laptop.show({ general: 5 });
    host.apply(1, [{ channel: "news", message: "msg-3", unread: true }]);
    laptop.show({ general: 5, news: 3 });
    await settle();
    assert.deepEqual(laptop.unread(), ["news"]);
});

test("the first message of an empty channel asks the host nothing", async t => {
    clock(t);
    const host = createHost(), laptop = device(t, host, { general: 5, fresh: 0 });
    await laptop.start();
    const { loads } = host;
    laptop.show({ general: 5, fresh: 1 });
    await settle();
    assert.deepEqual(laptop.unread(), ["general", "fresh"]);
    assert.equal(host.loads, loads);
});

test("one notice for reading and marking as unread still leads to the new message", async t => {
    clock(t);
    const host = createHost(), laptop = device(t, host, { general: 5 });
    host.apply(0, [{ channel: "general", message: "msg-5", unread: false }]);
    await laptop.start();
    host.apply(1, [{ channel: "general", message: "msg-6", unread: false }]);
    host.apply(2, [{ channel: "general", message: "msg-6", unread: true }]);
    await laptop.snapshot().reload();
    assert.equal(laptop.behind(), 1);
    laptop.show({ general: 6 });
    assert.deepEqual(laptop.unread(), ["general"]);

    const late = device(t, host, { general: 4 });
    await late.start();
    assert.equal(late.behind(), 1, "also when the first answer is ahead of the directory");
});

test("mark unread counts from the newest message that this device has shown", async t => {
    const tick = clock(t), host = createHost(), laptop = device(t, host, { general: 5 });
    host.apply(0, [{ channel: "general", message: "msg-5", unread: false }]);
    await laptop.start();
    laptop.snapshot().opened("general");
    laptop.see("general", 6);
    await tick(1000);
    laptop.snapshot().markUnread("general");
    assert.deepEqual(laptop.unread(), ["general"]);
    await tick(5000);
    assert.equal(host.read("general"), 5);
    assert.deepEqual(laptop.unread(), ["general"], "although the directory has not named it yet");
    laptop.show({ general: 5 });
    assert.deepEqual(laptop.unread(), [], "the directory knows whether it was deleted");
});

test("setting the clock back does not hold up the next mark", async t => {
    const tick = clock(t), host = createHost();
    const reads = device(t, host);
    reads.start();
    await tick(0);
    reads.see("general", 5);
    await tick(1000);
    assert.equal(host.read("general"), 5);
    // Date.now() goes back an hour. The time that has passed does not.
    t.mock.method(Date, "now", () => new Date().getTime() - 3_600_000);
    reads.see("news", 3);
    await tick(60_000);
    assert.equal(host.read("news"), 3);
});

test("setting the clock back does not hold up a retry", async t => {
    const tick = clock(t), host = createHost();
    let limited = true;
    const reads = device(t, host, undefined, { save: async (revision, marks) =>
        limited ? { retryAfterMs: 30_000 } : host.apply(revision, marks) });
    reads.start();
    await tick(0);
    reads.see("general", 5);
    await tick(1000);
    limited = false;
    t.mock.method(Date, "now", () => new Date().getTime() - 3_600_000);
    await tick(29_999);
    assert.equal(host.read("general"), undefined);
    await tick(1);
    assert.equal(host.read("general"), 5);
});

test("a timer that fires just before the retry time does not leave the marks unloaded", async t => {
    const tick = clock(t), host = createHost();
    const reads = device(t, host, undefined, { load: async () =>
        ++host.loads === 1 ? { retryAfterMs: 30_000 } : host.state() });
    reads.start();
    await tick(0);
    // From here on the clock stands a little before the time of the timers.
    const { now } = performance;
    t.mock.method(performance, "now", () => now() - 0.4);
    await tick(30_000);
    assert.equal(host.loads, 1, "not before the host's wait has ended");
    await tick(1);
    assert.equal(host.loads, 2);
    assert.deepEqual(reads.unread(), ["general", "news"]);
});

test("the first load waits a whole millisecond for a fraction of one", async t => {
    const tick = clock(t), host = createHost(), waits = [];
    const reads = device(t, host, undefined, { load: async () =>
        ++host.loads === 1 ? { retryAfterMs: 30_000.4 } : host.state() });
    const { setTimeout } = globalThis;
    t.after(() => { globalThis.setTimeout = setTimeout; });
    // As in a browser, the fraction is dropped.
    globalThis.setTimeout = (run, ms) => {
        waits.push(ms);
        return setTimeout(run, Math.trunc(ms));
    };
    reads.start();
    await tick(0);
    assert.deepEqual(waits, [30_001]);
    await tick(30_001);
    assert.equal(host.loads, 2);
});
