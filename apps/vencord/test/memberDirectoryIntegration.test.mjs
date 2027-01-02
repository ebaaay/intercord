import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { native, address, origin, id, base, first, alice, bob, aliceVisit, bobVisit, fixture } from "./desktopFixture.mjs";

const room = [address, origin, id, "general"];
const channels = base + "/channels";
const messages = "/v1/channels/general/messages";
const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { createChat } = await import("../plugin/chat.ts");
hooks.deregister();
// Its resolver hooks must not overlap with the fixture's.
const { createRuntime } = await import("./componentRuntime.mjs");

async function enter(event, visit, member, resume = false) {
    const check = async state => {
        for (let i = 0; i < 40; i++) {
            await setImmediate();
            const current = await native.status(event, visit);
            if (current.state !== "pending") return assert.deepEqual(current, { state, memberId: member });
        }
        assert.fail("Still waiting for membership");
    };
    assert.deepEqual(await native.observe(event, visit, member === alice ? "101" : "102", address), first);
    assert.deepEqual(await native.signIn(event, visit, origin, id), { state: "pending" });
    if (!resume) {
        await check("inactive");
        assert.deepEqual(await native.join(event, visit, origin, id), { state: "pending" });
    }
    await check("active");
    assert.equal((await native.community(event, address, visit)).memberId, member);
}

// The fixture serializes the actual response before yielding. Only its
// delivery is delayed. No timers, sockets, driver changes or synthetic cache.
async function hold(options, path, start) {
    const ready = Promise.withResolvers();
    Object.defineProperty(options, "release", { configurable: true, set: ready.resolve });
    options.delay = path;
    const result = start();
    const release = await Promise.race([ready.promise, result.then(() => assert.fail("Missing pending response"))]);
    delete options.delay;
    delete options.release;
    return () => {
        release();
        return result;
    };
}

async function setup(t) {
    const options = {};
    const state = fixture(t, options);
    const a = { sender: new EventEmitter() }, b = { sender: new EventEmitter() };
    t.after(() => {
        a.sender.emit("destroyed");
        b.sender.emit("destroyed");
    });
    await enter(a, aliceVisit, alice);
    return {
        ...state, a, b, options,
        directory: () => native.community(a, address, aliceVisit),
        history: () => native.history(a, ...room, aliceVisit)
    };
}

for (const present of [true, false]) {
    test("an unknown author is judged by the winning roster, not a delayed " + (present ? "omission" : "inclusion"), async t => {
        const { a, b, options, members, requests, directory, history } = await setup(t);
        const one = await native.send(a, ...room, "Hello", "same", undefined, undefined, aliceVisit);
        await enter(b, bobVisit, bob);
        const two = await native.send(b, ...room, "Hi", "same", undefined, undefined, bobVisit);
        assert.deepEqual([one.authorId, two.authorId], [alice, bob]);
        if (present) members.delete(bob);
        const finish = await hold(options, channels, history);
        if (present) members.add(bob);
        else members.delete(bob);
        assert.equal((await directory()).members.some(m => m.id === bob), present);
        const before = requests.length;
        if (present) assert.deepEqual(await finish(), [one, two]);
        else await assert.rejects(finish(), /Unknown message author/);
        assert.equal(requests.length, before, "never replay the read or write to settle an old refresh");
        members.add(bob);
        assert.deepEqual(await history(), [one, two]);
        assert.equal(requests.filter(r => r.path === messages && r.method === "POST").length, 2);
        assert.ok(requests.filter(r => r.path === messages || r.path === channels).every(r => r.auth));
    });
}

test("a delayed member directory returns the accepted roster; an in-flight page cannot use a retired author", async t => {
    const { b, options, members, history, directory } = await setup(t);
    const old = await hold(options, channels, directory);
    await enter(b, bobVisit, bob);
    const actual = await directory();
    assert.deepEqual(actual.members.map(m => m.id), [alice, bob]);
    assert.deepEqual(await old(), actual);
    await native.send(b, ...room, "Hi", "post", undefined, undefined, bobVisit);
    const pending = await hold(options, messages, history);
    members.delete(bob);
    await directory();
    await assert.rejects(pending(), /Unknown message author/);
});

