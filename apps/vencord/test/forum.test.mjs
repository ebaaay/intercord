import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

import example from "../../../packages/protocol/examples/discovery.json" with { type: "json" };

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const {
    forumListQuery, parseForumConfig, parseForumList, parseForumListOptions, parseForumPostAck, parseForumPostBody,
    parseForumReplyBody, parseForumThreadDetail, parseForumUpdateBody, parseForumListQuery, parseMemberForumRequest,
    validThreadId
} = await import("../plugin/forum.ts");
const { canPostForum, createChat, ForbiddenResponse, parseAttachment, parseChannels, UnauthorizedResponse } =
    await import("../plugin/chat.ts");
hooks.deregister();

const address = "games.example/retro";
const metadata = { id: example.communities.retro, name: "Retro Games", membership: { version: 1, direct: true } };
const memberId = "m_" + Buffer.alloc(32, 1).toString("base64url");
const member = { id: memberId, name: "Member " + memberId.slice(2, 10), role: "Members", color: "#C0C5CE" };
const otherMemberId = "m_" + Buffer.alloc(32, 2).toString("base64url");
const maxSignedThreadId = "thread-9223372036854775807";
const overflowThreadId = "thread-9223372036854775808";
const maxSignedMessageId = "fmsg-9223372036854775807";
const overflowMessageId = "fmsg-9223372036854775808";
const tags = [
    { id: "bug", name: "Bug", required: false, restricted: false },
    { id: "verified", name: "Verified", required: false, restricted: true }
];
const forumChannel = {
    id: "help", name: "Help", category: "Text channels", topic: "Questions", type: "forum",
    canSend: false, canPost: true, canModerate: false,
    forum: { guidelines: "Read before posting.", tags }
};
const moderatedForumChannel = { ...forumChannel, canModerate: true };
const general = { id: "general", name: "general", category: "Text channels", topic: "", type: "text", canSend: true };
const directory = { channels: [general, forumChannel], members: [member] };
const thread = {
    id: "thread-1", channelId: "help", title: "A bug", authorId: memberId,
    tags: ["bug", "verified"], starterId: "fmsg-2", pinned: false, locked: false, archived: false,
    visibility: "public", createdAt: "2026-01-02T03:04:05.000Z", activityAt: "2026-01-02T03:04:05.000Z"
};
const starter = { id: "fmsg-2", authorId: memberId, content: "Details", createdAt: "2026-01-02T03:04:05.000Z" };
const reply = { id: "fmsg-3", authorId: memberId, content: "Reply", createdAt: "2026-01-02T03:05:00.000Z" };
const paths = {
    list: `/v1/communities/${example.communities.retro}/forums/help/threads`,
    thread: `/v1/communities/${example.communities.retro}/threads/thread-1`,
    reply: `/v1/communities/${example.communities.retro}/threads/thread-1/messages`
};

async function fixture(...responses) {
    return fixtureFor(directory, ...responses);
}

async function fixtureFor(channels, ...responses) {
    const queue = [example, metadata, channels, ...responses];
    const requests = [];
    const identity = {
        domain: "games.example", origin: example.origin, id: metadata.id, name: metadata.name,
        direct: true, memberId, current: () => true, invalidate() {}
    };
    const chat = createChat(() => ({
        member: identity, canSend: true,
        async request(host, path, limit, write) {
            requests.push({ host, path, limit, write });
            const doc = queue.shift();
            if (doc === undefined) throw new Error("No queued response for " + path);
            if (doc instanceof Error) throw doc;
            return doc;
        }
    }));
    await chat.community(address);
    requests.length = 0;
    return { chat, requests, identity };
}

test("parses forum channel metadata and rejects malformed directory entries", () => {
    const parsed = parseChannels(directory);
    assert.deepEqual(parsed.channels.map(channel => [channel.id, channel.type, channel.canPost, channel.canModerate]), [
        ["general", "text", undefined, undefined],
        ["help", "forum", true, false]
    ]);
    assert.deepEqual(parsed.channels[1].forum, forumChannel.forum);
    assert.equal(canPostForum(parsed.channels[1]), true);
    assert.equal(canPostForum({ ...parsed.channels[1], canPost: undefined }), false);
    assert.equal(canPostForum({ ...parsed.channels[1], canPost: "yes" }), false);

    const channel = doc => ({ channels: [doc], members: [member] });
    const missingPost = { ...forumChannel };
    delete missingPost.canPost;
    const missingModerate = { ...forumChannel };
    delete missingModerate.canModerate;
    for (const invalid of [
        { ...forumChannel, forum: undefined },
        { ...forumChannel, latestMessageId: "msg-1" },
        missingPost,
        missingModerate,
        { ...forumChannel, canPost: "yes" },
        { ...forumChannel, canPost: null },
        { ...forumChannel, canModerate: 1 },
        { ...forumChannel, canModerate: "false" },
        { ...forumChannel, forum: { guidelines: "Read", tags: [] } },
        { ...forumChannel, forum: { guidelines: "Read", tags: [{ id: "a", name: "A", required: true, restricted: true }] } },
        { ...general, forum: forumChannel.forum }
    ]) assert.throws(() => parseChannels(channel(invalid)));
});

