import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { native, address, alice, bob, aliceVisit, bobVisit, origin, id, first, base, fixture } from "./desktopFixture.mjs";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { allowedMemberRequest } = await import("../plugin/membershipRequests.ts");
hooks.deregister();

async function waitFor(event, visit, expected) {
    for (let i = 0; i < 40; i++) {
        await setImmediate();
        const result = await native.status(event, visit);
        if (result.state !== "pending") return assert.deepEqual(result, expected);
    }
    assert.fail("still pending");
}

async function joinVisitor(event, visit, account, member) {
    assert.deepEqual(await native.observe(event, visit, account, address), first);
    assert.deepEqual(await native.signIn(event, visit, origin, id), { state: "pending" });
    await waitFor(event, visit, { state: "inactive", memberId: member });
    assert.deepEqual(await native.join(event, visit, origin, id), { state: "pending" });
    await waitFor(event, visit, { state: "active", memberId: member });
    await native.community(event, address, visit);
}

async function signedIn(t, options = {}) {
    const forumModerator = options.forum && typeof options.forum === "object" && options.forum.canModerate === true;
    const state = fixture(t, forumModerator && !options.moderators && !options.admins
        ? { ...options, moderators: [alice] }
        : options);
    const event = { sender: new EventEmitter() };
    await joinVisitor(event, aliceVisit, "101", alice);
    return { state, event };
}

const validPost = { nonce: "post-1", title: "New thread", tags: ["bug"], content: "Post body" };
const validPrivatePost = { ...validPost, nonce: "post-private", title: "Private thread", visibility: "private" };
const validReply = { nonce: "reply-1", content: "Reply body" };
const validUpdate = { nonce: "update-1", locked: true };

test("desktop attachments use the member route and verify the reply against the file", async t => {
    const bytes = Buffer.alloc(8 * 1024 * 1024, 13);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const attachment = {
        id: "att-" + sha256, sha256, channelId: "general", size: bytes.length,
        data: bytes.toString("base64"), filename: "example.bin", contentType: "application/octet-stream",
        createdAt: "2026-01-02T03:04:05.123Z"
    };
    const path = base + "/attachments";
    const getPath = path + "/" + attachment.id;
    const input = { nonce: "upload-1", data: attachment.data, filename: attachment.filename, contentType: attachment.contentType };
    let reply = attachment;
    let status = 200;
    const { state, event } = await signedIn(t, { attachment: () => [status, { attachment: reply }] });
    const start = state.requests.length;

    const uploaded = await native.attachmentUpload(event, address, origin, id, "general", input, aliceVisit);
    assert.deepEqual(uploaded, attachment);
    const retrieved = await native.attachmentGet(event, address, origin, id, attachment.id, aliceVisit);
    assert.deepEqual(retrieved, attachment);
    const [upload, download] = state.requests.slice(start);
    assert.equal(upload.path, path);
    assert.equal(upload.method, "POST");
    assert.deepEqual(upload.body, { channel: "general", ...input });
    assert.equal(download.path, getPath);
    assert.equal(download.method, "GET");
    assert.equal(state.sessions.get(upload.auth), alice);
    assert.equal(download.auth, upload.auth);

    reply = { ...attachment, filename: "different.bin" };
    await assert.rejects(native.attachmentUpload(event, address, origin, id, "general", input, aliceVisit), /Invalid attachment acknowledgement/);
    reply = { ...attachment, data: "A" + attachment.data.slice(1) };
    await assert.rejects(native.attachmentGet(event, address, origin, id, attachment.id, aliceVisit), /Invalid attachment digest/);

    status = 403;
    await assert.rejects(native.attachmentGet(event, address, origin, id, attachment.id, aliceVisit), /Unexpected HTTP status 403/);
    assert.deepEqual(await native.status(event, aliceVisit), { state: "active", memberId: alice });
    state.sessions.delete(download.auth);
    const beforeRevocation = state.requests.length;
    await assert.rejects(native.attachmentGet(event, address, origin, id, attachment.id, aliceVisit), /Member access revoked/);
    assert.deepEqual(await native.status(event, aliceVisit), { state: "disconnected" });
    assert.deepEqual(state.requests.slice(beforeRevocation).map(request => request.auth), [download.auth]);
});

