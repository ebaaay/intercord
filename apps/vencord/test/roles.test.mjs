import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

import example from "../../../packages/protocol/examples/discovery.json" with { type: "json" };

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { canAttach, canPost, canRead, createChat, parseChannels } = await import("../plugin/chat.ts");
hooks.deregister();

const read = "66560";
const post = "68608";
const everyone = { id: "everyone", name: "@everyone", position: 0, permissions: read, color: null, hoist: false };
const guest = { id: "guest", name: "Guest", position: 1, permissions: "2048", color: "#C0C5CE", hoist: true };
const member = { ...guest, id: "member", name: "Member", position: 2, color: "#9DA9FF" };
const moderator = { ...member, id: "moderator", name: "Moderator", position: 3, permissions: "10240", color: "#47C9A2" };
const owner = { ...moderator, id: "owner", name: "Owner", position: 4, permissions: "8", color: "#F6B15E" };
const general = {
    id: "general", name: "general", category: "Community", topic: "", type: "text",
    permissionOverwrites: [], publicPermissions: read, guestPermissions: post
};
const denyGuest = { id: "guest", type: "role", allow: "0", deny: "2048" };
const news = {
    ...general, id: "announcements", name: "announcements", type: "announcement",
    guestPermissions: read, permissionOverwrites: [{ ...denyGuest, id: "everyone" }]
};
const directory = {
    roles: [everyone, guest, member, moderator, owner], ownerId: "mina",
    members: [
        { id: "mina", name: "Mina", roleIds: ["member", "owner"] },
        { id: "guest", name: "Lab guest", roleIds: ["guest"] }
    ],
    channels: [general, news]
};

test("orders role assignments by position and derives display group and color independently", () => {
    const badge = { ...member, position: 5, id: "badge", name: "Badge", color: "#123456", hoist: false };
    const sol = { id: "sol", name: "Sol", roleIds: ["member", "badge", "moderator"], role: "Ignored", color: "#888888" };
    const kit = { id: "kit", name: "Kit", roleIds: [] };
    const result = parseChannels({ ...directory, roles: [...directory.roles, badge], members: [...directory.members, sol, kit] });
    assert.equal(result.ownerId, "mina");
    assert.deepEqual(result.roles, [badge, owner, moderator, member, guest, everyone]);
    const [mina, lab, mod, unassigned] = result.members;
    assert.deepEqual(mina.roleIds, ["owner", "member"]);
    assert.deepEqual(mod.roles, [badge, moderator, member]);
    assert.deepEqual([mod.roleId, mod.role, mod.color], ["moderator", "Moderator", badge.color]);
    assert.deepEqual([lab.roleId, lab.role, lab.color], ["guest", "Guest", guest.color]);
    assert.deepEqual([unassigned.roleId, unassigned.role, unassigned.color], ["everyone", "Members", "#C0C5CE"]);
});

test("rejects invalid hierarchy, ownership and role references", () => {
    for (const patch of [
        { roles: directory.roles.slice(1) }, { roles: [...directory.roles, guest] },
        { ownerId: "missing" }, { ownerId: undefined },
        ...[{ position: 0 }, { position: 2 }, { position: 1.5 }, { position: 250 }, { hoist: 1 }, { color: "red" }]
            .map(change => ({ roles: [everyone, { ...guest, ...change }, member, moderator, owner] })),
        ...[["everyone"], ["member", "member"], ["missing"], null]
            .map(roleIds => ({ members: [{ ...directory.members[0], roleIds }] }))
    ]) assert.throws(() => parseChannels({ ...directory, ...patch }));
});

