import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { createChat } = await import("../plugin/chat.ts");
hooks.deregister();

const address = "games.example";
const discovery = { version: 1, origin: "https://chat.example", default: "games", communities: { games: "main" } };
const metadata = { id: "main", name: "Games", messageActions: { version: 1 } };
const channel = { id: "general", discordId: "9007199254740993", name: "general", type: "text", category: "Games", topic: "" };
const guest = { id: "guest", discordId: "10", name: "Guest", role: "Guest", color: "#123456" };
const directory = {
    channels: [channel, { ...channel, id: "other", discordId: "4" }, { ...channel, id: "news", discordId: "5", type: "announcement" }],
    members: [guest, { ...guest, id: "owner", discordId: "11", name: "Owner" }]
};
const args = [address, discovery.origin, metadata.id, channel.id];
const path = `/api/v10/channels/${channel.discordId}/messages`;
const parent = {
    id: "9007199254740995", intercord_id: "parent", channel_id: channel.discordId,
    author: { id: guest.discordId, username: guest.id, global_name: guest.name, discriminator: "0", avatar: null },
    flags: 0, mentions: [], mention_roles: [], attachments: [], embeds: [], mention_everyone: false,
    timestamp: "2026-01-01T00:00:00Z", edited_timestamp: null, content: "Hello", type: 0
};
const reply = {
    ...parent, id: "9007199254740996", intercord_id: "reply", content: "Hi", type: 19,
    message_reference: { message_id: parent.id, channel_id: channel.discordId, intercord_id: parent.intercord_id }
};
const edited = { ...reply, content: "Updated", edited_timestamp: "2026-01-01T00:01:00Z" };

function fixture(...responses) {
    const requests = [];
    const chat = createChat(() => ({
        canSend: true,
        async request(host, path, limit, write) {
            requests.push({ host, path, limit, write });
            assert.ok(responses.length, "unexpected request");
            const next = responses.shift();
            if (next instanceof Error) throw next;
            return next;
        }
    }));
    return { chat, requests };
}

test("negotiated writes use wire IDs, preserve nonces and replay the edited reply after parent deletion", async () => {
    const { chat, requests } = fixture(discovery, metadata, directory, parent, reply, edited, undefined,
        { ...edited, referenced_message: null }, undefined);
    assert.deepEqual((await chat.community(address)).messageActions, metadata.messageActions);
    const target = await chat.send(...args, "Hello", "first");
    const post = [...args, "Hi", "second", target.id, target.discordId];
    const sent = await chat.send(...post);
    assert.equal(sent.replyTo, target.id);
    assert.equal(sent.discordId, reply.id);
    const updated = await chat.edit(...args, sent.id, "Updated", sent.discordId);
    assert.equal(updated.content, "Updated");
    assert.deepEqual(await chat.remove(...args, target.id, target.discordId), { id: target.id });
    assert.deepEqual(await chat.send(...post), { ...updated, parentDeleted: true });
    assert.deepEqual(await chat.remove(...args, sent.id, sent.discordId), { id: sent.id });
    const writes = requests.slice(3);
    assert.ok(writes.every(r => r.host === "chat.example" && r.limit === 16 * 1024));
    assert.deepEqual(writes.map(r => [r.write.method, r.path]), [
        ["POST", path], ["POST", path], ["PATCH", path + "/" + reply.id],
        ["DELETE", path + "/" + parent.id], ["POST", path], ["DELETE", path + "/" + reply.id]
    ]);
    assert.deepEqual(writes.map(r => r.write.body), [
        { content: "Hello", nonce: "first", enforce_nonce: true },
        { content: "Hi", nonce: "second", enforce_nonce: true, message_reference: { channel_id: channel.discordId, message_id: parent.id } },
        { content: "Updated" }, undefined, writes[1].write.body, undefined
    ]);
});

