import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime, modules } from "./componentRuntime.mjs";

const { createChat } = modules["./chat"];
const { createViewIds } = modules["./viewIds"];

// Two operators answer with the same IDs everywhere, for the community, channel,
// members and messages. A host chooses its IDs, so the client cannot prevent it.
const ids = { guest: "10000001", author: "10000002", channel: "20000001", parent: "30000001", reply: "30000002" };
const member = (id, discordId, name) => ({ id, discordId, name, role: "Guest", color: "#123456" });
const directory = {
    channels: [{ id: "general", discordId: ids.channel, name: "general", type: "text", category: "Games", topic: "" }],
    members: [member("guest", ids.guest, "Lab guest"), member("mina", ids.author, "Mina")]
};
const row = (id, local, author, name, content) => ({
    id, intercord_id: local, channel_id: ids.channel, type: 0, content, timestamp: "2026-01-01T00:00:00Z", edited_timestamp: null,
    author: { id: author, username: author === ids.guest ? "guest" : "mina", global_name: name, discriminator: "0", avatar: null },
    flags: 0, mentions: [], mention_roles: [], attachments: [], embeds: [], mention_everyone: false
});

async function read(host) {
    const chat = createChat(() => ({
        canSend: true,
        async request(_hostname, path) {
            if (path === "/.well-known/communities") {
                return { version: 1, origin: "https://" + host, default: "games", communities: { games: "retro" } };
            }
            if (path === "/v1/communities/retro") return { id: "retro", name: "Games" };
            if (path === "/v1/communities/retro/channels") return directory;
            return [{
                ...row(ids.reply, "m-2", ids.guest, "Lab guest", "Reply on " + host), type: 19,
                message_reference: { channel_id: ids.channel, message_id: ids.parent, intercord_id: "m-1" }
            }, row(ids.parent, "m-1", ids.author, "Mina", "Post on " + host)];
        }
    }));
    const server = await chat.community(host);
    return { server, messages: await chat.history(host, server.origin, server.id, "general") };
}

// Draws one host's rows with the plugin's own code and returns what Discord's
// row, quote, channel and message records receive.
function draw({ server, messages }, view) {
    const given = [];
    const take = name => props => {
        given.push({ name, id: props.id, groupId: props.groupId, message: props.message ?? props.baseMessage, channel: props.channel,
            quoted: props.referencedMessage?.message });
        return props.intercord?.reply ?? null;
    };
    const runtime = createRuntime();
    const { DiscordMessage } = runtime.load("DiscordMessage.tsx", "DiscordMessage", {
        ChatMessage: take("row"), getUserSettingLazy: () => ({ useSetting: () => false }),
        findComponentByCodeLazy: code => code === "isReplyAuthorBlocked:" ? take("quote") : () => null,
        findByCodeLazy: () => record => record, findByPropsLazy: () => ({ LOADED: 0, DELETED: 1 }),
        IconUtils: { getDefaultAvatarURL: () => "avatar" }
    });
    const { useChannelRecord } = runtime.load("ChannelView.tsx", "useChannelRecord", { findByCodeLazy: () => record => record });
    const person = id => server.members.find(entry => entry.id === id);
    function Rows() {
        const channel = useChannelRecord(server.channels[0], view);
        return messages.map(message => {
            const parent = messages.find(({ id }) => id === message.replyTo);
            return runtime.element(DiscordMessage, {
                key: message.id, ids: view, channel, message, member: person(message.authorId), groupId: message.id,
                parent, parentMember: parent && person(parent.authorId), find() {}
            });
        });
    }
    runtime.render(Rows, {});
    return given;
}

test("rows of two hosts with identical IDs share no ID, and Discord's components see none of the hosts'", async () => {
    const [one, two] = [await read("one.example"), await read("two.example")];
    assert.deepEqual(one.messages.map(message => [message.id, message.discordId]), two.messages.map(message => [message.id, message.discordId]));
    const views = [createViewIds(), createViewIds()];
    const [first, second] = [draw(one, views[0]), draw(two, views[1])];
    for (const [rows, host] of [[first, "one.example"], [second, "two.example"]]) {
        assert.deepEqual(rows.map(({ name, message }) => [name, message.content]),
            [["row", "Post on " + host], ["row", "Reply on " + host], ["quote", "Reply on " + host]]);
        assert.equal(rows[2].quoted.content, "Post on " + host);
        assert.equal(rows[2].quoted.id, rows[0].message.id, "a quote shows the row it answers");
        const text = JSON.stringify(rows);
        for (const id of [...Object.values(ids), "m-1", "m-2"]) assert.ok(!text.includes(id), id + " reached a Discord component");
    }
    const used = rows => new Set(rows.flatMap(({ message, channel, quoted }) =>
        [message, quoted].filter(Boolean).flatMap(record => [record.id, record.channel_id, record.author.id]).concat(channel.id, channel.guild_id)));
    const [a, b] = [used(first), used(second)];
    assert.equal(a.size, 6);
    assert.equal(a.intersection(b).size, 0);
});