test("an older pin mismatch cannot retire a newer verification; a current mismatch stops the session", async t => {
    const { a, metadata, options, requests, directory } = await setup(t);
    const { membership } = metadata;
    delete metadata.membership;
    const delayed = await hold(options, base, directory);
    metadata.membership = membership;
    await directory();
    const before = requests.length;
    await assert.rejects(delayed(), /Membership changed/);
    assert.deepEqual(await native.status(a, aliceVisit), { state: "active", memberId: alice });
    delete metadata.membership;
    await assert.rejects(directory(), /Membership changed/);
    assert.equal((await native.status(a, aliceVisit)).state, "disconnected");
    assert.ok(!requests.slice(before).some(r => r.auth));
});

const branding = { version: 1, description: "New description" };
const edits = [
    ["name", { name: "Renamed Games" }],
    ["join policy", { membership: { version: 1, direct: false } }],
    ["description", { branding }]
];

for (const [label, edit] of edits) {
    test("a changed " + label + " is shown and keeps the session, reads and posts", async t => {
        const { a, metadata, options, requests, directory, history } = await setup(t);
        const post = text => native.send(a, ...room, text, text, undefined, undefined, aliceVisit);
        const sent = [await post("before")];
        const logins = () => requests.filter(r => /native|membership/.test(r.path)).length;
        const before = logins();
        Object.assign(metadata, edit);

        // The view must stay usable while the refresh that notices the edit is pending.
        const finish = await hold(options, channels, directory);
        sent.push(await post("during"));
        assert.deepEqual(await history(), sent);
        for (const current of [await finish(), await directory()]) {
            for (const [key, value] of Object.entries(edit)) assert.deepEqual(current[key], value);
            assert.equal(current.memberId, alice);
        }
        sent.push(await post("after"));
        assert.deepEqual(await history(), sent);
        assert.deepEqual(await native.status(a, aliceVisit), { state: "active", memberId: alice });
        assert.equal(logins(), before, "no new sign-in or admission");
    });
}

for (const [label, change] of [
    ["origin", ({ discovery }) => { discovery.origin = "https://other.test"; }],
    ["community ID", ({ discovery }) => { discovery.communities.retro = "other"; }],
    ["metadata ID", ({ metadata }) => { metadata.id = "other"; }],
    ["issuer", ({ metadata }) => { metadata.membership.issuer = "https://id.other.test"; }],
    ["sign-in service", ({ metadata }) => { metadata.signIn = { version: 1, issuer: "https://id.other.test" }; }],
    ["membership version", ({ metadata }) => { metadata.membership.version = 2; }],
    ["missing membership", ({ metadata }) => { delete metadata.membership; }],
    ["empty name", ({ metadata }) => { metadata.name = " "; }],
    ["oversized name", ({ metadata }) => { metadata.name = "x".repeat(101); }],
    ["name with a direction override", ({ metadata }) => { metadata.name = "Retro \u202eGames"; }],
    ["name with a control character", ({ metadata }) => { metadata.name = "Retro\nGames"; }],
    ["name that is not text", ({ metadata }) => { metadata.name = { text: "Retro" }; }]
]) {
    test("a changed host ends the session before any authorized request: " + label, async t => {
        const state = await setup(t);
        const before = state.requests.length;
        // A valid rename in the same response must not excuse the other change.
        state.metadata.name = "Renamed Games";
        change(state);
        await assert.rejects(state.directory());
        assert.deepEqual(await native.status(state.a, aliceVisit), { state: "disconnected" });
        await assert.rejects(state.history(), /No member session/);
        await assert.rejects(native.send(state.a, ...room, "late", "late", undefined, undefined, aliceVisit), /No member session/);
        assert.ok(!state.requests.slice(before).some(r => r.auth));
    });
}

