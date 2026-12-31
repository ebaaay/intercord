import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

import example from "../../../packages/protocol/examples/discovery.json" with { type: "json" };

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { createChat, parseChannels, parseMemberHistoryCursor, parseMemberHistoryPath, ForbiddenResponse, UnauthorizedResponse } =
    await import("../plugin/chat.ts");
const { resolveCommunity } = await import("../plugin/discover.ts");
hooks.deregister();

const metadata = { id: example.communities.retro, name: "Retro Games" };
const address = "games.example/retro";
const args = [address, example.origin, metadata.id];
const legacy = { id: "old", name: "old", category: "Community", topic: "", type: "text" };
const channel = { ...legacy, id: "general", discordId: "18446744073709551615" };
const member = { id: "guest", name: "Guest", discordId: "123", role: "Guest", color: "#112233" };
const directory = { channels: [channel, legacy], members: [member] };
const path = `/api/v10/channels/${channel.discordId}/messages?limit=50`;
const message = {
    id: "9007199254740992", intercord_id: "parent", channel_id: channel.discordId,
    author: { id: member.discordId, username: member.id, global_name: member.name, discriminator: "0", avatar: null },
    type: 0, content: "Hello", timestamp: "2026-01-01T00:00:00Z", edited_timestamp: null,
    flags: 0, mentions: [], mention_roles: [], attachments: [], embeds: [], mention_everyone: false
};
const reply = {
    ...message, id: "9007199254740993", intercord_id: "reply", content: "Hi", type: 19,
    timestamp: "2026-01-01T00:00:01Z", edited_timestamp: "2026-01-01T00:00:01.123Z",
    message_reference: { channel_id: channel.discordId, intercord_id: message.intercord_id, message_id: message.id }
};
const local = { id: "parent", authorId: "guest", content: "Hello", createdAt: message.timestamp };
const localReply = {
    id: "reply", authorId: "guest", content: "Hi", createdAt: reply.timestamp, editedAt: reply.edited_timestamp, replyTo: "parent"
};

async function fixture(...responses) {
    const queue = [example, metadata, directory, ...responses];
    const requests = [];
    const chat = createChat(() => ({
        canSend: true,
        async request(host, path, limit, write) {
            requests.push({ host, path, limit, write });
            const doc = queue.shift();
            if (doc instanceof Error) throw doc;
            return doc;
        }
    }));
    await chat.community(address);
    requests.length = 0;
    return { chat, requests };
}

test("negotiates history per channel and retains local IDs for v1 writes", async () => {
    const { chat, requests } = await fixture([reply, message], [local], localReply, localReply, { id: "reply" });
    const page = await chat.history(...args, channel.id);
    assert.deepEqual(page, [{ ...local, discordId: message.id }, { ...localReply, discordId: reply.id }]);
    assert.deepEqual(requests[0], { path, host: "chat.host.example", limit: 1024 * 1024, write: undefined });
    assert.deepEqual(await chat.history(...args, legacy.id), [local]);
    await chat.send(...args, channel.id, "Hi", "nonce", page[0].id);
    await chat.edit(...args, channel.id, page[1].id, "Hi");
    await chat.remove(...args, channel.id, page[1].id);
    assert.equal(requests[2].write.body.replyTo, "parent");
    assert.deepEqual(requests.slice(1).map(req => req.path), [
        "/v1/channels/old/messages", "/v1/channels/general/messages",
        "/v1/channels/general/messages/reply", "/v1/channels/general/messages/reply"
    ]);
});

test("older pages preserve exact wire IDs and reject overlapping responses", async () => {
    const { chat, requests } = await fixture([message], [reply], []);
    const older = before => chat.history(...args, channel.id, before);
    await assert.rejects(older("1&after=2"), /Invalid Discord ID/);
    await assert.rejects(chat.history(...args, legacy.id, reply.id), /Pagination requires/);
    assert.equal(requests.length, 0);
    assert.deepEqual(await older(reply.id), [{ ...local, discordId: message.id }]);
    assert.equal(requests[0].path, path + "&before=" + reply.id);
    await assert.rejects(older(reply.id), /Invalid message order/);
    assert.deepEqual(await older(message.id), []);
});

test("distinguishes an off-page parent from an explicitly deleted parent", async () => {
    const { chat } = await fixture([reply], [{ ...reply, referenced_message: null }], []);
    assert.deepEqual(await chat.history(...args, channel.id), [{ ...localReply, discordId: reply.id }]);
    assert.deepEqual(await chat.history(...args, channel.id), [{ ...localReply, discordId: reply.id, parentDeleted: true }]);
    assert.deepEqual(await chat.history(...args, channel.id), []);
});

