import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { address, alice, aliceVisit, base, bobVisit, carolVisit, first, fixture, id, native, origin } from "./desktopFixture.mjs";
import { dropDrafts, keepDrafts, keptDrafts } from "../plugin/draftStore.ts";

const { state: _ready, ...destination } = first;
const active = { state: "active", memberId: alice };
const pageEnds = ["destroyed", "did-navigate", "render-process-gone"];

async function settle(event, visit) {
    for (let i = 0; i < 60; i++) {
        await setImmediate();
        const status = await native.status(event, visit);
        if (status.state !== "pending") return status;
    }
    assert.fail("still pending");
}

async function joined(t, options) {
    const host = fixture(t, options);
    const event = { sender: new EventEmitter() };
    assert.deepEqual(await native.observe(event, aliceVisit, "101", address), first);
    await native.signIn(event, aliceVisit, origin, id);
    await settle(event, aliceVisit);
    await native.join(event, aliceVisit, origin, id);
    assert.deepEqual(await settle(event, aliceVisit), active);
    const [bearer] = host.sessions.keys();
    const from = host.requests.length;
    return {
        ...host, event, bearer,
        since: () => host.requests.slice(from),
        ended: () => host.requests.filter(r => r.method === "DELETE" && r.path === base + "/membership/session" && r.auth === bearer).length,
        again: (visit = bobVisit, account = "101") => native.observe(event, visit, account, address)
    };
}

test("leaving the view keeps the member signed in, and coming back needs no sign-in", async t => {
    const s = await joined(t);
    await native.hide(s.event, aliceVisit);
    // The old visit is over. Only a new one can use the session.
    assert.deepEqual(await native.status(s.event, aliceVisit), { state: "disconnected" });
    await assert.rejects(native.community(s.event, address, aliceVisit));

    for (const visit of [bobVisit, carolVisit]) {
        assert.deepEqual(await s.again(visit), { state: "active", memberId: alice, ...destination });
        assert.equal((await native.community(s.event, address, visit)).memberId, alice);
        assert.deepEqual(await native.signIn(s.event, visit, origin, id), { state: "failed" });
        await native.hide(s.event, visit);
    }
    assert.ok(!s.since().some(r => r.path.startsWith("/v1/native/") || r.path.includes("/membership")));
    assert.ok(s.since().filter(r => r.auth).every(r => r.auth === s.bearer));
    // One set of listeners at most, however often the person comes back.
    for (const name of pageEnds) assert.equal(s.event.sender.listenerCount(name), 1);
});

for (const [label, end] of [
    ["closing the visit instead of leaving it", async s => { await s.again(); await native.close(s.event, bobVisit); }],
    ["closing the window", s => s.event.sender.emit("destroyed")],
    ["reloading the page", s => s.event.sender.emit("did-navigate")],
    ["a crashed page", s => s.event.sender.emit("render-process-gone")],
    ["switching the Discord account", s => native.account(s.event, "102")],
    ["logging out of Discord", s => native.account(s.event)],
    ["opening a community with another account", s => s.again(bobVisit, "102")],
    ["removing the community from the sidebar", s => native.forget(s.event, address)],
    ["a community that now trusts another sign-in service", s => {
        s.metadata.signIn = { version: 1, issuer: "https://signin.example" };
        return s.again();
    }]
]) {
    test(label + " ends a kept session here and at the host, once", async t => {
        const s = await joined(t);
        await native.hide(s.event, aliceVisit);
        assert.equal(s.ended(), 0);
        await end(s);
        await setImmediate();
        assert.equal(s.ended(), 1);
        assert.equal(s.sessions.size, 0);
        delete s.metadata.signIn;
        assert.equal((await s.again(carolVisit)).state, "ready", "the person has to sign in again");
        await native.close(s.event, carolVisit);
        s.event.sender.emit("destroyed");
        await setImmediate();
        assert.equal(s.ended(), 1);
        for (const name of pageEnds) assert.equal(s.event.sender.listenerCount(name), 0);
    });
}

test("the same account and other communities do not end a kept session", async t => {
    const s = await joined(t);
    await native.hide(s.event, aliceVisit);
    await native.account(s.event, "101");
    await native.forget(s.event, "other.example/retro");
    assert.equal((await native.observe(s.event, bobVisit, "101", "other.example")).state, "failed");
    assert.equal(s.ended(), 0);
    assert.equal((await s.again(carolVisit)).state, "active");
});

test("another window cannot use a kept session", async t => {
    const s = await joined(t);
    await native.hide(s.event, aliceVisit);
    const other = { sender: new EventEmitter() };
    assert.deepEqual(await native.observe(other, bobVisit, "101", address), first);
    await native.account(other, "102");
    other.sender.emit("destroyed");
    assert.equal(s.ended(), 0);
    assert.equal((await s.again(carolVisit)).state, "active");
});

test("a session that ended while it was kept is not offered again", async t => {
    let wall = Date.now();
    t.mock.method(Date, "now", () => wall);
    const s = await joined(t);
    await native.hide(s.event, aliceVisit);
    wall += 60_000;
    assert.equal((await s.again()).state, "ready");
    // Nothing is left to end at the host.
    await native.close(s.event, bobVisit);
    assert.equal(s.ended(), 0);
});