test("the open view shows a new name, and never an invalid one", async t => {
    const { a, metadata, directory } = await setup(t);
    const notices = [], shown = [], ended = [];
    const notice = () => new Promise(resolve => notices.push(resolve));
    const ui = createRuntime();
    const { Session } = ui.load("Community.tsx", "Session", {
        api: {
            community: directory,
            history: (...args) => native.history(a, ...args)
        },
        directoryLive: { watchDirectory: notice, nextDirectoryUpdate: notice, unwatchDirectory() {} },
        GuildSidebar: ({ name }) => { shown.push(name); return null; },
        ChannelView: ({ header }) => header
    });
    const session = { visit: aliceVisit, memberId: alice, id, origin, domain: first.domain, check() {}, renamed() {}, disconnect: () => ended.push("disconnected") };
    ui.render(Session, { reads: new Map(), address, accountId: "101", session, sidebar: {} });
    await ui.settle();
    assert.equal(shown.at(-1), first.name);

    metadata.name = "Renamed Games";
    notices.pop()("refresh");
    await ui.settle();
    assert.equal(shown.at(-1), "Renamed Games");
    assert.deepEqual(ended, []);
    assert.equal((await native.status(a, aliceVisit)).state, "active");

    metadata.name = "x".repeat(101);
    notices.pop()("refresh");
    await ui.settle();
    assert.deepEqual([...new Set(shown)].filter(name => name !== address), [first.name, "Renamed Games"]);
});

test("each change is read once, over one live socket", async () => {
    const reads = { directory: 0, ownership: 0, sockets: 0 };
    let name = "Retro Games", closed = 0;
    const notices = [];
    const notice = () => new Promise(resolve => notices.push(resolve));
    const ui = createRuntime();
    const { Session } = ui.load("Community.tsx", "Session", {
        api: {
            community: async () => {
                reads.directory++;
                return {
                    id, origin, name, domain: first.domain, memberId: alice, ownerId: alice, membership: { version: 1, direct: true },
                    channels: [{ id: "general", name: "general", category: "Text", topic: "", type: "text" }],
                    members: [{ id: alice, name: "Member", role: "Members", color: "#C0C5CE" }]
                };
            },
            history: async () => []
        },
        directoryLive: {
            watchDirectory() { reads.sockets++; return notice(); }, nextDirectoryUpdate: notice, unwatchDirectory() { closed++; }
        },
        Conversation: () => null
    });
    const ownership = async () => { reads.ownership++; return { owner: alice, revision: 0, targets: [] }; };
    ui.render(Session, { reads: new Map(), address, accountId: "101", sidebar: {}, session: {
        visit: aliceVisit, memberId: alice, id, origin, domain: first.domain, check() {}, renamed() {}, disconnect: assert.fail, ownership
    } });
    await ui.settle();
    assert.deepEqual(reads, { directory: 1, ownership: 1, sockets: 1 });
    for (let n = 1; n <= 20; n++) {
        name = "Name " + n;
        notices.pop()("refresh");
        await ui.settle();
        assert.deepEqual(reads, { directory: 1 + n, ownership: 1 + n, sockets: 1 });
    }
    assert.equal(closed, 0);
});