test("validates forum request bodies, list queries and member route shapes before transport", () => {
    assert.deepEqual(parseForumListOptions({ tag: "bug", sort: "created", limit: 10, cursor: "vfc1.abcd" }),
        { tag: "bug", sort: "created", limit: 10, cursor: "vfc1.abcd" });
    assert.deepEqual(parseForumListOptions({ tag: "bug", sort: "created", limit: 10, archived: true, visibility: "private", cursor: "vfc1.abcd" }),
        { tag: "bug", sort: "created", limit: 10, archived: true, visibility: "private", cursor: "vfc1.abcd" });
    assert.equal(forumListQuery(parseForumListOptions({ tag: "bug", sort: "latest" })), "?tag=bug&sort=latest");
    assert.equal(forumListQuery(parseForumListOptions({ tag: "bug", archived: true })), "?tag=bug&archived=true");
    assert.equal(forumListQuery(parseForumListOptions({ archived: false })), "?archived=false");
    assert.equal(forumListQuery(parseForumListOptions({ tag: "bug", visibility: "private" })), "?tag=bug&visibility=private");
    assert.deepEqual(parseForumListQuery("tag=bug&sort=created&limit=5"), { tag: "bug", sort: "created", limit: 5 });
    assert.deepEqual(parseForumListQuery("tag=bug&archived=true"), { tag: "bug", archived: true });
    assert.deepEqual(parseForumListQuery("tag=bug&visibility=private"), { tag: "bug", visibility: "private" });
    for (const invalid of [
        { limit: 0 }, { limit: 51 }, { sort: "oldest" }, { cursor: "bad" }, { tag: "bad id" }, { archived: "true" },
        { archived: 1 }, { archived: null }, { visibility: "secret" }, { visibility: null }, { visibility: 1 }, { extra: 1 }
    ]) assert.throws(() => parseForumListOptions(invalid));
    for (const invalid of ["limit=0", "limit=01", "sort=oldest", "tag=a&tag=b", "extra=1", "tag", "cursor=bad",
        "archived=1", "archived=yes", "archived=", "visibility=secret", "visibility=", "visibility=public&visibility=private"]) {
        assert.throws(() => parseForumListQuery(invalid), invalid);
    }
    assert.deepEqual(parseForumPostBody({ nonce: "post-1", title: "A bug", tags: ["bug"], content: "Details" }), {
        nonce: "post-1", title: "A bug", tags: ["bug"], content: "Details"
    });
    assert.deepEqual(parseForumPostBody({ nonce: "post-1", title: "A bug", tags: ["bug"], content: "Details", visibility: "private" }), {
        nonce: "post-1", title: "A bug", tags: ["bug"], content: "Details", visibility: "private"
    });
    assert.deepEqual(parseForumReplyBody({ nonce: "reply-1", content: "Hi" }), { nonce: "reply-1", content: "Hi" });
    assert.deepEqual(parseForumUpdateBody({ nonce: "update-1", pinned: true, archived: false }),
        { nonce: "update-1", pinned: true, archived: false });
    for (const invalid of [
        { nonce: "n" }, { nonce: "n", pinned: "yes" }, { nonce: "n", extra: true }, { nonce: "n", locked: false, pinned: true, archived: true, extra: 1 }
    ]) assert.throws(() => parseForumUpdateBody(invalid));
    for (const invalid of [{ nonce: "bad id", title: "T", tags: [], content: "c" },
        { nonce: "n", title: "x".repeat(101), tags: [], content: "c" }, { nonce: "n", title: "T", tags: ["a", "a"], content: "c" },
        { nonce: "n", title: "T", tags: [], content: "c", visibility: "secret" },
        { nonce: "n", title: "T", tags: [], content: "c", visibility: null },
        { nonce: "n", title: "T", tags: [], content: "c", visibility: 1 }]) {
        assert.throws(() => parseForumPostBody(invalid));
    }
    assert.throws(() => parseForumConfig({ guidelines: "Read", tags: [{ id: "a", name: "A", required: false, restricted: false }, { id: "b", name: " a ", required: false, restricted: false }] }));

    const base = `/v1/communities/${example.communities.retro}`;
    assert.equal(parseMemberForumRequest(example.communities.retro, "GET", base + "/forums/help/threads?sort=created"), "forum-list");
    assert.equal(parseMemberForumRequest(example.communities.retro, "GET", base + "/forums/help/threads?archived=true"), "forum-list");
    assert.equal(parseMemberForumRequest(example.communities.retro, "GET", base + "/forums/help/threads?visibility=private"), "forum-list");
    assert.equal(parseMemberForumRequest(example.communities.retro, "GET", base + "/threads/thread-1"), "forum-thread");
    assert.equal(parseMemberForumRequest(example.communities.retro, "POST", base + "/forums/help/threads", { nonce: "n", title: "T", tags: [], content: "c" }), "forum-post");
    assert.equal(parseMemberForumRequest(example.communities.retro, "POST", base + "/forums/help/threads", { nonce: "n", title: "T", tags: [], content: "c", visibility: "private" }), "forum-post");
    assert.equal(parseMemberForumRequest(example.communities.retro, "POST", base + "/threads/thread-1/messages", { nonce: "n", content: "c" }), "forum-reply");
    assert.equal(parseMemberForumRequest(example.communities.retro, "PATCH", base + "/threads/thread-1", { nonce: "n", locked: true }), "forum-update");
    assert.equal(parseMemberForumRequest(example.communities.retro, "GET", base + "/threads/" + maxSignedThreadId), "forum-thread");
    assert.equal(parseMemberForumRequest(example.communities.retro, "POST", base + "/threads/" + maxSignedThreadId + "/messages",
        { nonce: "n", content: "c" }), "forum-reply");
    assert.equal(parseMemberForumRequest(example.communities.retro, "PATCH", base + "/threads/" + maxSignedThreadId,
        { nonce: "n", locked: true }), "forum-update");
    for (const [method, path, body] of [
        ["GET", base + "/forums/help/threads?limit=0"],
        ["GET", base + "/forums/help/threads?archived=yes"],
        ["GET", base + "/forums/help/threads?visibility=secret"],
        ["GET", base + "/forums/help/threads?visibility="],
        ["POST", base + "/forums/help/threads", { nonce: "n", title: "T", tags: [], content: "c", extra: 1 }],
        ["POST", base + "/forums/help/threads", { nonce: "n", title: "T", tags: [], content: "c", visibility: "secret" }],
        ["PATCH", base + "/threads/thread-1", { nonce: "n" }],
        ["PATCH", base + "/threads/thread-1", { nonce: "n", pinned: true, extra: 1 }],
        ["GET", base + "/threads/thread-0"],
        ["GET", base + "/threads/" + overflowThreadId],
        ["POST", base + "/threads/" + overflowThreadId + "/messages", { nonce: "n", content: "c" }],
        ["PATCH", base + "/threads/" + overflowThreadId, { nonce: "n", locked: true }],
        ["POST", base + "/threads/thread-1/messages", { nonce: "n" }]
    ]) assert.equal(parseMemberForumRequest(example.communities.retro, method, path, body), undefined, method + " " + path);
});