test("the host can end a kept session, and the next request shows it", async t => {
    const s = await joined(t);
    await native.hide(s.event, aliceVisit);
    s.sessions.clear();
    assert.equal((await s.again()).state, "active");
    await assert.rejects(native.community(s.event, address, bobVisit));
    assert.deepEqual(await native.status(s.event, bobVisit), { state: "disconnected" });
    await native.hide(s.event, bobVisit);
    assert.equal((await s.again(carolVisit)).state, "ready");
});

test("only a working session is kept: leaving during sign-in cancels it", async t => {
    let pairing = false;
    const { attempts, requests } = fixture(t, { pair: () => { pairing = true; return new Promise(() => {}); } });
    const event = { sender: new EventEmitter() };
    await native.observe(event, aliceVisit, "101", address);
    await native.signIn(event, aliceVisit, origin, id);
    while (!pairing) await setImmediate();
    assert.equal(attempts.size, 1);
    await native.hide(event, aliceVisit);
    for (let i = 0; i < 5; i++) await setImmediate();
    assert.equal(attempts.size, 0);
    assert.ok(requests.some(r => r.path.endsWith("/cancel")));
    assert.equal((await native.observe(event, bobVisit, "101", address)).state, "ready");
    await native.close(event, bobVisit);
});

test("the list of signed-in communities has open and kept ones, for this window only, without credentials", async t => {
    const s = await joined(t);
    const row = { address, memberId: alice, name: destination.name, id, origin };
    assert.deepEqual(await native.signedIn(s.event), [row]);
    await native.hide(s.event, aliceVisit);
    assert.deepEqual(await native.signedIn(s.event), [row]);
    assert.deepEqual(await native.signedIn({ sender: new EventEmitter() }), []);
    await native.forget(s.event, address);
    assert.deepEqual(await native.signedIn(s.event), []);
    assert.equal(s.ended(), 1);
});

test("signing out and leaving tell the host once and keep nothing", async t => {
    for (const [action, path] of [["signOut", "/membership/session"], ["leave", "/membership"]]) {
        await t.test(action, async t => {
            const s = await joined(t);
            assert.equal(await native[action](s.event, aliceVisit), true);
            await native.hide(s.event, aliceVisit);
            assert.deepEqual(s.requests.filter(r => r.method === "DELETE").map(r => r.path), [base + path]);
            assert.equal((await s.again()).state, "ready");
            await native.close(s.event, bobVisit);
        });
    }
});

test("only valid values reach these calls", async () => {
    const event = { sender: new EventEmitter() };
    for (const bad of [null, 1, {}]) await assert.rejects(native.account(event, bad), /Invalid account/);
    for (const bad of [undefined, null, 1, {}]) await assert.rejects(native.forget(event, bad), /Invalid address/);
});

const place = { accountId: "101", address: "games.example/retro", origin: "https://games.example", id: "retro" };
const draft = (text, more) => new Map([["general:", { text, ...more }]]);

test("unsent text is kept per account, host and community, without files or reply targets", t => {
    t.after(() => dropDrafts(() => true));
    const file = [{ file: {}, nonce: "n" }];
    for (const [stored, expected] of [
        [{ text: "hello" }, { text: "hello" }],
        [{ text: "hello", plain: true, reply: { id: "m-1" }, failedNonce: "a" }, { text: "hello" }],
        [{ text: "hello", attachments: file, failedNonce: "a" }, { text: "hello" }],
        // The same text with the same nonce cannot be posted twice.
        [{ text: "hello", failedNonce: "a" }, { text: "hello", failedNonce: "a" }],
        [{ text: "hello", sending: { nonce: "b" }, failedNonce: "a" }, { text: "hello", failedNonce: "b" }]
    ]) {
        keepDrafts(place, new Map([["general:", stored]]));
        assert.deepEqual([...keptDrafts(place)], [["general:", expected]]);
    }
    for (const other of [{ accountId: "102" }, { origin: "https://other.example" }, { id: "other" }]) {
        assert.equal(keptDrafts({ ...place, ...other }).size, 0);
    }
    // Sent or cleared text is not brought back.
    keepDrafts(place, draft(""));
    assert.equal(keptDrafts(place).size, 0);
});

test("dropping drafts removes only what it names", t => {
    t.after(() => dropDrafts(() => true));
    const other = { ...place, accountId: "102" };
    keepDrafts(place, draft("mine"));
    keepDrafts(other, draft("theirs"));
    dropDrafts(({ accountId }) => accountId !== "102");
    assert.equal(keptDrafts(place).size, 0);
    assert.equal(keptDrafts(other).get("general:").text, "theirs");
    // A caller cannot change what is kept.
    keptDrafts(other).clear();
    assert.equal(keptDrafts(other).size, 1);
});

test("a kept session can still manage invites, for its new visit only", async t => {
    const code = "c".repeat(42) + "A", asked = [];
    const host = await joined(t, { invites: request => {
        asked.push(request);
        const { max_age: age, max_uses: uses } = request.body;
        return [200, { invite: { id: "inv-" + "1".repeat(32), inviter: alice, created: 1, expires: 1 + age, remaining: uses, max_uses: uses }, code, retry: false }];
    } });
    host.metadata.invites = { version: 1 };
    await native.hide(host.event, aliceVisit);
    assert.deepEqual(await host.again(), { ...destination, ...active, invites: true });
    await assert.rejects(native.createInvite(host.event, aliceVisit, 3600, 1, "r"), /No member session/);
    const made = await native.createInvite(host.event, bobVisit, 3600, 1, "r");
    assert.deepEqual([made.state, made.code, asked.length], ["created", code, 1]);
});
