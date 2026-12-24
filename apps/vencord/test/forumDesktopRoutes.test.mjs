import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { native, address, alice, aliceVisit, bobVisit, origin, id, first, base, fixture } from "./desktopFixture.mjs";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { allowedMemberRequest } = await import("../plugin/desktopMembership.ts");
hooks.deregister();

async function waitFor(event, visit, expected) {
    for (let i = 0; i < 40; i++) {
        await setImmediate();
        const result = await native.status(event, visit);
        if (result.state !== "pending") return assert.deepEqual(result, expected);
    }
    assert.fail("still pending");
}

async function signedIn(t, options = {}) {
    const state = fixture(t, options);
    const event = { sender: new EventEmitter() };
    assert.deepEqual(await native.observe(event, aliceVisit, "101", address), first);
    assert.deepEqual(await native.signIn(event, aliceVisit, origin, id), { state: "pending" });
    await waitFor(event, aliceVisit, { state: "inactive", memberId: alice });
    assert.deepEqual(await native.join(event, aliceVisit, origin, id), { state: "pending" });
    await waitFor(event, aliceVisit, { state: "active", memberId: alice });
    await native.community(event, address, aliceVisit);
    return { state, event };
}

const validPost = { nonce: "post-1", title: "New thread", tags: ["bug"], content: "Post body" };
const validReply = { nonce: "reply-1", content: "Reply body" };
const validUpdate = { nonce: "update-1", locked: true };

test("desktop membership forwards forum routes with credentials only after exact validation", async t => {
    const { state, event } = await signedIn(t, { forum: { canModerate: true } });
    const { requests, sessions } = state;
    const directory = await native.community(event, address, aliceVisit);
    const help = directory.channels.find(channel => channel.id === "help");
    assert.equal(help.type, "forum");
    assert.equal(help.canPost, true);
    assert.equal(help.canModerate, true);
    assert.equal("latestMessageId" in help, false);

    const before = requests.length;
    const list = await native.forumList(event, address, origin, id, "help", aliceVisit,
        { tag: "bug", sort: "created", limit: 10 });
    assert.equal(list.threads[0].thread.id, "thread-1");
    assert.equal(list.threads[0].starter.id, "fmsg-1");
    const detail = await native.forumThread(event, address, origin, id, "help", "thread-1", aliceVisit);
    assert.deepEqual(detail.messages.map(message => message.id), ["fmsg-1"]);
    const posted = await native.forumPost(event, address, origin, id, "help", validPost, aliceVisit);
    assert.equal(posted.thread.id, "thread-2");
    assert.equal(posted.thread.authorId, alice);
    assert.equal(posted.starter.content, validPost.content);
    const replied = await native.forumReply(event, address, origin, id, "help", "thread-1", validReply, aliceVisit);
    assert.equal(replied.message.authorId, alice);
    assert.equal(replied.message.content, validReply.content);
    const updated = await native.forumUpdate(event, address, origin, id, "help", "thread-1", validUpdate, aliceVisit);
    assert.equal(updated.thread.locked, true);

    const used = requests.slice(before);
    assert.deepEqual(used.map(({ method, path }) => [method, path]), [
        ["GET", base + "/forums/help/threads?tag=bug&sort=created&limit=10"],
        ["GET", base + "/threads/thread-1"],
        ["POST", base + "/forums/help/threads"],
        ["POST", base + "/threads/thread-1/messages"],
        ["PATCH", base + "/threads/thread-1"]
    ]);
    assert.ok(used.every(({ auth }) => sessions.get(auth) === alice));
    assert.deepEqual(used[2].body, validPost);
    assert.deepEqual(used[3].body, validReply);
    assert.deepEqual(used[4].body, validUpdate);
});