test("bounds forum numeric identifiers to signed i64 and binds starter fields", () => {
    const boundedThread = { ...thread, id: maxSignedThreadId, starterId: maxSignedMessageId };
    const boundedStarter = { ...starter, id: maxSignedMessageId };
    const postInput = { nonce: "post-1", title: thread.title, tags: thread.tags, content: starter.content };
    const postAckInput = { ...postInput, channelId: thread.channelId, memberId };

    assert.equal(validThreadId(maxSignedThreadId), true);
    assert.equal(validThreadId(overflowThreadId), false);
    assert.deepEqual(parseForumList({ threads: [{ thread: boundedThread, starter: boundedStarter }], nextCursor: null }), {
        threads: [{ thread: boundedThread, starter: boundedStarter }], nextCursor: null
    });
    assert.deepEqual(parseForumThreadDetail({ thread: boundedThread, messages: [boundedStarter] }), {
        thread: boundedThread, messages: [boundedStarter]
    });
    assert.deepEqual(parseForumPostAck({ thread: boundedThread, starter: boundedStarter }, postAckInput), {
        thread: boundedThread, starter: boundedStarter
    });

    for (const invalid of [
        { threads: [{ thread: { ...thread, id: overflowThreadId }, starter }], nextCursor: null },
        { threads: [{ thread: { ...thread, starterId: overflowMessageId }, starter: { ...starter, id: overflowMessageId } }], nextCursor: null },
        { threads: [{ thread, starter: { ...starter, authorId: otherMemberId } }], nextCursor: null },
        { threads: [{ thread, starter: { ...starter, createdAt: "2026-01-02T03:04:06.000Z" } }], nextCursor: null },
        { threads: [{ thread: { ...thread, visibility: "secret" }, starter }], nextCursor: null },
        { threads: [{ thread: { ...thread, visibility: undefined }, starter }], nextCursor: null }
    ]) assert.throws(() => parseForumList(invalid));

    for (const invalid of [
        { thread, messages: [{ ...starter, createdAt: "2026-01-02T03:04:06.000Z" }, reply] },
        { thread, messages: [starter, { ...reply, id: overflowMessageId }] }
    ]) assert.throws(() => parseForumThreadDetail(invalid));

    assert.throws(() => parseForumPostAck({
        thread, starter: { ...starter, createdAt: "2026-01-02T03:04:06.000Z" }
    }, postAckInput));
    assert.throws(() => parseForumPostAck({
        thread, starter
    }, { ...postAckInput, visibility: "private" }));
});