test("a page cannot both list a parent and mark it deleted", async () => {
    const orphan = { ...reply, referenced_message: null };
    const sibling = { ...orphan, id: "9007199254740994", intercord_id: "sibling" };
    const older = { ...message, id: "9007199254740991", intercord_id: "older" };
    const { chat, requests } = await fixture([orphan, message], [sibling, orphan, older]);
    await assert.rejects(chat.history(...args, channel.id), /Deleted reply parent/);
    const page = await chat.history(...args, channel.id);
    assert.deepEqual(page.map(row => [row.id, row.parentDeleted]), [
        ["older", undefined], ["reply", true], ["sibling", true]
    ]);
    assert.deepEqual(requests.map(req => req.path), [path, path]);
});

test("rejects invalid or ambiguous directory identities", () => {
    for (const discordId of [0, 1, "0", "01", "-1", "18446744073709551616", null, "1/2"]) {
        assert.throws(() => parseChannels({ ...directory, channels: [{ ...channel, discordId }] }));
        assert.throws(() => parseChannels({ ...directory, members: [{ ...member, discordId }] }));
    }
    assert.throws(() => parseChannels({ ...directory, members: [member, { ...member, id: "other" }] }));
    const { discordId, ...oldMember } = member;
    assert.throws(() => parseChannels({ ...directory, members: [oldMember] }));
});

test("parses a multi-channel member directory and preserves per-channel send permissions", () => {
    const members = [
        { id: "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", name: "Member aaaaaaaa", role: "Members", color: "#C0C5CE" }
    ];
    const parsed = parseChannels({
        members,
        channels: [
            { id: "general", name: "general", category: "Text channels", topic: "", type: "text", canSend: true },
            { id: "announcements", name: "announcements", category: "News", topic: "", type: "announcement", canSend: false }
        ]
    });

    assert.deepEqual(parsed.channels.map(channel => [channel.id, channel.type, channel.canSend]), [
        ["general", "text", true],
        ["announcements", "announcement", false]
    ]);
});

test("denials and malformed v10 pages fail without a v1 retry", async () => {
    const invalid = [
        new Error("403"), [local], [message, message], [{ ...message, id: "0" }],
        [{ ...message, intercord_id: "../" }], [{ ...message, channel_id: "2" }],
        ...[{ id: "1" }, { username: "other" }, { global_name: "Other" }].map(fields =>
            [{ ...message, author: { ...message.author, ...fields } }]),
        [{ ...message, content: "" }], [{ ...message, edited_timestamp: undefined }],
        [{ ...reply, message_reference: undefined }], [{ ...reply, type: 0 }],
        [{ ...reply, message_reference: { ...reply.message_reference, channel_id: "1" } }],
        [reply, { ...message, id: "3" }], [reply, { ...message, intercord_id: "other" }],
        [message, reply], [{ ...reply, message_reference: { ...reply.message_reference, message_id: "9007199254740994" } }],
        Array.from({ length: 51 }, (_, i) => ({ ...message, id: String(51 - i), intercord_id: String(i) }))
    ];
    const { chat, requests } = await fixture(...invalid);
    for (const response of invalid) await assert.rejects(chat.history(...args, channel.id), JSON.stringify(response));
    assert.deepEqual(requests.map(req => req.path), invalid.map(() => path));
});

const memberId = "m_" + Buffer.alloc(32, 1).toString("base64url");
const departedId = "m_" + Buffer.alloc(32, 2).toString("base64url");
const memberChannel = { id: "general", name: "general", category: "Text channels", topic: "", type: "text", canSend: true };
const memberRecord = { id: memberId, name: "Member " + memberId.slice(2, 10), role: "Members", color: "#C0C5CE" };
const memberMetadata = {
    id: metadata.id, name: metadata.name,
    membership: { version: 1, direct: true }, historyPagination: { version: 1 }
};
const memberMessage = (sequence, authorId = memberId) => ({
    id: "msg-" + sequence, authorId, content: "message " + sequence, createdAt: "2026-01-01T00:00:00.000Z"
});
const memberPage = (messages, authors, nextCursor = null) => ({ messages, authors, nextCursor });
const memberCursor = sequence => {
    const payload = Buffer.alloc(8);
    payload.writeBigInt64BE(BigInt(sequence));
    return "mhc1." + payload.toString("base64url") + "." + Buffer.alloc(32, 1).toString("base64url");
};