test("after a notice, the lists of emoji, stickers and questions wait for the directory", async () => {
    const asked = [], notices = [], directories = [], guildId = "900000000000000001";
    const notice = () => new Promise(resolve => notices.push(resolve));
    const directory = {
        id, origin, name: first.name, domain: first.domain, memberId: alice, ownerId: alice, membership: { version: 1, direct: true },
        channels: [{ id: "general", name: "general", category: "Text", topic: "", type: "text" }],
        members: [{ id: alice, name: "Member", role: "Members", color: "#C0C5CE" }],
        expressions: { guildId, emoji: true, stickers: true }, onboarding: { guildId }
    };
    const ui = createRuntime();
    const { Session } = ui.load("Community.tsx", "Session", {
        api: {
            community() {
                asked.push("directory");
                const read = Promise.withResolvers();
                directories.push(read);
                return read.promise;
            },
            history: async () => []
        },
        directoryLive: { watchDirectory: notice, nextDirectoryUpdate: notice, unwatchDirectory() {} },
        Conversation: () => null
    });
    const answer = async act => {
        act(directories.shift());
        await ui.settle();
    };
    ui.render(Session, { reads: new Map(), address, accountId: "101", sidebar: {}, session: {
        visit: aliceVisit, memberId: alice, id, origin, domain: first.domain, check() {}, renamed() {}, disconnect: assert.fail,
        ownership: async () => ({ owner: alice, revision: 0, targets: [] }),
        async expressions({ action }) {
            asked.push(action);
            return action === "list" ? { state: "list", emojis: [] } : { state: "stickers", stickers: [] };
        },
        expressionPicture: async () => undefined,
        async onboarding({ action }) {
            asked.push("onboarding " + action);
            return { state: "unclear" };
        }
    } });
    await ui.settle();
    await answer(read => read.resolve(directory));
    const lists = ["list", "onboarding read", "stickers"];
    // The lists are as new as the notice also when the directory could not be read.
    for (const act of [read => read.resolve({ ...directory, name: "New name" }), read => read.reject(new Error("unavailable"))]) {
        asked.length = 0;
        notices.pop()("refresh");
        await ui.settle();
        assert.deepEqual(asked, ["directory"], "nothing may compete with the directory");
        await answer(act);
        assert.deepEqual(asked.slice(1).sort(), lists, "each list once");
    }
});

// The view of a member with a live socket and a clock that the test moves.
function liveView(live, { owner = () => alice, ownership } = {}) {
    const timers = new Map(), reads = { directory: 0 };
    let minute;
    let next = 0;
    const ui = createRuntime({ globals: {
        setInterval: (call, wait) => { if (wait === 60_000) minute = call; },
        setTimeout: (call, wait) => { timers.set(++next, { call, wait }); return next; },
        clearTimeout: timer => timers.delete(timer)
    } });
    const { Session } = ui.load("Community.tsx", "Session", {
        api: {
            community: async () => {
                reads.directory++;
                return {
                    id, origin, name: first.name, domain: first.domain, memberId: alice, ownerId: owner(),
                    membership: { version: 1, direct: true },
                    channels: [{ id: "general", name: "general", category: "Text", topic: "", type: "text" }],
                    members: [{ id: alice, name: "Member", role: "Members", color: "#C0C5CE" }]
                };
            },
            history: async () => []
        },
        directoryLive: live,
        Conversation: () => null
    });
    const ended = [];
    const session = {
        visit: aliceVisit, memberId: alice, id, origin, domain: first.domain, check() {}, disconnect: () => ended.push(true), ownership, renamed() {}
    };
    const show = visit => ui.render(Session, { reads: new Map(), address, accountId: "101", sidebar: {}, session: visit });
    show(session);
    return {
        ui, reads, ended, timers, leave: () => ui.render(() => null, {}),
        poll: () => minute(),
        // Ends the one wait that is running, and says how long it was.
        async pass() {
            assert.equal(timers.size, 1);
            const [[timer, { call, wait }]] = timers;
            timers.delete(timer);
            call();
            await ui.settle();
            return wait;
        }
    };
}