test("validates overwrite targets by type and requires both effective masks", () => {
    const byMember = { ...denyGuest, type: "member", allow: "2048", deny: "0" };
    const parse = patch => parseChannels({ ...directory, channels: [{ ...general, ...patch }] }).channels[0];
    const permissionOverwrites = [denyGuest, byMember];
    assert.deepEqual(parse({ permissionOverwrites }).permissionOverwrites, permissionOverwrites);
    for (const invalid of [
        [denyGuest, denyGuest], [{ ...denyGuest, allow: "2048" }], [{ ...denyGuest, id: "mina" }],
        [{ ...byMember, id: "moderator" }], [{ ...denyGuest, type: "other" }], [{ ...denyGuest, allow: "8" }], undefined
    ]) assert.throws(() => parse({ permissionOverwrites: invalid }));
    for (const invalid of [undefined, null, 2048, "-1", "00", "2.5", "18446744073709551616"]) {
        assert.throws(() => parse({ publicPermissions: invalid }));
        assert.throws(() => parse({ guestPermissions: invalid }));
        assert.throws(() => parse({ permissionOverwrites: [{ ...denyGuest, deny: invalid }] }));
        assert.throws(() => parseChannels({ ...directory, roles: [{ ...everyone, permissions: invalid }, ...directory.roles.slice(1)] }));
    }
    assert.equal(canPost(parse({ guestPermissions: String((1n << 63n) | BigInt(post)) })), true);
});

test("uses public visibility and guest posting rights separately", () => {
    assert.deepEqual(parseChannels(directory).channels, [general, news]);
    assert.equal(canPost(general), true);
    assert.equal(canPost({ ...news, guestPermissions: post }), false);
    // An announcement channel needs the host's explicit answer.
    const { permissionOverwrites, publicPermissions, guestPermissions: _, ...announcements } = news;
    for (const [type, canSend, expected] of [
        ["announcement", true, true], ["announcement", false, false], ["announcement", undefined, false],
        ["text", undefined, true], ["forum", true, false], ["voice", true, false], ["category", true, false]
    ]) assert.equal(canPost({ ...announcements, type, canSend }), expected, `${type} ${canSend}`);
    assert.equal(canPost({ ...news, canSend: true }), false);
    assert.equal(canPost({ ...news, canSend: true, guestPermissions: post, publicPermissions: "0" }), false);
    for (const publicPermissions of ["0", "1024", "65536"]) {
        const hidden = { ...general, publicPermissions };
        assert.equal(canRead(hidden), false);
        assert.equal(canPost(hidden), false);
        assert.deepEqual(parseChannels({ ...directory, channels: [hidden] }).channels, []);
    }
    for (const guestPermissions of [read, "3072", "67584"]) {
        assert.equal(canPost({ ...general, guestPermissions }), false);
    }
});

test("files need the host's permission as well as posting", () => {
    const channel = { id: "general", name: "general", category: "Community", topic: "", type: "text", canSend: true };
    const parse = patch => parseChannels({ members: [], channels: [{ ...channel, ...patch }] }).channels[0];
    for (const [patch, expected] of [
        [{ canAttach: true }, true], [{ canAttach: false }, false],
        [{}, true], // A host from before the permission.
        [{ canAttach: true, canSend: false }, false], [{ canAttach: true, canSend: undefined }, false],
        [{ canAttach: true, type: "announcement" }, true], [{ canAttach: true, type: "voice" }, false]
    ]) {
        const { canSend, ...rest } = { ...channel, ...patch };
        const parsed = parseChannels({ members: [], channels: [{ ...rest, ...canSend !== undefined && { canSend } }] }).channels[0];
        assert.equal(canAttach(parsed), expected, JSON.stringify(patch));
    }
    for (const canAttach of [null, "true", 1]) assert.throws(() => parse({ canAttach }), /Invalid channel/);
});

test("enforces directory permissions on history and all lab writes before sending requests", async () => {
    const id = example.communities.retro;
    const address = "games.example/retro";
    const hidden = { ...general, id: "hidden", publicPermissions: "0" };
    const readonly = { ...general, guestPermissions: read, permissionOverwrites: [denyGuest] };
    const responses = [example, { id, name: "Retro Games" }, { ...directory, channels: [hidden, readonly] }, []];
    const chat = createChat(() => ({
        canSend: true,
        async request() { return responses.shift(); }
    }));
    const info = await chat.community(address);
    assert.deepEqual(info.channels, [readonly]);
    info.channels[0].guestPermissions = post;
    const args = [address, example.origin, id, general.id];
    await assert.rejects(chat.history(address, example.origin, id, hidden.id), /Unknown channel/);
    await assert.rejects(chat.send(...args, "new", "nonce"), /Read-only/);
    await assert.rejects(chat.edit(...args, "msg", "edited"), /Read-only/);
    await assert.rejects(chat.remove(...args, "msg"), /Read-only/);
    assert.deepEqual(await chat.history(...args), []);
});
