import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import { createViewIds } from "../plugin/viewIds.ts";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { createChat, canPost } = await import("../plugin/chat.ts");
hooks.deregister();

const address = "games.example";
const discovery = { version: 1, origin: "https://chat.example", default: "games", communities: { games: "main" } };
const guildSnapshot = { version: 1, id: "18446744073709551615" };
const metadata = { id: "main", name: "Games", guildSnapshot };
const path = "/api/v10/guilds/" + guildSnapshot.id;
const everyone = {
    id: guildSnapshot.id, intercord_id: "everyone", name: "@everyone", position: 0,
    color: 0, intercord_color: null, hoist: false, permissions: "66560"
};
const mod = {
    ...everyone, id: "2", intercord_id: "mod", name: "Mod", position: 1, color: 255, intercord_color: "#0000FF", hoist: true
};
const user = { id: "3", username: "guest", global_name: "Guest", avatar: null, discriminator: "0" };
const category = {
    id: "4", guild_id: guildSnapshot.id, name: "Community", type: 4, parent_id: null, permission_overwrites: [], position: 0
};
const general = {
    id: "5", guild_id: guildSnapshot.id, intercord_id: "general", name: "general", topic: "", type: 0, parent_id: "4",
    permission_overwrites: [{ id: "2", type: 0, allow: "0", deny: "2048" }, { id: "3", type: 1, allow: "2048", deny: "0" }],
    intercord_latest_message_id: "msg", intercord_public_permissions: "66560", intercord_guest_permissions: "68608", position: 1
};
const news = { ...general, id: "6", intercord_id: "news", name: "news", type: 5, intercord_latest_message_id: null, position: 2 };
const hidden = { ...general, id: "7", intercord_id: "private", intercord_public_permissions: "0", position: 3 };
const guild = {
    id: guildSnapshot.id, name: "Games", intercord_id: "main", intercord_version: 1, owner_id: "3",
    roles: [everyone, mod], members: [{ user, roles: ["2"] }], channels: [news, general, category, hidden]
};

function fixture(...replies) {
    const requests = [];
    const chat = createChat(() => ({
        canSend: true,
        async request(host, path, limit) {
            requests.push({ host, path, limit });
            const doc = replies.shift();
            if (doc instanceof Error) throw doc;
            return doc;
        }
    }));
    return { chat, requests };
}

test("loads the negotiated snapshot, resolves references by type and preserves local write IDs", async () => {
    const ack = { id: "msg", authorId: "guest", content: "Hi", createdAt: "2026-01-01T00:00:00Z" };
    const { chat, requests } = fixture(discovery, metadata, guild, [], ack);
    const server = await chat.community(address);
    assert.deepEqual(server.guildSnapshot, guildSnapshot);
    assert.deepEqual(requests[2], { host: "chat.example", path, limit: 1024 * 1024 });
    assert.deepEqual(server.roles.map(r => r.discordId), ["2", guildSnapshot.id]);
    assert.equal(server.ownerId, "guest");
    assert.equal(server.members[0].discordId, "3");
    assert.equal(server.members[0].roleId, "mod");
    assert.equal(server.members[0].color, "#0000FF");
    assert.deepEqual(server.channels.map(c => c.id), ["general", "news"]);
    const [text, announcement] = server.channels;
    assert.equal(text.category, "Community");
    assert.equal(text.categoryId, "4");
    assert.equal(text.discordId, "5");
    assert.equal(text.latestMessageId, "msg");
    assert.equal(announcement.latestMessageId, undefined);
    assert.equal(canPost(text), true);
    assert.equal(canPost(announcement), false);
    assert.deepEqual(text.permissionOverwrites, [
        { id: "mod", type: "role", allow: "0", deny: "2048" },
        { id: "guest", type: "member", allow: "2048", deny: "0" }
    ]);
    const args = [address, discovery.origin, "main"];
    await assert.rejects(chat.history(...args, "private"), /Unknown channel/);
    await chat.history(...args, "general");
    await chat.send(...args, "general", "Hi", "nonce");
    assert.deepEqual(requests.slice(3).map(r => r.path), ["/api/v10/channels/5/messages?limit=50", "/v1/channels/general/messages"]);
});

test("unsupported or malformed advertisements stop before either directory endpoint", async () => {
    for (const value of [null, {}, { version: 2, id: "1" }, ...[0, "0", "01", "1/2", "18446744073709551616"].map(id => ({ version: 1, id }))]) {
        const { chat, requests } = fixture(discovery, { ...metadata, guildSnapshot: value });
        await assert.rejects(chat.community(address));
        assert.equal(requests.length, 2);
    }
});