test("member route guard rejects arbitrary paths, wrong methods, malformed queries and invalid bodies", () => {
    const forumList = base + "/forums/help/threads";
    const forumThread = base + "/threads/thread-1";
    const forumReply = forumThread + "/messages";
    const channelMessages = "/v1/channels/general/messages";
    for (const [method, path, body] of [
        ["GET", base + "/channels", undefined],
        ["GET", channelMessages, undefined],
        ["POST", channelMessages, { nonce: "n", content: "c" }],
        ["GET", forumList, undefined],
        ["GET", forumList + "?tag=bug&sort=latest&limit=50", undefined],
        ["GET", forumList + "?archived=true", undefined],
        ["GET", forumList + "?tag=bug&archived=false", undefined],
        ["GET", forumThread, undefined],
        ["POST", forumList, validPost],
        ["POST", forumReply, validReply],
        ["PATCH", forumThread, validUpdate]
    ]) {
        assert.equal(allowedMemberRequest(id, method, path, body), true, method + " " + path);
    }

    for (const [method, path, body] of [
        ["GET", "/v1/communities/retro/admin", undefined],
        ["POST", "/v1/communities/retro/admin", validPost],
        ["GET", forumList + "/extra", undefined],
        ["GET", forumList + "?unknown=1", undefined],
        ["GET", forumList + "?limit=0", undefined],
        ["GET", forumList + "?limit=51", undefined],
        ["GET", forumList + "?tag=bug&tag=bug", undefined],
        ["GET", forumList + "?tag=bad%20tag", undefined],
        ["GET", forumList + "?archived=yes", undefined],
        ["GET", forumList + "?archived=1", undefined],
        ["GET", forumList + "?archived=", undefined],
        ["GET", forumList + "#fragment", undefined],
        ["GET", forumThread + "?extra=1", undefined],
        ["GET", base + "/threads/thread-0", undefined],
        ["GET", base + "/threads/thread-9223372036854775808", undefined],
        ["GET", base + "/threads/thread-1/extra", undefined],
        ["GET", forumList, validPost],
        ["GET", forumThread, validUpdate],
        ["POST", forumThread, validUpdate],
        ["POST", forumList, { ...validPost, extra: true }],
        ["POST", forumList, { ...validPost, nonce: "" }],
        ["POST", forumReply, { ...validReply, extra: true }],
        ["PATCH", forumList, validUpdate],
        ["PATCH", forumThread, { nonce: "n" }],
        ["PATCH", forumThread, { ...validUpdate, locked: "yes" }],
        ["PATCH", forumThread, { ...validUpdate, extra: true }],
        ["DELETE", forumThread, undefined],
        ["PUT", forumList, validPost],
        ["POST", channelMessages, { nonce: "n", content: "c", replyTo: "m-1" }],
        ["GET", "/v1/channels/general/live", undefined]
    ]) {
        assert.equal(allowedMemberRequest(id, method, path, body), false, method + " " + path);
    }
    assert.equal(allowedMemberRequest("other", "GET", base + "/channels"), false);
    assert.equal(allowedMemberRequest("retro/../x", "GET", base + "/channels"), false);
});

test("invalid forum IPC arguments never consume a credential or touch the network", async t => {
    const { state, event } = await signedIn(t, { forum: { canModerate: true } });
    const { requests } = state;
    const before = requests.length;
    const badVisit = "not-a-visit";
    for (const call of [
        () => native.forumList(event, address, origin, id, "help", badVisit, {}),
        () => native.forumThread(event, address, origin, id, "help", "thread-1", badVisit),
        () => native.forumPost(event, address, origin, id, "help", validPost, badVisit),
        () => native.forumReply(event, address, origin, id, "help", "thread-1", validReply, badVisit),
        () => native.forumUpdate(event, address, origin, id, "help", "thread-1", validUpdate, badVisit),
        () => native.forumList(event, address, origin, id, "help", aliceVisit, { tag: "bad tag" }),
        () => native.forumList(event, address, origin, id, "help", aliceVisit, { limit: 0 }),
        () => native.forumList(event, address, origin, id, "help", aliceVisit, { archived: "true" }),
        () => native.forumList(event, address, origin, id, "help", aliceVisit, { archived: 1 }),
        () => native.forumList(event, address, origin, id, "help", aliceVisit, { extra: true }),
        () => native.forumThread(event, address, origin, id, "help", "thread-0", aliceVisit),
        () => native.forumThread(event, address, origin, id, "help", "thread-9223372036854775808", aliceVisit),
        () => native.forumPost(event, address, origin, id, "help", { ...validPost, extra: true }, aliceVisit),
        () => native.forumReply(event, address, origin, id, "help", "thread-1", { ...validReply, extra: true }, aliceVisit),
        () => native.forumUpdate(event, address, origin, id, "help", "thread-1", { nonce: "n" }, aliceVisit),
        () => native.forumUpdate(event, address, origin, id, "help", "thread-1", { nonce: "n", archived: "yes" }, aliceVisit),
        () => native.forumUpdate(event, address, origin, id, "help", "thread-1", { ...validUpdate, extra: true }, aliceVisit),
        () => native.forumList(event, address, origin, id, "help", bobVisit, {}),
        () => native.forumList({ sender: new EventEmitter() }, address, origin, id, "help", aliceVisit, {})
    ]) {
        await assert.rejects(call());
    }
    assert.equal(requests.length, before);
    assert.deepEqual(await native.status(event, aliceVisit), { state: "active", memberId: alice });
});