test("only the page that uploads a file can follow or stop it", async t => {
    const input = { nonce: "upload-1", data: "aGVsbG8=", filename: "hello.txt", contentType: "text/plain" };
    const path = base + "/attachments";
    const { event } = await signedIn(t, { attachment: () => [200, {}], delay: path });
    const sending = native.attachmentUpload(event, address, origin, id, "general", input, aliceVisit);
    const ended = assert.rejects(sending, /^Error: Upload stopped$/);
    for (let i = 0; i < 10; i++) await setImmediate();
    const progress = await native.attachmentProgress(event, aliceVisit, ["other", "upload-1"]);
    assert.deepEqual(structuredClone(progress), { nonce: "upload-1", sent: progress.total, total: progress.total });
    assert.ok(progress.total > input.data.length);
    assert.equal(await native.attachmentProgress(event, bobVisit, ["upload-1"]), null);
    assert.equal(await native.attachmentProgress({ sender: new EventEmitter() }, aliceVisit, ["upload-1"]), null);
    for (const bad of [undefined, "upload-1", [""], [1], Array(5).fill("n")]) {
        await assert.rejects(native.attachmentProgress(event, aliceVisit, bad));
        await assert.rejects(native.stopAttachmentUploads(event, aliceVisit, bad));
    }
    await native.stopAttachmentUploads(event, bobVisit, ["upload-1"]);
    assert.ok(await native.attachmentProgress(event, aliceVisit, ["upload-1"]));
    await native.stopAttachmentUploads(event, aliceVisit, ["upload-1"]);
    await ended;
    assert.equal(await native.attachmentProgress(event, aliceVisit, ["upload-1"]), null);
    assert.deepEqual(await native.status(event, aliceVisit), { state: "active", memberId: alice });
});

test("an upload outlives the time limit of other requests, and ends with the session", async t => {
    const bytes = Buffer.from("hello"), sha256 = createHash("sha256").update(bytes).digest("hex");
    const input = { nonce: "upload-1", data: bytes.toString("base64"), filename: "hello.txt", contentType: "text/plain" };
    const attachment = { id: "att-" + sha256, sha256, channelId: "general", size: 5, data: input.data, filename: input.filename,
        contentType: input.contentType, createdAt: "2026-01-02T03:04:05.123Z" };
    const options = { attachment: () => [200, { attachment }], delay: base + "/attachments" };
    const { event } = await signedIn(t, options);
    const limits = [];
    t.mock.method(AbortSignal, "timeout", () => {
        const controller = new AbortController();
        limits.push(controller);
        return controller.signal;
    });
    async function begin() {
        const sending = native.attachmentUpload(event, address, origin, id, "general", input, aliceVisit);
        sending.catch(() => {});
        for (let i = 0; i < 10; i++) await setImmediate();
        assert.ok(await native.attachmentProgress(event, aliceVisit, ["upload-1"]));
        return { sending };
    }
    const first = await begin();
    for (const limit of limits) limit.abort();
    options.release();
    assert.deepEqual(await first.sending, attachment);

    const second = await begin();
    const ended = assert.rejects(second.sending);
    assert.equal(await native.signOut(event, aliceVisit), true);
    await ended;
    assert.equal(await native.attachmentProgress(event, aliceVisit, ["upload-1"]), null);
});

test("a session with too little time left is renewed before an upload, not during it", async t => {
    const input = { nonce: "upload-1", data: "aGVsbG8=", filename: "hello.txt", contentType: "text/plain" };
    const { state, event } = await signedIn(t, { attachment: () => [503, {}], grant: { remaining_ms: 900_000 } });
    const wall = Date.now(), monotonic = performance.now();
    let later = 0;
    t.mock.method(Date, "now", () => wall + later);
    t.mock.method(performance, "now", () => monotonic + later);
    const upload = async () => {
        // The member directory is older than its own time limit by now.
        await native.community(event, address, aliceVisit);
        const start = state.requests.length;
        await assert.rejects(native.attachmentUpload(event, address, origin, id, "general", input, aliceVisit));
        return state.requests.slice(start).map(({ method, path }) => method + " " + path.slice(base.length));
    };
    later = 7.5 * 60_000;
    assert.deepEqual(await upload(), ["POST /attachments"]);
    later = 8.5 * 60_000;
    assert.deepEqual(await upload(), ["POST /membership/session/renew", "POST /attachments"]);
});