test("a live watch that ends is opened again after a pause", async () => {
    const answers = [], opened = [], closed = [];
    const answer = () => {
        const next = answers.shift();
        if (next instanceof Error) throw next;
        return next === undefined ? new Promise(() => {}) : Promise.resolve(next);
    };
    const live = {
        watchDirectory(key, ...rest) { opened.push(rest); return answer(); },
        async nextDirectoryUpdate() { return answer(); },
        unwatchDirectory: key => closed.push(key)
    };
    answers.push("closed");
    const view = liveView(live);
    await view.ui.settle();
    assert.equal(opened.length, 1);
    const { directory } = view.reads;

    // The new watch says so at once, and the change that was missed is read.
    answers.push("refresh", "closed");
    assert.equal(await view.pass(), 2000);
    assert.deepEqual(opened, [[aliceVisit, origin, id], [aliceVisit, origin, id]]);
    assert.equal(view.reads.directory, directory + 1);
    // Failures wait longer each time, up to a minute.
    const waits = [];
    for (let n = 0; n < 7; n++) {
        answers.push(n % 2 ? "closed" : new Error("No live route"));
        waits.push(await view.pass());
    }
    assert.deepEqual(waits, [2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000]);
    // One notice, and the next pause is short again.
    answers.push("idle", new Error("Asleep"));
    await view.pass();
    assert.equal(await view.pass(), 2000);
    assert.equal(view.timers.size, 0);
    assert.deepEqual(view.ended, []);
});

test("a live watch stays closed after a revoked session and after leaving", async () => {
    const live = answer => ({ watchDirectory: async () => answer, nextDirectoryUpdate: async () => answer, unwatchDirectory() {} });
    const revoked = liveView(live("revoked"));
    await revoked.ui.settle();
    assert.deepEqual(revoked.ended, [true]);
    assert.equal(revoked.timers.size, 0);

    const left = liveView(live("closed"));
    await left.ui.settle();
    assert.equal(left.timers.size, 1);
    left.leave();
    await left.ui.settle();
    assert.equal(left.timers.size, 0);
});

test("without a live socket, a directory with another owner reads the ownership", async () => {
    let owner = alice, asked = 0;
    const ownership = async () => { asked++; return { owner, revision: 0, targets: [] }; };
    const view = liveView(undefined, { owner: () => owner, ownership });
    await view.ui.settle();
    assert.equal(asked, 1);
    view.poll();
    await view.ui.settle();
    assert.deepEqual([view.reads.directory, asked], [2, 1]);
    owner = bob;
    view.poll();
    await view.ui.settle();
    assert.deepEqual([view.reads.directory, asked], [3, 2]);
});

test("an expired directory is reloaded after an edit, but not from another community", async t => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const discovery = { version: 1, default: "retro", communities: { retro: id }, origin };
    const metadata = { id, name: first.name, membership: { version: 1, direct: true } };
    const invalidated = [];
    const chat = createChat(() => ({
        canSend: true,
        member: { domain: first.domain, origin, id, memberId: alice, current: () => true, trusts: () => true, invalidate: () => invalidated.push(true) },
        async request(_host, path) {
            if (path === "/.well-known/communities") return structuredClone(discovery);
            if (path === messages) return [];
            if (path !== channels) return structuredClone(metadata);
            return {
                channels: [{ id: "general", name: "general", category: "Text", topic: "", type: "text" }],
                members: [{ id: alice, name: "Member " + alice.slice(2, 10), role: "Members", color: "#C0C5CE" }]
            };
        }
    }));
    await chat.community(address);
    Object.assign(metadata, { name: "Renamed Games", branding, membership: { version: 1, direct: false } });
    now += 5 * 60_000;
    assert.deepEqual(await chat.history(...room), []);
    assert.deepEqual(invalidated, []);
    discovery.communities.retro = metadata.id = "other";
    now += 5 * 60_000;
    await assert.rejects(chat.history(...room), /Membership changed/);
    assert.deepEqual(invalidated, [true]);
});

test("a changed origin ends the visit, in a fresh directory and in an expired one", async t => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    for (const expired of [false, true]) {
        const discovery = { version: 1, default: "retro", communities: { retro: id }, origin };
        const invalidated = [], asked = [];
        const chat = createChat(() => ({
            canSend: true,
            member: { domain: first.domain, origin, id, memberId: alice, trusts: () => true, current: () => true, invalidate: () => invalidated.push(true) },
            async request(host, path) {
                asked.push(host + path);
                if (path === "/.well-known/communities") return structuredClone(discovery);
                if (path === messages) return [];
                if (path !== channels) return { id, name: first.name, membership: { version: 1, direct: true } };
                return {
                    channels: [{ id: "general", name: "general", category: "Text", topic: "", type: "text" }],
                    members: [{ id: alice, name: "Member " + alice.slice(2, 10), role: "Members", color: "#C0C5CE" }]
                };
            }
        }));
        await chat.community(address);
        discovery.origin = "https://other.test";
        asked.length = 0;
        if (expired) now += 5 * 60_000;
        await assert.rejects(expired ? chat.history(...room) : chat.community(address), /Membership changed/);
        assert.deepEqual(invalidated, [true]);
        assert.deepEqual(asked, [first.domain + "/.well-known/communities", "other.test" + base]);
    }
});