test("forum revocation disconnects the visit and sends no anonymous fallback", async t => {
    const { state, event } = await signedIn(t, { forum: true });
    state.sessions.clear();
    const before = state.requests.length;
    assert.equal(await native.forumList(event, address, origin, id, "help", aliceVisit), "revoked");
    assert.equal(state.requests.length, before + 1);
    assert.deepEqual(await native.status(event, aliceVisit), { state: "disconnected" });
    await assert.rejects(native.forumPost(event, address, origin, id, "help", validPost, aliceVisit), /No member session/);
    assert.equal(state.requests.length, before + 1);
    assert.ok(state.requests.slice(before).every(request => request.auth));
});

test("forum write revocation and expiry fail closed without retrying or falling back", async t => {
    const { state, event } = await signedIn(t, { forum: true });
    state.sessions.clear();
    const before = state.requests.length;
    await assert.rejects(native.forumPost(event, address, origin, id, "help", validPost, aliceVisit), /Member access revoked/);
    assert.equal(state.requests.length, before + 1);
    assert.deepEqual(await native.status(event, aliceVisit), { state: "disconnected" });

    let wall = Date.now();
    t.mock.method(Date, "now", () => wall);
    const expiring = await signedIn(t, { forum: true });
    const requestsBeforeExpiry = expiring.state.requests.length;
    wall += 60_000;
    await assert.rejects(native.forumList(expiring.event, address, origin, id, "help", aliceVisit),
        /No member session/);
    assert.deepEqual(await native.status(expiring.event, aliceVisit), { state: "expired" });
    assert.equal(expiring.state.requests.length, requestsBeforeExpiry);
});

test("moderator archived view lists archived threads and ordinary members cannot request it", async t => {
    const { state, event } = await signedIn(t, { forum: { canModerate: true } });
    const archived = await native.forumUpdate(event, address, origin, id, "help", "thread-1",
        { nonce: "archive-1", archived: true }, aliceVisit);
    assert.equal(archived.thread.archived, true);

    const open = await native.forumList(event, address, origin, id, "help", aliceVisit);
    assert.deepEqual(open.threads, []);
    const archivedList = await native.forumList(event, address, origin, id, "help", aliceVisit, { archived: true });
    assert.equal(archivedList.threads.length, 1);
    assert.equal(archivedList.threads[0].thread.id, "thread-1");
    assert.equal(archivedList.threads[0].thread.archived, true);
    assert.equal(state.requests[state.requests.length - 1].path, base + "/forums/help/threads?archived=true");
    const detail = await native.forumThread(event, address, origin, id, "help", "thread-1", aliceVisit);
    assert.equal(detail.thread.archived, true);

    const restored = await native.forumUpdate(event, address, origin, id, "help", "thread-1",
        { nonce: "archive-2", archived: false }, aliceVisit);
    assert.equal(restored.thread.archived, false);
    assert.equal((await native.forumList(event, address, origin, id, "help", aliceVisit)).threads.length, 1);

    const regular = await signedIn(t, { forum: true });
    const before = regular.state.requests.length;
    await assert.rejects(native.forumList(regular.event, address, origin, id, "help", aliceVisit, { archived: true }),
        /Moderator permission required/);
    assert.equal(regular.state.requests.length, before);
    assert.deepEqual(await native.status(regular.event, aliceVisit), { state: "active", memberId: alice });
});

test("a forum nonce conflict is reported without disconnecting and exact retries are stable", async t => {
    const { state, event } = await signedIn(t, { forum: true });
    const first = await native.forumPost(event, address, origin, id, "help", validPost, aliceVisit);
    const before = state.requests.length;
    await assert.rejects(native.forumPost(event, address, origin, id, "help",
        { ...validPost, title: "Changed title" }, aliceVisit), /Unexpected HTTP status 409/);
    assert.equal(state.requests.length, before + 1);
    assert.deepEqual(await native.status(event, aliceVisit), { state: "active", memberId: alice });
    const replay = await native.forumPost(event, address, origin, id, "help", validPost, aliceVisit);
    assert.deepEqual(replay.thread, first.thread);
    assert.deepEqual(replay.starter, first.starter);
    assert.equal(state.requests.length, before + 2);
});