test("attachment route validation runs before the desktop sends a credential", async t => {
    const { state, event } = await signedIn(t, { attachment: () => assert.fail("Unexpected request") });
    const start = state.requests.length;
    const path = base + "/attachments";
    const attachmentId = "att-" + "a".repeat(64);
    const input = { nonce: "upload-1", data: "aGVsbG8=", filename: "hello.txt", contentType: "text/plain" };
    const body = { ...input, channel: "general" };
    assert.equal(allowedMemberRequest(id, "POST", path, body), true);
    assert.equal(allowedMemberRequest(id, "GET", path + "/" + attachmentId), true);
    assert.equal(allowedMemberRequest(id, "GET", path + "/" + attachmentId + "?raw=1"), false);
    assert.equal(allowedMemberRequest(id, "GET", path + "/" + attachmentId, body), false);
    assert.equal(allowedMemberRequest(id, "POST", path, { ...body, extra: true }), false);
    assert.equal(allowedMemberRequest(id, "POST", path, { ...body, data: "aGVsbG9=" }), false);
    await assert.rejects(native.attachmentUpload(event, address, origin, id, "missing", input, aliceVisit), /Attachment upload is not permitted/);
    await assert.rejects(native.attachmentUpload(event, address, origin, id, "general", { ...input, data: "aGVsbG9=" }, aliceVisit), /Invalid attachment data/);
    await assert.rejects(native.attachmentGet(event, address, origin, id, "att-bad", aliceVisit), /Invalid attachment identifier/);
    await assert.rejects(native.attachmentGet(event, address, origin, id, attachmentId), /Membership required/);
    assert.equal(state.requests.length, start);
});

test("files are not sent to a channel that refuses them", async t => {
    const { state, event } = await signedIn(t, {
        attachment: () => assert.fail("Unexpected upload"), messageAttachments: () => assert.fail("Unexpected post"),
        historyPagination: true, canAttach: false
    });
    await native.community(event, address, aliceVisit);
    const start = state.requests.length;
    const input = { nonce: "upload-1", data: "aGVsbG8=", filename: "hello.txt", contentType: "text/plain" };
    await assert.rejects(native.attachmentUpload(event, address, origin, id, "general", input, aliceVisit), /Attachment upload is not permitted/);
    await assert.rejects(native.send(event, address, origin, id, "general", "", "message-1", undefined, undefined, aliceVisit,
        ["att-" + "a".repeat(64)]), /Attachments are not permitted/);
    assert.equal(state.requests.length, start);
    assert.deepEqual(await native.status(event, aliceVisit), { state: "active", memberId: alice });
});

test("member messages opt in to attachment history and bind acknowledgements to requested IDs", async t => {
    const file = { id: "att-" + "a".repeat(64), filename: "memo.txt", contentType: "text/plain", size: 5,
        sha256: createHash("sha256").update("hello").digest("hex") };
    const row = { id: "msg-1", authorId: alice, content: "", createdAt: "2026-01-02T03:04:05.123Z", attachments: [file] };
    const path = "/v1/channels/general/messages";
    const body = { nonce: "message-1", content: "", attachments: [file.id] };
    const upload = { nonce: "upload-1", filename: file.filename, contentType: file.contentType, data: "aGVsbG8=" };
    const uploaded = { ...file, channelId: "general", data: upload.data, createdAt: row.createdAt };
    let reply = row;
    const { state, event } = await signedIn(t, {
        attachment(request) {
            if (request.method === "POST") assert.deepEqual(request.body, { ...upload, channel: "general", scoped: true });
            else assert.equal(request.path, base + "/attachments/" + file.id);
            return [200, { attachment: uploaded }];
        },
        messageAttachments(input, member) {
            assert.deepEqual(input, body);
            assert.equal(member, alice);
            return [200, reply];
        },
        historyPagination: true,
        historyPage(query) {
            assert.equal(query, "limit=50&attachments=1");
            return { messages: [reply], authors: [alice], nextCursor: null };
        }
    });
    const send = () => native.send(event, address, origin, id, "general", "", body.nonce, undefined, undefined, aliceVisit, [file.id]);
    const history = () => native.history(event, address, origin, id, "general", aliceVisit);
    assert.deepEqual(await native.attachmentUpload(event, address, origin, id, "general", upload, aliceVisit), uploaded);
    const start = state.requests.length;
    assert.deepEqual(await send(), row);
    assert.deepEqual((await history()).messages, [row]);
    const [post, list] = state.requests.slice(start);
    assert.deepEqual({ path: post.path, body: post.body }, { path, body });
    assert.equal(state.sessions.get(post.auth), alice);
    assert.equal(list.auth, post.auth);
    assert.deepEqual(await native.attachmentGet(event, address, origin, id, file.id, aliceVisit), uploaded);
    assert.equal(allowedMemberRequest(id, "GET", path + "?limit=50&attachments=1"), true);
    assert.equal(allowedMemberRequest(id, "GET", path + "?limit=50&attachments=1&attachments=1"), false);
    assert.equal(allowedMemberRequest(id, "POST", path, { ...body, attachments: [file.id, file.id] }), false);
    reply = { ...row, attachments: [{ ...file, id: "att-" + "b".repeat(64) }] };
    await assert.rejects(send(), /Unexpected message acknowledgement/);
    reply = { ...row, attachments: [{ ...file, data: "aGVsbG8=" }] };
    await assert.rejects(history(), /Invalid message attachment/);
});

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
    const privatePosted = await native.forumPost(event, address, origin, id, "help", validPrivatePost, aliceVisit);
    assert.equal(privatePosted.thread.visibility, "private");
    const privateDetail = await native.forumThread(event, address, origin, id, "help", privatePosted.thread.id, aliceVisit);
    assert.equal(privateDetail.thread.visibility, "private");
    const privateList = await native.forumList(event, address, origin, id, "help", aliceVisit, { visibility: "private" });
    assert.deepEqual(privateList.threads.map(entry => entry.thread.id), [privatePosted.thread.id]);
    const publicList = await native.forumList(event, address, origin, id, "help", aliceVisit, { visibility: "public" });
    assert.deepEqual(publicList.threads.map(entry => entry.thread.id), ["thread-1", posted.thread.id]);

    const used = requests.slice(before);
    assert.deepEqual(used.map(({ method, path }) => [method, path]), [
        ["GET", base + "/forums/help/threads?tag=bug&sort=created&limit=10"],
        ["GET", base + "/threads/thread-1"],
        ["POST", base + "/forums/help/threads"],
        ["POST", base + "/threads/thread-1/messages"],
        ["PATCH", base + "/threads/thread-1"],
        ["POST", base + "/forums/help/threads"],
        ["GET", base + "/threads/" + privatePosted.thread.id],
        ["GET", base + "/forums/help/threads?visibility=private"],
        ["GET", base + "/forums/help/threads?visibility=public"]
    ]);
    assert.ok(used.every(({ auth }) => sessions.get(auth) === alice));
    assert.deepEqual(used[2].body, validPost);
    assert.deepEqual(used[3].body, validReply);
    assert.deepEqual(used[4].body, validUpdate);
    assert.deepEqual(used[5].body, validPrivatePost);
});