async function memberFixture(history = [], extraMetadata = {}) {
    const queue = [example, { ...memberMetadata, ...extraMetadata }, { channels: [memberChannel], members: [memberRecord] }, ...history];
    const requests = [];
    const identity = {
        domain: "games.example", origin: example.origin, id: metadata.id, name: metadata.name,
        direct: true, memberId, current: () => true, trusts: () => true, invalidate() {}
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
    const directory = await chat.community(address);
    requests.length = 0;
    return { chat, requests, directory };
}

test("member history pagination uses exact limit=50, opaque cursors and departed page authors", async () => {
    const rows = Array.from({ length: 50 }, (_, index) => memberMessage(51 + index, index === 5 ? departedId : memberId));
    const first = memberPage(rows, [memberId, departedId], memberCursor(51));
    const older = memberPage([memberMessage(1, departedId), memberMessage(2, memberId)], [departedId, memberId], null);
    const { chat, requests, directory } = await memberFixture([first, older]);
    assert.deepEqual(directory.members.map(entry => entry.id), [memberId]);
    assert.deepEqual(await chat.history(...args, "general"), first);
    assert.deepEqual(requests[0], {
        host: "chat.host.example", path: "/v1/channels/general/messages?limit=50", limit: 1024 * 1024, write: undefined
    });
    assert.deepEqual(await chat.history(...args, "general", memberCursor(51)), older);
    assert.equal(requests[1].path, "/v1/channels/general/messages?limit=50&cursor=" + memberCursor(51));
});

test("member history pagination accepts sequence gaps and rejects malformed pages without fallback", async () => {
    const gap = memberPage([memberMessage(1, memberId), memberMessage(5, departedId)], [memberId, departedId], null);
    const { chat: gapped, requests: gapRequests } = await memberFixture([gap]);
    assert.deepEqual(await gapped.history(...args, "general"), gap);
    assert.deepEqual(gapRequests.map(req => req.path), ["/v1/channels/general/messages?limit=50"]);

    const full = Array.from({ length: 50 }, (_, index) => memberMessage(51 + index));
    const badPages = [
        null, [], "revoked", { messages: [], authors: [] }, { messages: "x", authors: [], nextCursor: null },
        { messages: [], authors: {}, nextCursor: null }, { messages: [], authors: [], nextCursor: 1 },
        { messages: [], authors: [], nextCursor: "bad" }, { messages: [], authors: [], nextCursor: memberCursor(1) },
        { messages: [], authors: [], nextCursor: null, extra: true },
        memberPage([memberMessage(1, memberId, "edited"), { ...memberMessage(1, memberId), editedAt: "2026-01-02T00:00:00.000Z" }], [memberId]),
        memberPage([{ id: "msg-1", authorId: memberId, content: "x" }], [memberId]),
        memberPage([memberMessage(0)], [memberId]), memberPage([{ ...memberMessage(1), id: "msg-01" }], [memberId]),
        memberPage([{ ...memberMessage(1), id: "m-1" }], [memberId]),
        memberPage([{ ...memberMessage(1), authorId: "guest" }], ["guest"]),
        memberPage([{ ...memberMessage(1), content: "" }], [memberId]),
        memberPage([{ ...memberMessage(1), createdAt: "2026-01-01T00:00:00Z" }], [memberId]),
        memberPage([memberMessage(2), memberMessage(1)], [memberId]),
        memberPage([memberMessage(1), memberMessage(1)], [memberId]),
        memberPage([memberMessage(1, departedId)], [memberId]),
        memberPage([memberMessage(1)], [memberId, departedId]),
        memberPage([memberMessage(1)], [memberId, memberId]),
        memberPage(Array.from({ length: 51 }, (_, index) => memberMessage(index + 1)), [memberId]),
        memberPage(full, [memberId], memberCursor(52)),
        memberPage(full, [memberId], memberCursor(51).replace("AAAAAAAAADM", "AAAAAAAAADN"))
    ];
    const { chat, requests } = await memberFixture(badPages);
    for (const page of badPages) await assert.rejects(chat.history(...args, "general"), "expected rejection: " + JSON.stringify(page));
    assert.deepEqual(requests.map(req => req.path), badPages.map(() => "/v1/channels/general/messages?limit=50"));

    const crossing = memberPage([memberMessage(99), memberMessage(100)], [memberId], null);
    const { chat: cursorChat, requests: cursorRequests } = await memberFixture([crossing]);
    await assert.rejects(cursorChat.history(...args, "general", memberCursor(100)), /Invalid message order/);
    assert.deepEqual(cursorRequests.map(req => req.path), ["/v1/channels/general/messages?limit=50&cursor=" + memberCursor(100)]);
});

test("member history pagination maps revocations to revoked without retry or anonymous fallback", async () => {
    for (const failure of [new ForbiddenResponse("403"), new UnauthorizedResponse("401")]) {
        const { chat, requests } = await memberFixture([failure]);
        assert.equal(await chat.history(...args, "general"), "revoked");
        assert.deepEqual(requests.map(req => req.path), ["/v1/channels/general/messages?limit=50"]);
    }
    const { chat, requests } = await memberFixture([new Error("network down")]);
    await assert.rejects(chat.history(...args, "general"), /Community request failed: network down/);
    assert.deepEqual(requests.map(req => req.path), ["/v1/channels/general/messages?limit=50"]);
});

test("member history cursors and paths are canonical, bounded and strictly parsed", () => {
    assert.equal(parseMemberHistoryCursor(memberCursor(1)), 1n);
    assert.equal(parseMemberHistoryCursor(memberCursor(0x7fffffffffffffffn)), 0x7fffffffffffffffn);
    const base = memberCursor(9);
    const [, payload, signature] = base.split(".");
    const highBit = Buffer.alloc(8);
    highBit[0] = 0x80;
    const invalidCursors = [
        "", "0", "msg-1", "mhc1.", base + "=", base + "A", "mhc2." + payload + "." + signature,
        "mhc1." + payload.slice(0, 10) + "." + signature, "mhc1." + payload + "." + signature.slice(0, 42),
        "mhc1." + payload.slice(0, 10) + (payload.endsWith("A") ? "B" : "A") + "." + signature,
        "mhc1." + "AAAAAAAAAAl." + signature, "mhc1." + "AAAAAAAAAAk." + signature.replace(/.$/, "/"),
        memberCursor(0), memberCursor(-1), "mhc1." + highBit.toString("base64url") + "." + signature,
        "mhc1." + "A".repeat(12) + "." + signature, "mhc1." + payload + "." + "A".repeat(44)
    ];
    for (const invalid of invalidCursors) {
        assert.throws(() => parseMemberHistoryCursor(invalid), /Invalid member history cursor/, invalid);
    }

    const token = memberCursor(7);
    assert.deepEqual(parseMemberHistoryPath("/v1/channels/general/messages"), { channel: "general", cursor: undefined });
    assert.deepEqual(parseMemberHistoryPath("/v1/channels/general/messages?limit=50"), { channel: "general", cursor: undefined });
    assert.deepEqual(parseMemberHistoryPath("/v1/channels/general/messages?limit=50&cursor=" + token), { channel: "general", cursor: token });
    assert.deepEqual(parseMemberHistoryPath("/v1/channels/general/messages?cursor=" + token + "&limit=50"), { channel: "general", cursor: token });
    for (const invalid of [
        "/v1/channels/general/messages?", "/v1/channels/general/messages?limit=51", "/v1/channels/general/messages?limit=050",
        "/v1/channels/general/messages?limit=50&limit=50", "/v1/channels/general/messages?limit=50&cursor=",
        "/v1/channels/general/messages?limit=50&cursor=bad", "/v1/channels/general/messages?limit=50&cursor=" + token + "&extra=1",
        "/v1/channels/general/messages?limit=50&before=1", "/v1/channels/general/messages?limit=50&",
        "/v1/channels/general/messages?limit=50#fragment", "/v1/channels//messages?limit=50",
        "/v1/channels/ge/neral/messages?limit=50", "/v1/communities/x/messages?limit=50",
        "/v1/channels/general/messages/extra?limit=50", "/v1/channels/" + "a".repeat(129) + "/messages?limit=50",
        "/v1/channels/general/messages?limit=50&cursor=" + token + "&cursor=" + token
    ]) assert.throws(() => parseMemberHistoryPath(invalid), /Invalid member history/, invalid);
});

test("historyPagination metadata is additive, strict and requires membership", async () => {
    const lookup = metadataDoc => async (host, path) => path === "/.well-known/communities" ? example : metadataDoc;
    const capability = { id: metadata.id, name: metadata.name, membership: { version: 1, direct: true } };
    assert.deepEqual((await resolveCommunity(address, lookup({ ...capability, historyPagination: { version: 1 } }))).historyPagination,
        { version: 1 });
    assert.equal((await resolveCommunity(address, lookup(capability))).historyPagination, undefined);
    for (const invalid of [null, true, 1, "1", [], {}, { version: 2 }, { version: 1, extra: true }, { version: "1" }]) {
        await assert.rejects(resolveCommunity(address, lookup({ ...capability, historyPagination: invalid })), /Unsupported history pagination/);
    }
    assert.deepEqual((await resolveCommunity(address, lookup({ ...capability, readState: { version: 1 } }))).readState, { version: 1 });
    assert.equal((await resolveCommunity(address, lookup(capability))).readState, undefined);
    for (const readState of [null, true, {}, { version: 2 }, { version: 1, extra: true }]) {
        const info = await resolveCommunity(address, lookup({ ...capability, readState }));
        assert.equal(info.readState, undefined, "a later version must not sign members out");
        assert.ok(info.membership);
    }
    assert.equal((await resolveCommunity(address, lookup({ id: metadata.id, name: metadata.name, readState: { version: 1 } }))).readState, undefined);
    assert.deepEqual((await resolveCommunity(address, lookup({ ...capability, memberTyping: { version: 1 } }))).memberTyping, { version: 1 });
    for (const memberTyping of [undefined, null, true, {}, { version: 2 }, { version: 1, extra: true }]) {
        assert.equal((await resolveCommunity(address, lookup({ ...capability, memberTyping }))).memberTyping, undefined);
    }
    const both = { ...capability, readState: { version: 1 } };
    assert.deepEqual((await resolveCommunity(address, lookup({ ...both, unreadNotices: { version: 1 } }))).unreadNotices, { version: 1 });
    for (const unreadNotices of [undefined, null, true, {}, { version: 2 }, { version: 1, extra: true }]) {
        assert.equal((await resolveCommunity(address, lookup({ ...both, unreadNotices }))).unreadNotices, undefined);
    }
    assert.equal((await resolveCommunity(address, lookup({ ...capability, unreadNotices: { version: 1 } }))).unreadNotices, undefined);
    const mentions = { ...both, historyPagination: { version: 1 }, memberMessageActions: { version: 1 }, memberDirectory: { version: 1 }, memberMentions: { version: 1 }, memberMentionCounts: { version: 1 } };
    assert.deepEqual((await resolveCommunity(address, lookup(mentions))).memberMentionCounts, { version: 1 });
    for (const change of [{ memberMentionCounts: undefined }, { memberMentionCounts: { version: 2 } }, { memberMentionCounts: { version: 1, extra: true } },
        { memberMentions: undefined }, { readState: undefined }, { memberDirectory: undefined }]) {
        assert.equal((await resolveCommunity(address, lookup({ ...mentions, ...change }))).memberMentionCounts, undefined);
    }
    assert.deepEqual((await resolveCommunity(address, lookup({ ...capability, auditLog: { version: 1 } }))).auditLog, { version: 1 });
    for (const auditLog of [undefined, true, { version: 2 }, { version: 1, extra: true }]) {
        assert.equal((await resolveCommunity(address, lookup({ ...capability, auditLog }))).auditLog, undefined);
    }
    await assert.rejects(resolveCommunity(address, lookup({ id: metadata.id, name: metadata.name, historyPagination: { version: 1 } })),
        /Unsupported history pagination/);
});

test("operator attachment limits are additive and stay within the protocol ceilings", async () => {
    const lookup = metadataDoc => async (_host, path) => path === "/.well-known/communities" ? example : metadataDoc;
    const capable = {
        ...metadata, membership: { version: 1, direct: true },
        historyPagination: { version: 1 }, messageAttachments: { version: 1 }
    };
    const limits = { maxFileBytes: 1024, maxFilesPerMessage: 2 };
    const valid = { version: 1, ...limits };
    assert.deepEqual((await resolveCommunity(address, lookup({ ...capable, attachmentLimits: valid }))).attachmentLimits, limits);
    assert.equal((await resolveCommunity(address, lookup(capable))).attachmentLimits, undefined);
    for (const invalid of [null, { ...valid, maxFileBytes: 8388609 }, { ...valid, maxFileBytes: 0 },
        { ...valid, maxFilesPerMessage: 5 }, { ...valid, maxFilesPerMessage: 1.5 }, { ...valid, extra: true }]) {
        await assert.rejects(resolveCommunity(address, lookup({ ...capable, attachmentLimits: invalid })), /Unsupported attachment limits/);
    }
    const { messageAttachments: _removed, ...incompatible } = capable;
    await assert.rejects(resolveCommunity(address, lookup({ ...incompatible, attachmentLimits: valid })), /Unsupported attachment limits/);
});