test("only observed ID pairs in the verified community and channel can be targeted", async () => {
    const { chat, requests } = fixture(discovery, metadata, directory, [parent], discovery, metadata, directory,
        discovery, metadata, directory, undefined);
    await chat.community(address);
    const [target] = await chat.history(...args);
    await chat.community("another.example");
    await assert.rejects(chat.remove("another.example", ...args.slice(1), target.id, target.discordId), /target/);
    await assert.rejects(chat.remove(...args.slice(0, 3), "other", target.id, target.discordId), /target/);
    await assert.rejects(chat.send(...args.slice(0, 3), "news", "Hi", "nonce"), /Read-only/);
    for (const bad of [undefined, "1/2", "0", "18446744073709551616", reply.id]) {
        await assert.rejects(chat.send(...args, "Hi", "nonce", target.id, bad));
        await assert.rejects(chat.edit(...args, target.id, "Changed", bad));
        await assert.rejects(chat.remove(...args, target.id, bad));
    }
    await assert.rejects(chat.send(...args, "Hi", "nonce", undefined, target.discordId), /target/);
    await chat.community(address);
    await chat.remove(...args, target.id, target.discordId);
    assert.equal(requests.filter(r => r.write).length, 1);
});

test("switching operators at the same address clears observed message targets even when all IDs match", async () => {
    const moved = { ...discovery, origin: "https://another.example" };
    const current = [address, moved.origin, metadata.id, channel.id];
    const { chat, requests } = fixture(
        discovery, metadata, directory, [parent],
        moved, metadata, directory, [parent],
        moved, metadata, directory, undefined
    );
    await chat.community(address);
    const [{ id, discordId }] = await chat.history(...args);
    await chat.community(address);

    const before = requests.length;
    await assert.rejects(chat.remove(...args, id, discordId), /Unverified community/);
    await assert.rejects(chat.send(...current, "Hi", "nonce", id, discordId), /Unknown message target/);
    await assert.rejects(chat.edit(...current, id, "Updated", discordId), /Unknown message target/);
    await assert.rejects(chat.remove(...current, id, discordId), /Unknown message target/);
    assert.equal(requests.length, before);

    await chat.history(...current);
    await chat.community(address); // Refreshing the same operator keeps its own observation.
    await chat.remove(...current, id, discordId);
    const messages = requests.filter(r => r.write || r.path.includes("/messages"));
    assert.deepEqual(messages.map(r => [r.host, r.write?.method ?? "GET", r.path]), [
        ["chat.example", "GET", path + "?limit=50"],
        ["another.example", "GET", path + "?limit=50"],
        ["another.example", "DELETE", path + "/" + parent.id]
    ]);
});

test("action denials and inconsistent acknowledgements never fall back to v1", async () => {
    const invalid = [
        new Error("403"), new Error("409"), new Error("410"), undefined, { id: "reply" },
        { ...reply, channel_id: "4" }, { ...reply, content: "Changed" },
        { ...reply, author: { ...reply.author, id: "11", username: "owner", global_name: "Owner" } },
        { ...reply, message_reference: { ...reply.message_reference, message_id: "1" } },
        { ...reply, message_reference: { ...reply.message_reference, intercord_id: "different" } }
    ];
    const { chat, requests } = fixture(discovery, metadata, directory, [reply, parent], ...invalid,
        { ...edited, id: "9007199254740997" }, { ...edited, intercord_id: "different" }, { id: "reply" });
    await chat.community(address);
    await chat.history(...args);
    for (const response of invalid) {
        await assert.rejects(chat.send(...args, "Hi", "nonce", parent.intercord_id, parent.id), JSON.stringify(response));
    }
    for (let i = 0; i < 2; i++) await assert.rejects(chat.edit(...args, reply.intercord_id, "Updated", reply.id), /acknowledgement/);
    await assert.rejects(chat.remove(...args, reply.intercord_id, reply.id), /acknowledgement/);
    const writes = requests.slice(4);
    assert.equal(writes.length, invalid.length + 3);
    assert.ok(writes.every(r => r.path.startsWith(path)));
});

test("invalid action advertisements, missing channel IDs and expired downgrades fail closed", async t => {
    for (const messageActions of [null, 1, {}, { version: "1" }, { version: 2 }]) {
        const { chat } = fixture(discovery, { ...metadata, messageActions });
        await assert.rejects(chat.community(address), /Unsupported message actions/);
    }
    const { discordId, ...legacy } = channel;
    const broken = fixture(discovery, metadata, { ...directory, channels: [legacy] });
    await assert.rejects(broken.chat.community(address), /Missing channel Discord ID/);
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const { chat, requests } = fixture(discovery, metadata, directory, discovery, { id: "main", name: "Games" });
    await chat.community(address);
    now += 300_000;
    await assert.rejects(chat.send(...args, "Hello", "nonce"), /identity changed/);
    await assert.rejects(chat.send(...args, "Hello", "nonce"), /Unverified/);
    assert.ok(requests.every(r => !r.write));
});