test("private forum visibility is queried and bound to acknowledgements", async () => {
    const privateThread = { ...thread, title: "Private", tags: ["bug"], visibility: "private" };
    const privateList = { threads: [{ thread: privateThread, starter }], nextCursor: null };
    const privatePostAck = { thread: privateThread, starter };
    const { chat, requests } = await fixture(privateList, privatePostAck);

    assert.deepEqual(await chat.forumList(address, example.origin, metadata.id, "help", { visibility: "private" }), privateList);
    assert.equal(requests[0].path, paths.list + "?visibility=private");
    assert.deepEqual(await chat.forumPost(address, example.origin, metadata.id, "help", {
        nonce: "private-1", title: "Private", tags: ["bug"], content: "Details", visibility: "private"
    }), privatePostAck);
    assert.deepEqual(requests[1].write, {
        method: "POST", body: { nonce: "private-1", title: "Private", tags: ["bug"], content: "Details", visibility: "private" }
    });

    const wrongVisibility = await fixture({ threads: [{ thread, starter }], nextCursor: null });
    await assert.rejects(wrongVisibility.chat.forumList(address, example.origin, metadata.id, "help", { visibility: "private" }),
        /Invalid forum page/);
    const wrongPostAck = await fixture({ thread, starter });
    await assert.rejects(wrongPostAck.chat.forumPost(address, example.origin, metadata.id, "help", {
        nonce: "private-2", title: "Private", tags: ["bug"], content: "Details", visibility: "private"
    }), /Invalid forum post response/);
});

test("member forum routes parse list, detail, post, reply and moderator updates", async () => {
    const list = { threads: [{ thread, starter }], nextCursor: "vfc1.abcd" };
    const detail = { thread, messages: [starter, reply] };
    const posted = { thread, starter };
    const replied = { thread: { ...thread, activityAt: reply.createdAt }, message: reply };
    const updated = { thread: { ...thread, locked: true } };
    const { chat, requests } = await fixtureFor({ channels: [general, moderatedForumChannel], members: [member] },
        list, detail, posted, replied, updated);

    assert.deepEqual(await chat.forumList(address, example.origin, metadata.id, "help", { tag: "bug", sort: "created" }), list);
    assert.equal(requests[0].path, paths.list + "?tag=bug&sort=created");
    assert.deepEqual(await chat.forumThread(address, example.origin, metadata.id, "help", "thread-1"), detail);
    assert.equal(requests[1].path, paths.thread);
    assert.deepEqual(await chat.forumPost(address, example.origin, metadata.id, "help", {
        nonce: "post-1", title: "A bug", tags: ["bug", "verified"], content: "Details"
    }), posted);
    assert.deepEqual(requests[2].write, {
        method: "POST", body: { nonce: "post-1", title: "A bug", tags: ["bug", "verified"], content: "Details" }
    });
    assert.deepEqual(await chat.forumReply(address, example.origin, metadata.id, "help", "thread-1", {
        nonce: "reply-1", content: "Reply"
    }), replied);
    assert.deepEqual(requests[3].write, { method: "POST", body: { nonce: "reply-1", content: "Reply" } });
    assert.equal(requests[3].path, paths.reply);
    assert.deepEqual(await chat.forumUpdate(address, example.origin, metadata.id, "help", "thread-1", {
        nonce: "update-1", locked: true
    }), updated);
    assert.deepEqual(requests[4].write, { method: "PATCH", body: { nonce: "update-1", locked: true } });
    assert.equal(requests[4].path, paths.thread);
    assert.ok(requests.every(request => request.host === new URL(example.origin).hostname && request.limit >= 64 * 1024));
});