test("a guest view closes when nothing but the membership requirement appears", async () => {
    let metadata = { id, name: first.name };
    const chat = createChat(() => ({
        canSend: true,
        async request(_host, path) {
            if (path === "/.well-known/communities") return { version: 1, default: "retro", communities: { retro: id }, origin };
            if (path === messages) return [];
            if (path !== channels) return metadata;
            return {
                channels: [{ id: "general", name: "general", category: "Text", topic: "", type: "text" }],
                members: [{ id: "guest", name: "Guest", role: "Members", color: "#C0C5CE" }]
            };
        }
    }));
    await chat.community(address);
    assert.deepEqual(await chat.history(...room), []);
    metadata = { ...metadata, membership: { version: 1, direct: true } };
    await chat.discover(address);
    await assert.rejects(chat.history(...room), /Unverified community/);
});

test("an unknown voice capability means no voice and keeps the member signed in", async () => {
    const known = { version: 1, transport: "sfu", encryption: "dtls-srtp", audioOnly: true };
    for (const [voiceChat, expected] of [
        [known, known],
        [{ ...known, version: 2, audioOnly: false }, undefined],
        [{ ...known, video: true }, undefined],
        [null, undefined],
    ]) {
        const invalidated = [];
        const chat = createChat(() => ({
            canSend: true,
            member: { domain: first.domain, origin, id, memberId: alice, current: () => true, trusts: () => true, invalidate: () => invalidated.push(true) },
            async request(_host, path) {
                if (path === "/.well-known/communities") return { version: 1, default: "retro", communities: { retro: id }, origin };
                if (path !== channels) return { id, name: first.name, membership: { version: 1, direct: true }, voiceChat };
                return {
                    channels: [{ id: "general", name: "general", category: "Text", topic: "", type: "text" }],
                    members: [{ id: alice, name: "Member " + alice.slice(2, 10), role: "Members", color: "#C0C5CE" }]
                };
            }
        }));
        assert.deepEqual((await chat.community(address)).voiceChat, expected);
        assert.deepEqual(invalidated, []);
    }
});

test("a branding update replaces the cached directory metadata", async t => {
    const { metadata, directory } = await setup(t);
    assert.equal((await directory()).branding.description, "A community for classic games, hardware and high scores.");
    metadata.branding.description = "A refreshed community description.";
    assert.equal((await directory()).branding.description, "A refreshed community description.");
});

test("a missing member in a losing directory fails only that read; the current loss disconnects", async t => {
    const { a, members, options, directory, history } = await setup(t);
    members.delete(alice);
    const stale = await hold(options, channels, directory);
    members.add(alice);
    await directory();
    await assert.rejects(stale(), /Invalid member directory/);
    assert.deepEqual(await history(), []);
    members.delete(alice);
    await assert.rejects(directory(), /Invalid member directory/);
    assert.equal((await native.status(a, aliceVisit)).state, "disconnected");
    await assert.rejects(history(), /No member session/);
});

test("an expired grant cannot settle a delayed roster; the other visit remains usable", async t => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const { a, b, options, history, requests } = await setup(t);
    now += 30_000;
    await enter(b, bobVisit, bob);
    const sent = await native.send(b, ...room, "Hi", "sent", undefined, undefined, bobVisit);
    const finish = await hold(options, channels, history);
    const before = requests.length;
    now += 30_001;
    await assert.rejects(finish());
    assert.equal((await native.status(a, aliceVisit)).state, "expired");
    await assert.rejects(history(), /No member session/);
    assert.equal(requests.length, before);
    assert.deepEqual(await native.history(b, ...room, bobVisit), [sent]);
});

