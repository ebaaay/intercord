import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { address, alice, aliceVisit, bob, fixture, id, native, origin } from "./desktopFixture.mjs";
import { directoryHost } from "./memberDirectoryHost.mjs";

const time = "2026-12-01T12:00:00.000Z", sealed = "s".repeat(48), room = [address, origin, id, "general"];
const starter = { id: "fmsg-2", authorId: alice, content: "Only for us", createdAt: time };
const thread = more => ({
    id: "thread-1", channelId: "general", title: "Repairs", authorId: alice, tags: [], starterId: "fmsg-2", pinned: false, locked: false,
    archived: false, visibility: "private", invitable: true, createdAt: time, activityAt: time, ...more
});
const open = more => { const { invitable: _, ...rest } = thread({ visibility: "public", ...more }); return rest; };
const page = value => ({ thread: value, starter, messages: [], nextCursor: null });
const refusal = status => [status, { error: "redacted" }];

async function signedIn(t, threads, change = () => {}, channels = []) {
    const directory = directoryHost();
    directory.members = [alice, bob].map(id => ({ id, roleIds: [] }));
    directory.head = { ...directory.head, owner: bob, channels: [...directory.head.channels, ...channels] };
    const host = fixture(t, { historyPagination: true, threads, directory: ({ path }) =>
        [200, directory.answer(new URL(path, origin).searchParams.get("known") ?? undefined)] });
    change(host.metadata);
    const event = { sender: new EventEmitter() };
    t.after(() => event.sender.emit("destroyed"));
    const state = async () => (await native.status(event, aliceVisit)).state;
    const wait = async wanted => {
        for (let i = 0; i < 40 && await state() !== wanted; i++) await setImmediate();
        assert.equal(await state(), wanted);
    };
    await native.observe(event, aliceVisit, "101", address);
    await native.signIn(event, aliceVisit, origin, id);
    await wait("inactive");
    await native.join(event, aliceVisit, origin, id);
    await wait("active");
    const community = await native.community(event, address, aliceVisit);
    const before = host.requests.length;
    return {
        state, community, sent: () => host.requests.slice(before).map(({ method, path, body }) => [method, path.replace("/v1/communities/retro/", ""), body]),
        list: options => native.forumList(event, ...room, aliceVisit, options),
        read: () => native.forumThread(event, ...room, "thread-1", aliceVisit),
        post: input => native.forumPost(event, ...room, input, aliceVisit),
        reply: input => native.forumReply(event, ...room, "thread-1", input, aliceVisit),
        update: input => native.forumUpdate(event, ...room, "thread-1", input, aliceVisit),
        members: () => native.threadMembers(event, ...room, "thread-1", aliceVisit),
        membership: member => native.threadMembership(event, ...room, "thread-1", aliceVisit, member),
        change: (present, body = { membership: sealed, requestId: "r" }, member = bob) =>
            native.threadMember(event, ...room, "thread-1", aliceVisit, member, present, body),
        forumMembers: () => native.threadMembers(event, address, origin, id, "help", "thread-1", aliceVisit),
        leave: (request = "r") => native.threadLeave(event, ...room, "thread-1", aliceVisit, request)
    };
}

test("a host with private threads lists, starts, reads and changes both kinds in a text channel", async t => {
    const answers = [];
    const member = await signedIn(t, () => answers.shift());
    assert.deepEqual([member.community.privateThreads, member.community.privateThreadNotices], [{ version: 1 }, { version: 1 }]);
    answers.push([200, { threads: [{ thread: thread({ archived: true }), starter }], nextCursor: null }]);
    assert.equal((await member.list({ visibility: "private", archived: true })).threads[0].thread.invitable, true);
    answers.push([200, { threads: [{ thread: open(), starter }], nextCursor: null }], [200, page(thread())]);
    assert.equal((await member.list({ visibility: "public" })).threads[0].thread.visibility, "public");
    assert.equal((await member.read()).thread.title, "Repairs");
    const post = { nonce: "n", title: "Repairs", tags: [], content: starter.content, visibility: "private", invitable: false };
    answers.push([200, { thread: thread({ invitable: false }), starter }], [200, { thread: thread({ locked: true, invitable: false }) }]);
    assert.equal((await member.post(post)).thread.invitable, false);
    assert.equal((await member.update({ nonce: "u", locked: true, invitable: false })).thread.locked, true);
    assert.deepEqual(member.sent(), [
        ["GET", "forums/general/threads?archived=true&visibility=private", undefined], ["GET", "forums/general/threads?visibility=public", undefined],
        ["GET", "threads/thread-1?limit=50", undefined], ["POST", "forums/general/threads", post],
        ["PATCH", "threads/thread-1", { nonce: "u", locked: true, invitable: false }]
    ]);
    // The author's hundredth open thread, and a right that is not there.
    answers.push([429, { error: "Too Many Requests" }], refusal(403));
    assert.equal(await member.post(post), "full");
    await assert.rejects(member.post(post), /HTTP status 403/);
    answers.push(refusal(404));
    assert.equal(await member.read(), "missing");
    assert.equal(await member.state(), "active");
});

