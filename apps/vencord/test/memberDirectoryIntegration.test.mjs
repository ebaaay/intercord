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
    metadata.membership.direct = false;
    const delayed = await hold(options, base, directory);
    metadata.membership.direct = true;
    await directory();
    const before = requests.length;
    await assert.rejects(delayed(), /Membership changed/);
    assert.deepEqual(await native.status(a, aliceVisit), { state: "active", memberId: alice });
    metadata.membership.direct = false;
    await assert.rejects(directory(), /Membership changed/);
    assert.equal((await native.status(a, aliceVisit)).state, "disconnected");
    assert.ok(!requests.slice(before).some(r => r.auth));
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
