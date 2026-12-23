import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

import example from "../../../packages/protocol/examples/discovery.json" with { type: "json" };

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { createChat, parseChannels } = await import("../plugin/chat.ts");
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