test("a denied or invalid snapshot never retries v1 or installs a partial directory", async () => {
    const invalid = [
        new Error("403"), { ...guild, id: "1" }, { ...guild, name: "Other" }, { ...guild, intercord_version: 2 },
        { ...guild, intercord_id: "other" }, { ...guild, owner_id: "2" },
        ...[{ id: "3" }, { color: 0 }, { intercord_id: "everyone" }, { position: 0 }].map(fields =>
            ({ ...guild, roles: [everyone, { ...mod, ...fields }] })),
        { ...guild, roles: [{ ...everyone, id: "1" }, mod] },
        ...[["3"], ["2", "2"], [guild.id]].map(roles => ({ ...guild, members: [{ user, roles }] })),
        { ...guild, members: [{ user: { ...user, avatar: "url" }, roles: [] }] },
        { ...guild, channels: [{ ...category, parent_id: "4" }] },
        { ...guild, channels: [{ ...category, permission_overwrites: general.permission_overwrites }] },
        ...[{ guild_id: "1" }, { id: "4" }, { position: 0 }, { position: 2 }, { parent_id: "5" },
            { type: 2 }, { intercord_latest_message_id: "../" }, { intercord_guest_permissions: "-1" },
            ...[{ type: 1, id: "2" }, { type: 0, id: "3" }, { type: 2, id: "2" }, { type: 0, id: "2", allow: "8" }]
                .map(fields => ({ permission_overwrites: [{ allow: "0", deny: "0", ...fields }] }))
        ].map(fields => ({ ...guild, channels: [category, { ...general, ...fields }] }))
    ];
    for (const response of invalid) {
        const { chat, requests } = fixture(discovery, metadata, response);
        await assert.rejects(chat.community(address), JSON.stringify(response));
        await assert.rejects(chat.history(address, discovery.origin, "main", "general"), /Unverified/);
        assert.deepEqual(requests.slice(2).map(r => r.path), [path]);
    }
});

test("expired snapshots cannot switch guilds or downgrade before a write", async t => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    for (const next of [{ id: "main", name: "Games" }, { ...metadata, guildSnapshot: { version: 1, id: "1" } }]) {
        const { chat, requests } = fixture(discovery, metadata, guild, discovery, next);
        await chat.community(address);
        now += 300_000;
        await assert.rejects(chat.send(address, discovery.origin, "main", "general", "Hi", "nonce"), /identity changed/);
        assert.equal(requests.length, 5);
    }
});

test("overlapping local and wire IDs remain bound to their own host", async () => {
    const other = { ...discovery, origin: "https://another.example" };
    const second = { ...guild, members: [{ user: { ...user, username: "another" }, roles: [] }] };
    const { chat, requests } = fixture(discovery, metadata, guild, other, metadata, second, [], []);
    const a = await chat.community(address);
    const b = await chat.community("other.example");
    assert.equal(a.ownerId, "guest");
    assert.equal(b.ownerId, "another");
    await assert.rejects(chat.history(address, b.origin, "main", "general"), /Unverified/);
    await chat.history(address, a.origin, "main", "general");
    await chat.history("other.example", b.origin, "main", "general");
    assert.deepEqual(requests.slice(6).map(r => r.host), ["chat.example", "another.example"]);
});

test("matching snapshot IDs keep history authors, role presentation and visibility host-local", async () => {
    const other = { ...discovery, origin: "https://another.example" };
    const otherUser = { ...user, global_name: "Arcade Guest" };
    const second = {
        ...guild,
        roles: [everyone, { ...mod, color: 0, intercord_color: "#000000", hoist: false }],
        members: [{ user: otherUser, roles: [mod.id] }],
        channels: [category, general, { ...news, intercord_public_permissions: "0" }]
    };
    const message = {
        id: "9007199254740993", intercord_id: "msg", channel_id: general.id, author: user,
        type: 0, content: "Hello", timestamp: "2026-01-01T00:00:00Z", edited_timestamp: null,
        flags: 0, mentions: [], mention_roles: [], attachments: [], embeds: [], mention_everyone: false
    };
    const otherMessage = { ...message, author: otherUser, content: "Hi" };
    const { chat, requests } = fixture(discovery, metadata, guild, other, metadata, second,
        [otherMessage], [message], [message], [otherMessage], []);
    const a = await chat.community(address);
    const b = await chat.community("other.example");
    const member = server => [server.members[0].roleId, server.members[0].color];
    assert.deepEqual(member(a), ["mod", "#0000FF"]);
    assert.deepEqual(member(b), ["everyone", "#C0C5CE"]);

    const first = [address, a.origin, a.id];
    const next = ["other.example", b.origin, b.id];
    await assert.rejects(chat.history(...next, "news"), /Unknown channel/);
    // The wire and local IDs all match. Only the host's own roster can validate the author.
    await assert.rejects(chat.history(...first, "general"), /Invalid Discord author/);
    await assert.rejects(chat.history(...next, "general"), /Invalid Discord author/);
    assert.equal((await chat.history(...first, "general"))[0].content, "Hello");
    assert.equal((await chat.history(...next, "general"))[0].content, "Hi");
    assert.deepEqual(await chat.history(...first, "news"), []);
    assert.deepEqual(requests.slice(6).map(r => [r.host, r.path]), [
        ["chat.example", "/api/v10/channels/5/messages?limit=50"],
        ["another.example", "/api/v10/channels/5/messages?limit=50"],
        ["chat.example", "/api/v10/channels/5/messages?limit=50"],
        ["another.example", "/api/v10/channels/5/messages?limit=50"],
        ["chat.example", "/api/v10/channels/6/messages?limit=50"]
    ]);
});