test("an answer that does not fit a thread of this channel is refused", async t => {
    let answer;
    const member = await signedIn(t, () => [200, answer]);
    for (const wrong of [thread({ channelId: "other" }), thread({ tags: ["bug"] }), thread({ pinned: true }), thread({ invitable: "yes" }),
        { ...open(), invitable: true }, { ...open(), visibility: "private" }]) {
        answer = page(wrong);
        await assert.rejects(member.read(), undefined, JSON.stringify(wrong));
        answer = { threads: [{ thread: wrong, starter }], nextCursor: null };
        await assert.rejects(member.list({ visibility: wrong.visibility }));
    }
    const sent = member.sent().length;
    const post = { nonce: "n", title: "T", tags: [], content: "c" };
    await assert.rejects(member.post({ ...post, tags: ["bug"] }));
    await assert.rejects(member.post({ ...post, visibility: "public", invitable: true }));
    await assert.rejects(member.update({ nonce: "u", pinned: true }));
    await assert.rejects(member.list({ tag: "bug" }));
    assert.equal(member.sent().length, sent, "Nothing of this may reach the host");
    assert.equal(await member.state(), "active");
});

test("people are listed, invited with their sealed membership, removed and leave", async t => {
    const answers = [], list = { members: [{ id: alice, addedAt: time }], canAdd: true, canRemove: true };
    const member = await signedIn(t, () => answers.shift());
    const changed = [200, { changed: true }];
    answers.push([200, list], [200, { id: bob, membership: sealed }], changed, [200, { changed: false }], changed, changed);
    assert.deepEqual(await member.members(), list);
    assert.deepEqual(await member.membership(bob), { membership: sealed });
    assert.deepEqual([await member.change(true), await member.change(true), await member.change(false), await member.leave()],
        ["changed", "unchanged", "changed", "changed"]);
    const path = "threads/thread-1/members", body = { membership: sealed, requestId: "r" };
    assert.deepEqual(member.sent(), [["GET", path, undefined], ["GET", path + "/" + bob, undefined], ["PUT", path + "/" + bob, body],
        ["PUT", path + "/" + bob, body], ["DELETE", path + "/" + bob, body], ["DELETE", path + "/@me", { requestId: "r" }]]);
    await assert.rejects(member.change(undefined), /Invalid thread member change/, "An invite without its direction must not remove anybody");
    assert.equal(member.sent().length, 6);
});

test("each refusal of a change is told apart, and none ends the visit", async t => {
    let answer;
    const member = await signedIn(t, () => answer);
    for (const [status, change, membership, members] of [[403, "refused", "refused", "revoked"], [404, "missing", "missing", "missing"], [409, "conflict"]]) {
        answer = refusal(status);
        assert.deepEqual([await member.change(true), await member.change(false), await member.leave()], [change, change, change]);
        if (membership) assert.deepEqual([await member.membership(bob), await member.members()], [membership, members]);
    }
    answer = [429, { error: "Too Many Requests" }];
    assert.equal(await member.change(true), "full");
    answer = [429, { error: "Too Many Requests", retryAfterMs: 400, reason: "burst" }];
    assert.deepEqual(await member.change(true), { rateLimited: { retryAfterMs: 400, slowmode: false } });
    for (const unclear of [refusal(503), [200, {}], [200, { changed: 1 }], [200, { changed: true, extra: 1 }]]) {
        answer = unclear;
        await assert.rejects(member.change(true));
    }
    const list = { members: [{ id: bob, addedAt: time }], canAdd: true, canRemove: false };
    for (const wrong of [{ ...list, extra: 1 }, { ...list, canAdd: 1 }, { ...list, members: [...list.members, ...list.members] },
        { ...list, members: [{ id: "bob", addedAt: time }] }, { ...list, members: [{ id: bob, addedAt: "today" }] }]) {
        answer = [200, wrong];
        await assert.rejects(member.members());
    }
    for (const wrong of [{ id: alice, membership: sealed }, { id: bob, membership: "7" }]) {
        answer = [200, wrong];
        await assert.rejects(member.membership(bob));
    }
    const sent = member.sent().length;
    await assert.rejects(member.change(true, { membership: "7", requestId: "r" }));
    await assert.rejects(member.change(true, { membership: sealed, requestId: "r", extra: 1 }));
    await assert.rejects(member.change(true, undefined, "@me"));
    await assert.rejects(member.leave("a b"));
    assert.equal(member.sent().length, sent);
    assert.equal(await member.state(), "active");
});

test("a thread of a forum has no members to read or change", async t => {
    const help = { id: "help", name: "help", type: "forum", categoryId: null, topic: null, slowmode: 0, canPost: true, canModerate: true,
        forum: { guidelines: "Read before posting.", tags: [{ id: "bug", name: "Bug", required: false, restricted: false }] } };
    const member = await signedIn(t, () => assert.fail("The host must not be asked"), undefined, [help]);
    await assert.rejects(member.forumMembers(), /Unsupported private threads/);
    assert.deepEqual(member.sent(), []);
});

test("without the exact capability a text channel has no threads and nothing is asked", async t => {
    for (const change of [
        metadata => { delete metadata.privateThreads; }, metadata => { metadata.privateThreads = { version: 2 }; },
        metadata => { metadata.privateThreads = { version: 1, extra: true }; }, metadata => { delete metadata.forumPagination; }
    ]) {
        const member = await signedIn(t, () => assert.fail("The host must not be asked"), change);
        assert.deepEqual([member.community.privateThreads, member.community.privateThreadNotices], [undefined, undefined]);
        for (const ask of [member.list, member.read, member.members, member.leave, () => member.change(true), () => member.membership(bob)]) await assert.rejects(ask());
        assert.deepEqual(member.sent(), []);
        assert.equal(await member.state(), "active");
        t.mock.restoreAll();
    }
});