test("private forum threads stay hidden from another member without revoking its session", async t => {
    const { state, event } = await signedIn(t, { forum: true });
    const privatePosted = await native.forumPost(event, address, origin, id, "help", validPrivatePost, aliceVisit);
    await joinVisitor(event, bobVisit, "102", bob);
    const before = state.requests.length;
    assert.equal(await native.forumThread(event, address, origin, id, "help", privatePosted.thread.id, bobVisit), "missing");
    assert.equal(state.requests.length, before + 1);
    assert.deepEqual(await native.status(event, bobVisit), { state: "active", memberId: bob });
    assert.deepEqual(await native.forumList(event, address, origin, id, "help", bobVisit, { visibility: "private" }),
        { threads: [], nextCursor: null });
    const publicList = await native.forumList(event, address, origin, id, "help", bobVisit);
    assert.deepEqual(publicList.threads.map(entry => entry.thread.id), ["thread-1"]);
    assert.ok(state.requests.slice(before).every(({ auth }) => state.sessions.get(auth) === bob));
});

test("member route guard rejects arbitrary paths, wrong methods, malformed queries and invalid bodies", () => {
    const forumList = base + "/forums/help/threads";
    const forumThread = base + "/threads/thread-1";
    const forumReply = forumThread + "/messages";
    const channelMessages = "/v1/channels/general/messages";
    for (const [method, path, body] of [
        ["GET", base + "/channels", undefined],
        ["POST", base + "/voice/admit", { channel_id: "voice", seat: "listen" }],
        ["POST", base + "/voice/grant", { lease: "a".repeat(43) }],
        ["POST", base + "/voice/renew", { lease: "a".repeat(43) }],
        ["DELETE", base + "/voice/lease", { lease: "a".repeat(43) }],
        ["GET", channelMessages, undefined],
        ["POST", channelMessages, { nonce: "n", content: "c" }],
        ["GET", forumList, undefined],
        ["GET", forumList + "?tag=bug&sort=latest&limit=50", undefined],
        ["GET", forumList + "?archived=true", undefined],
        ["GET", forumList + "?tag=bug&archived=false", undefined],
        ["GET", forumList + "?visibility=public", undefined],
        ["GET", forumList + "?tag=bug&visibility=private&archived=false", undefined],
        ["GET", forumThread, undefined],
        ["POST", forumList, validPost],
        ["POST", forumList, validPrivatePost],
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
        ["GET", forumList + "?visibility=secret", undefined],
        ["GET", forumList + "?visibility=", undefined],
        ["GET", forumList + "?visibility=public&visibility=private", undefined],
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
        ["POST", forumList, { ...validPost, visibility: "secret" }],
        ["POST", forumList, { ...validPost, visibility: null }],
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
    assert.equal(allowedMemberRequest(id, "POST", base + "/voice/admit", { channel_id: "voice", seat: "admin" }), false);
    assert.equal(allowedMemberRequest(id, "POST", base + "/voice/renew", { lease: "a".repeat(42) }), false);
    assert.equal(allowedMemberRequest(id, "GET", base + "/voice/grant", { lease: "a".repeat(43) }), false);
    assert.equal(allowedMemberRequest(id, "DELETE", base + "/voice/renew", { lease: "a".repeat(43) }), false);
    assert.equal(allowedMemberRequest(id, "POST", base + "/voice/lease", { lease: "a".repeat(43) }), false);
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
        () => native.forumList(event, address, origin, id, "help", aliceVisit, { visibility: "secret" }),
        () => native.forumList(event, address, origin, id, "help", aliceVisit, { visibility: null }),
        () => native.forumList(event, address, origin, id, "help", aliceVisit, { extra: true }),
        () => native.forumThread(event, address, origin, id, "help", "thread-0", aliceVisit),
        () => native.forumThread(event, address, origin, id, "help", "thread-9223372036854775808", aliceVisit),
        () => native.forumPost(event, address, origin, id, "help", { ...validPost, extra: true }, aliceVisit),
        () => native.forumPost(event, address, origin, id, "help", { ...validPost, visibility: "secret" }, aliceVisit),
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

test("a refused forum or thread keeps the session; only a 401 ends it", async t => {
    let status = 403;
    const { state, event } = await signedIn(t, { forum: true, refuse: () => [status, { error: "Refused" }] });
    const read = [
        () => native.forumList(event, address, origin, id, "help", aliceVisit),
        // As older hosts answer for a thread in a hidden forum.
        () => native.forumThread(event, address, origin, id, "help", "thread-1", aliceVisit)
    ];
    const before = state.requests.length;
    for (const call of read) {
        assert.equal(await call(), "revoked");
        assert.deepEqual(await native.status(event, aliceVisit), { state: "active", memberId: alice });
    }
    assert.equal(state.requests.length, before + read.length);
    status = 401;
    assert.equal(await read[0](), "revoked");
    assert.deepEqual(await native.status(event, aliceVisit), { state: "disconnected" });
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

test("a denied forum write keeps the session; only a 401 ends it", async t => {
    // The directory still offers moderation after the server has withdrawn it.
    const { state, event } = await signedIn(t, { forum: { canModerate: true, postStatus: 403 }, moderators: [bob] });
    const moderator = { sender: new EventEmitter() };
    await joinVisitor(moderator, bobVisit, "102", bob);
    await native.forumUpdate(moderator, address, origin, id, "help", "thread-1", validUpdate, bobVisit);
    const reply = () => native.forumReply(event, address, origin, id, "help", "thread-1", validReply, aliceVisit);
    for (const write of [
        reply,
        () => native.forumUpdate(event, address, origin, id, "help", "thread-1", validUpdate, aliceVisit),
        () => native.forumPost(event, address, origin, id, "help", validPost, aliceVisit)
    ]) {
        await assert.rejects(write(), /Unexpected HTTP status 403/);
        assert.deepEqual(await native.status(event, aliceVisit), { state: "active", memberId: alice });
    }
    assert.equal((await native.forumThread(event, address, origin, id, "help", "thread-1", aliceVisit)).thread.locked, true);
    state.sessions.clear();
    await assert.rejects(reply(), /Member access revoked/);
    assert.deepEqual(await native.status(event, aliceVisit), { state: "disconnected" });
});

test("a cursor the host no longer accepts comes back as expired and keeps the session", async t => {
    let status = 400;
    const { state, event } = await signedIn(t, { forum: true, forumPage: () => [status, { error: "Bad Request" }] });
    const cursor = "ftc1.AAAAAAAAADM." + "A".repeat(43);
    const read = token => native.forumThread(event, address, origin, id, "help", "thread-1", aliceVisit, token);
    assert.equal(await read(cursor), "expired");
    assert.equal(state.requests.at(-1).path, base + "/threads/thread-1?limit=50&cursor=" + cursor);
    await assert.rejects(read(), /Forum request failed/);
    status = 503;
    await assert.rejects(read(cursor), /Forum request failed/);
    status = 404;
    assert.deepEqual([await read(), await read(cursor)], ["missing", "missing"]);
    assert.deepEqual(await native.status(event, aliceVisit), { state: "active", memberId: alice });
});