test("member attachment routes validate payloads and bind authenticated responses", async () => {
    const attachment = {
        id: "att-" + "a".repeat(64), channelId: "general", filename: "hello.txt", contentType: "text/plain",
        size: 5, sha256: "b".repeat(64), data: "aGVsbG8=", createdAt: "2026-01-02T03:04:05.000Z"
    };
    assert.deepEqual(parseAttachment(attachment), attachment);
    const { chat, requests } = await fixture({ attachment }, { attachment });
    assert.deepEqual(await chat.attachmentUpload(address, example.origin, metadata.id, "general", {
        nonce: "upload-1", filename: "hello.txt", contentType: "text/plain", data: "aGVsbG8="
    }), attachment);
    assert.deepEqual(requests[0].write, {
        method: "POST",
        body: { channel: "general", nonce: "upload-1", filename: "hello.txt", contentType: "text/plain", data: "aGVsbG8=" }
    });
    assert.ok(requests[0].limit >= 12 * 1024 * 1024);
    assert.deepEqual(await chat.attachmentGet(address, example.origin, metadata.id, attachment.id), attachment);
    assert.equal(requests[1].path, `/v1/communities/${metadata.id}/attachments/${attachment.id}`);

    const invalid = await fixture(new Error("should not run"));
    await assert.rejects(invalid.chat.attachmentUpload(address, example.origin, metadata.id, "missing", {
        nonce: "upload-1", filename: "hello.txt", contentType: "text/plain", data: "aGVsbG8="
    }), /Attachment upload is not permitted/);
    await assert.rejects(invalid.chat.attachmentUpload(address, example.origin, metadata.id, "general", {
        nonce: "upload-1", filename: "hello.txt", contentType: "text/plain", data: "bad data"
    }), /Invalid attachment data/);
    await assert.rejects(invalid.chat.attachmentGet(address, example.origin, metadata.id, "att-bad"), /Invalid attachment identifier/);
    assert.equal(invalid.requests.length, 0);
});

test("forum parents reject direct messages and malformed or mismatched acknowledgements", async () => {
    const { chat, requests } = await fixture(new Error("should not run"));
    await assert.rejects(chat.history(address, example.origin, metadata.id, "help"), /Forum channel requires thread routes/);
    await assert.rejects(chat.send(address, example.origin, metadata.id, "help", "Hi", "n"), /Forum channel requires thread routes/);
    await assert.rejects(chat.forumList(address, example.origin, metadata.id, "general"), /Unknown forum channel/);
    assert.equal(requests.length, 0);
    for (const [method, invalid] of [
        ["forumList", []],
        ["forumList", { threads: [{ thread: { ...thread, channelId: "other" }, starter }], nextCursor: null }],
        ["forumList", { threads: [{ thread: { ...thread, visibility: "private" }, starter }], nextCursor: null }],
        ["forumList", { threads: [{ thread, starter: { ...starter, id: "fmsg-9" } }], nextCursor: null }],
        ["forumList", { threads: [{ thread, starter: { ...starter, authorId: otherMemberId } }], nextCursor: null }],
        ["forumList", { threads: [{ thread, starter: { ...starter, createdAt: "2026-01-02T03:04:06.000Z" } }], nextCursor: null }],
        ["forumList", { threads: [], nextCursor: "bad" }],
        ["forumThread", { thread, messages: [reply] }],
        ["forumThread", { thread, messages: [reply, starter] }],
        ["forumThread", { thread, messages: [{ ...starter, authorId: memberId.slice(0, 8) }, reply] }],
        ["forumThread", { thread, messages: [{ ...starter, createdAt: "2026-01-02T03:04:06.000Z" }, reply] }],
        ["forumPost", { thread, starter: { ...starter, content: "Changed" } }],
        ["forumPost", { thread, starter: { ...starter, authorId: otherMemberId } }],
        ["forumPost", { thread, starter: { ...starter, createdAt: "2026-01-02T03:04:06.000Z" } }],
        ["forumPost", { thread: { ...thread, visibility: "private" }, starter }],
        ["forumReply", { thread, message: { ...reply, authorId: otherMemberId } }],
        ["forumUpdate", { thread: { ...thread, locked: true }, extra: true }]
    ]) {
        const { chat: bad } = await fixture(invalid);
        const call = method === "forumList"
            ? bad.forumList(address, example.origin, metadata.id, "help")
            : method === "forumThread"
                ? bad.forumThread(address, example.origin, metadata.id, "help", "thread-1")
                : method === "forumPost"
                    ? bad.forumPost(address, example.origin, metadata.id, "help", { nonce: "n", title: "A bug", tags: ["bug"], content: "Details" })
                    : method === "forumReply"
                        ? bad.forumReply(address, example.origin, metadata.id, "help", "thread-1", { nonce: "n", content: "Reply" })
                        : bad.forumUpdate(address, example.origin, metadata.id, "help", "thread-1", { nonce: "n", locked: true });
        await assert.rejects(call, method + " " + JSON.stringify(invalid));
    }
});