test("switching accounts and returning cannot settle an old history refresh in the new visit", async t => {
    const { a, b, options, requests, history } = await setup(t);
    await enter(b, bobVisit, bob);
    const sent = await native.send(b, ...room, "Hi", "sent", undefined, undefined, bobVisit);
    const finish = await hold(options, channels, history);
    assert.deepEqual(await native.observe(a, bobVisit, "102", address), first);
    // Even a new pairing with identical account, sender, visit ID and pin
    // must not inherit the earlier controller's in-flight result.
    await enter(a, aliceVisit, alice, true);
    const before = requests.length;
    await assert.rejects(finish());
    assert.equal(requests.length, before);
    await assert.rejects(native.history(a, ...room, bobVisit), /No member session/);
    assert.deepEqual(await history(), [sent]);
    assert.deepEqual(await native.history(b, ...room, bobVisit), [sent]);
});

test("an equivalent public refresh preserves same-room reply attribution, history and live until membership is required", async () => {
    const channel = { id: "general", discordId: "100", name: "general", category: "Text", topic: "", type: "text" };
    const guest = { id: "guest", discordId: "200", name: "Guest", role: "Guest", color: "#123456" };
    const owner = { ...guest, id: "owner", discordId: "201", name: "Owner" };
    const row = (author, local, wire, content) => ({
        id: wire, intercord_id: local, content, channel_id: channel.discordId, type: 0,
        author: { id: author.discordId, username: author.id, global_name: author.name, discriminator: "0", avatar: null },
        flags: 0, mentions: [], mention_roles: [], attachments: [], embeds: [], mention_everyone: false,
        timestamp: "2026-01-01T00:00:00Z", edited_timestamp: null
    });
    const parent = row(owner, "parent", "501", "Hello");
    const reply = {
        ...row(guest, "reply", "502", "Hi"), type: 19,
        message_reference: { channel_id: channel.discordId, message_id: parent.id, intercord_id: parent.intercord_id }
    };
    const page = [parent], started = Promise.withResolvers(), ack = Promise.withResolvers();
    let metadata = { id, name: first.name, messageActions: { version: 1 }, liveDelivery: { version: 1 } };
    const chat = createChat(() => ({
        canSend: true,
        async request(host, path, limit, write) {
            assert.equal(host, first.domain);
            if (path === "/.well-known/communities") return { version: 1, default: id, communities: { [id]: id }, origin };
            if (path === base) return metadata;
            if (path === channels) return { channels: [channel], members: [owner, guest] };
            if (!write && path === "/api/v10/channels/100/messages?limit=50") return page;
            assert.equal(path, "/api/v10/channels/100/messages");
            started.resolve(write.body.message_reference);
            return ack.promise;
        }
    }));
    await chat.community(address);
    const [target] = await chat.history(...room);
    const pending = chat.send(...room, "Hi", "nonce", target.id, target.discordId);
    assert.deepEqual(await started.promise, { channel_id: channel.discordId, message_id: parent.id });
    await chat.community(address);
    page.unshift(reply);
    ack.resolve(reply);
    const saved = await pending;
    assert.equal(saved.replyTo, target.id);
    assert.equal(saved.authorId, guest.id);
    assert.deepEqual(await chat.history(...room), [target, saved]);
    assert.deepEqual(chat.liveTarget(...room), { host: first.domain, path: "/v1/channels/general/live" });
    metadata = { id, name: first.name, membership: { version: 1, direct: true } };
    await chat.discover(address);
    assert.throws(() => chat.liveTarget(...room), /Unverified live channel/);
    await assert.rejects(chat.history(...room), /Unverified community/);
    await assert.rejects(chat.community(address), /Membership required/);
});