test("member rows and role pills keep hoists, colors and IDs local to each snapshot view", async () => {
    const member = { ...mod, intercord_id: "member", name: "Team", position: 2, color: 0x9DA9FF, intercord_color: "#9DA9FF" };
    const owner = { ...mod, id: "8", intercord_id: "owner", name: "Team", position: 4 };
    const speedrunner = {
        ...mod, id: "9", intercord_id: "speedrunner", name: "Speedrunner", position: 5, hoist: false,
        color: 0xFDB301, intercord_color: "#FDB301"
    };
    const roster = {
        ...guild, owner_id: "12", roles: [everyone, member, owner, speedrunner],
        members: [
            { user, roles: [] },
            { user: { ...user, id: "10", username: "ren", global_name: "Player 10" }, roles: [member.id] },
            { user: { ...user, id: "11", username: "kit", global_name: "Player 2" }, roles: [member.id, speedrunner.id] },
            { user: { ...user, id: "12", username: "mina", global_name: "Mina" }, roles: [member.id, owner.id] }
        ]
    };
    const second = { ...roster, roles: [everyone, member, owner, { ...speedrunner, color: 0x123456, intercord_color: "#123456" }] };
    const { chat } = fixture(discovery, metadata, roster, { ...discovery, origin: "https://another.example" }, metadata, second);
    const first = await chat.community(address);
    const other = await chat.community("other.example");

    // Invoke the plugin's list and popout callbacks, stopping at the props supplied to Discord.
    const host = {
        findComponentByCodeLazy: key => key, findByCodeLazy: () => () => ({}), findCssClassesLazy: () => ({}),
        classes: () => "", useMemo: make => make(), useCallback: fn => fn, useRef: () => ({}), useStateFromStores: () => false,
        useCanModerate: () => false, useMemberRoleItems: () => [], canRemoveFromThread: () => false, threadRemovalItem: () => null, canChangeOwnership: () => false
    };
    const React = { createElement: (type, props, ...children) => ({ type, ...props, children }) };
    function load(file, modules = {}) {
        const source = readFileSync(new URL("../plugin/" + file, import.meta.url), "utf8");
        const { outputText } = ts.transpileModule(source, {
            fileName: file,
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React }
        });
        const exports = {};
        runInNewContext(outputText, { exports, React, require: name => modules[name] ?? host });
        return exports;
    }
    const list = load("MemberList.tsx", {
        "./MemberRoles": load("MemberRoles.tsx"),
        "./listNavigator": { useListItem: () => ({}), useRowNavigator: () => ({}), useKeptFocus: () => {} }
    });
    let view;
    list.bindMemberList(function () { view = this; });
    function check(server, ids, color) {
        list.MemberList({ people: server.members, ids, channel: server.channels[0] });
        const sections = Array.from(view.props.groups, (_, section) => view.renderSection({ section }));
        assert.deepEqual(sections.map(({ key, children: [group] }) => [key, group.title, group.count]), [
            ["owner", "Team", 1], ["member", "Team", 2], ["everyone", "Members", 1]
        ]);
        function row(section, index) {
            const item = view.renderRow({ section, row: index, rowIndex: index });
            const popout = item.type(item);
            // Discord's own component draws the color.
            const [{ member }] = popout.children[0]({}, { isShown: false }).name.children;
            const slot = popout.renderPopout({ closePopout() {} });
            const pills = slot.type(slot).children[1]?.children?.[0]?.children?.[0];
            return { name: member.name, color: member.color, pills };
        }
        const kit = row(1, 0);
        assert.deepEqual([kit.name, kit.color, row(1, 1).name], ["Player 2", color, "Player 10"]);
        assert.equal(kit.pills.guild.id, ids.guild);
        assert.deepEqual(Array.from(kit.pills.roles, r => [r.id, r.name, r.color]), [
            [ids.role("speedrunner"), "Speedrunner", parseInt(color.slice(1), 16)], [ids.role("member"), "Team", 0x9DA9FF]
        ]);
        assert.equal(row(2, 0).pills, undefined);
        return kit.pills.roles[0].id;
    }
    const ids = createViewIds();
    const initial = check(first, ids, "#FDB301");
    assert.notEqual(check(other, createViewIds(), "#123456"), initial);
    assert.equal(check(first, ids, "#FDB301"), initial);
});