test("archived forum lists require moderator authority and bind archived state", async () => {
    const archivedThread = { ...thread, archived: true };
    const archivedList = { threads: [{ thread: archivedThread, starter }], nextCursor: null };
    const moderated = await fixtureFor({ channels: [general, moderatedForumChannel], members: [member] }, archivedList);
    assert.deepEqual(await moderated.chat.forumList(address, example.origin, metadata.id, "help", { archived: true }), archivedList);
    assert.equal(moderated.requests[0].path, paths.list + "?archived=true");

    const ordinary = await fixtureFor({ channels: [general, forumChannel], members: [member] });
    await assert.rejects(ordinary.chat.forumList(address, example.origin, metadata.id, "help", { archived: true }),
        /Moderator permission required/);
    assert.equal(ordinary.requests.length, 0);

    const wrongForArchived = await fixtureFor({ channels: [general, moderatedForumChannel], members: [member] },
        { threads: [{ thread, starter }], nextCursor: null });
    await assert.rejects(wrongForArchived.chat.forumList(address, example.origin, metadata.id, "help", { archived: true }),
        /Invalid forum page/);

    const wrongForOpen = await fixture({ threads: [{ thread: archivedThread, starter }], nextCursor: null });
    await assert.rejects(wrongForOpen.chat.forumList(address, example.origin, metadata.id, "help"), /Invalid forum page/);
});

test("forum permission and revoked responses map without falling back to anonymous reads", async () => {
    for (const failure of [new ForbiddenResponse("403"), new UnauthorizedResponse("401")]) {
        const { chat, requests } = await fixture(failure);
        assert.equal(await chat.forumList(address, example.origin, metadata.id, "help"), "revoked");
        assert.equal(requests.length, 1);
        assert.equal(requests[0].path, paths.list);
    }
    for (const failure of [new ForbiddenResponse("403"), new UnauthorizedResponse("401")]) {
        const { chat, requests } = await fixture(failure);
        await assert.rejects(chat.forumPost(address, example.origin, metadata.id, "help", {
            nonce: "n", title: "A bug", tags: ["bug"], content: "Details"
        }), failure.constructor);
        assert.equal(requests.length, 1);
    }
    const { chat, requests } = await fixture();
    await assert.rejects(chat.forumList(address, example.origin, metadata.id, "help", { limit: 0 }), /Invalid forum limit/);
    await assert.rejects(chat.forumThread(address, example.origin, metadata.id, "help", "thread-0"), /Invalid forum thread/);
    await assert.rejects(chat.forumUpdate(address, example.origin, metadata.id, "help", "thread-1", {
        nonce: "update-1", locked: true
    }), /Moderator permission required/);
    assert.equal(requests.length, 0);

    const readOnly = { ...forumChannel, canPost: false };
    const denied = await fixtureFor({ channels: [general, readOnly], members: [member] });
    await assert.rejects(denied.chat.forumPost(address, example.origin, metadata.id, "help", {
        nonce: "post-1", title: "A bug", tags: ["bug"], content: "Details"
    }), /Read-only channel/);
    await assert.rejects(denied.chat.forumReply(address, example.origin, metadata.id, "help", "thread-1", {
        nonce: "reply-1", content: "Reply"
    }), /Read-only channel/);
    assert.equal(denied.requests.length, 0);
});
