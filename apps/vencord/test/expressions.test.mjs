import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import https from "node:https";
import { registerHooks } from "node:module";
import { Readable } from "node:stream";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { directoryHost, everyone } from "./memberDirectoryHost.mjs";

const hooks = registerHooks({ resolve: (name, context, next) => next(context.parentURL?.includes("/vencord/plugin/") && /^\.\/\w+$/.test(name) ? name + ".ts" : name, context) });
const { createDesktopMembership } = await import("../plugin/desktopMembership.ts");
const { BadRequestResponse, ForbiddenResponse, FullResponse, NotFoundResponse, TooLargeResponse, UnauthorizedResponse, UnreadyResponse } = await import("../plugin/chat.ts");
const { RateLimitedResponse, UntimedLimitResponse } = await import("../plugin/rateLimit.ts");
const { requestJson } = await import("../plugin/hostTransport.ts");
const { resolveCommunity } = await import("../plugin/discover.ts");
const { readMemberDirectory } = await import("../plugin/memberDirectory.ts");
hooks.deregister();

const origin = "https://intercord.test", id = "retro", base = "/v1/communities/" + id;
const alice = "m_" + "A".repeat(43), credential = "c".repeat(43), visit = "00000000-0000-4000-8000-000000000001";
const guildId = "123456789012345678", guild = "/api/v10/guilds/" + guildId, png = "data:image/png;base64,";

// The header of a PNG, which is all that the main process reads.
function picture(width = 128, height = width, { size = 0, animated = false } = {}) {
    const chunk = (type, data) => {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(data.length);
        return Buffer.concat([length, Buffer.from(type), data, Buffer.alloc(4)]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width);
    header.writeUInt32BE(height, 4);
    return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), ...animated ? [chunk("acTL", Buffer.alloc(8))] : [],
        chunk("IDAT", Buffer.alloc(size)), chunk("IEND", Buffer.alloc(0))]);
}
const data = picture().toString("base64");
const row = (emoji, name, more) => ({ id: emoji, name, animated: false, roles: [], require_colons: true, managed: false, available: true, ...more });
const fail = error => () => { throw error; };

async function signedIn(reply) {
    const requests = [], sender = new EventEmitter();
    const membership = createDesktopMembership({
        anonymous: { discover: async () => ({ domain: "intercord.test", origin, id, name: "Retro", membership: { version: 1, direct: true } }) },
        connect: () => assert.fail("Unexpected anonymous request"), configured: () => true, trusts: () => true,
        identify: async () => ({ memberId: alice, proof: "proof", format: "icp2" }),
        async request(target, { signal: _signal, ...request }) {
            assert.equal(target, origin, "nothing may go to another host");
            if (request.path === base + "/membership/resume") return { metadata: { origin, community_id: id, member_id: alice, remaining_ms: 60_000 }, credential };
            assert.equal(request.credential, credential);
            requests.push([request.method, request.path, request.body, !!request.upload]);
            return reply(request);
        }
    });
    await membership.observe({ sender }, visit, "101", "intercord.test/retro");
    membership.action(sender, visit, "resume", origin, id);
    while (membership.status(sender, visit).state === "pending") await setImmediate();
    return {
        requests, state: () => membership.status(sender, visit).state,
        act: action => membership.expressions(sender, visit, { guildId, ...action }),
        picture: name => membership.expressionPicture(sender, visit, name)
    };
}

test("each action is Discord's request, and only an upload may take long", async () => {
    const answers = [
        [row("1", "frog", { user: { id: "11", username: "ann.reef", global_name: "Ann" } }), row("2", "retro_1")],
        row("3", "party"), row("3", "frog"), undefined,
        { id: "21", icon: "a".repeat(32), unicode_emoji: null }, { id: "21", icon: null, unicode_emoji: "🛡️" }, { id: "21", icon: null, unicode_emoji: null }
    ];
    const { act, requests } = await signedIn(() => answers.shift());
    assert.deepEqual(await act({ action: "list" }), { state: "list", emojis: [
        { id: "1", name: "frog", animated: false, user: { id: "11", name: "Ann" } }, { id: "2", name: "retro_1", animated: false }
    ] });
    assert.deepEqual(await act({ action: "add", name: "party", data }), { state: "saved", emoji: { id: "3", name: "party", animated: false } });
    assert.equal((await act({ action: "rename", id: "3", name: "frog" })).emoji.name, "frog");
    assert.deepEqual(await act({ action: "delete", id: "3" }), { state: "saved" });
    for (const icon of [{ data }, { emoji: "🛡️" }, null]) assert.deepEqual(await act({ action: "roleIcon", role: "21", icon }), { state: "saved" });
    assert.deepEqual(requests, [
        ["GET", guild + "/emojis", undefined, false],
        ["POST", guild + "/emojis", { name: "party", image: png + data }, true],
        ["PATCH", guild + "/emojis/3", { name: "frog" }, false],
        ["DELETE", guild + "/emojis/3", undefined, false],
        ["PATCH", guild + "/roles/21", { icon: png + data }, true],
        ["PATCH", guild + "/roles/21", { unicode_emoji: "🛡️" }, false],
        ["PATCH", guild + "/roles/21", { icon: null, unicode_emoji: null }, false]
    ]);
});

test("nothing wrong is sent, neither a name, an ID nor a picture", async () => {
    const { act, requests, state, picture: load } = await signedIn(assert.fail);
    for (const bad of [
        { action: "add", name: "a", data }, { action: "add", name: "a".repeat(33), data }, { action: "add", name: "frög", data }, { action: "add", name: "ok\n", data },
        { action: "add", name: "frog", data: picture(513).toString("base64") }, { action: "add", name: "frog", data: picture(64, 64, { animated: true }).toString("base64") },
        { action: "add", name: "frog", data: picture(64, 64, { size: 262_144 }).toString("base64") }, { action: "add", name: "frog", data: png + data },
        { action: "add", name: "frog", data: Buffer.from("GIF89a").toString("base64") }, { action: "add", name: "frog" },
        { action: "rename", id: "../1", name: "frog" }, { action: "rename", id: "1", name: ":frog:" }, { action: "delete", id: "0" }, { action: "delete" },
        { action: "roleIcon", role: "21/..", icon: null }, { action: "roleIcon", role: "21", icon: { emoji: "abc" } }, { action: "roleIcon", role: "21" },
        { action: "list", guildId: "1/emojis/2?" }, { action: "ban" }
    ]) assert.deepEqual(await act(bad), { state: "invalid" }, JSON.stringify(bad).slice(0, 80));
    for (const bad of [undefined, {}, { emoji: "01" }, { emoji: "1/../../x" }, { emoji: "1", role: "a", hash: "a".repeat(32) }, { role: "mods", hash: "a".repeat(31) }, { role: "a/b", hash: "a".repeat(32) }]) {
        assert.equal(await load(bad), undefined);
    }
    assert.equal(requests.length, 0);
    assert.equal(state(), "active");
});

test("an answer that is not the change that was asked for stays unclear", async () => {
    for (const [action, answer] of [
        [{ action: "list" }, { emojis: [] }], [{ action: "list" }, [row("1", "frog"), row("1", "toad")]], [{ action: "list" }, [row("x", "frog")]],
        [{ action: "list" }, [row("1", "<img>")]], [{ action: "list" }, [row("1", "frog", { animated: 1 })]], [{ action: "list" }, [row("1", "frog", { user: { id: "1", username: "a\nb" } })]],
        [{ action: "list" }, Array.from({ length: 101 }, (_, n) => row(String(n + 1), "frog"))],
        [{ action: "add", name: "frog", data }, row("1", "toad")], [{ action: "rename", id: "1", name: "frog" }, row("2", "frog")], [{ action: "delete", id: "1" }, {}],
        [{ action: "roleIcon", role: "21", icon: null }, { id: "21", icon: null, unicode_emoji: "🛡️" }],
        [{ action: "roleIcon", role: "21", icon: { emoji: "🛡️" } }, { id: "22", icon: null, unicode_emoji: "🛡️" }],
        [{ action: "roleIcon", role: "21", icon: { data } }, { id: "21", icon: "x", unicode_emoji: null }]
    ]) assert.deepEqual(await (await signedIn(() => answer)).act(action), { state: "unclear" }, JSON.stringify(answer).slice(0, 80));
});

test("every refusal has its own result, and only a revoked session signs out", async () => {
    for (const [error, state, after = "active"] of [
        [new ForbiddenResponse(), "denied"], [new NotFoundResponse(), "gone"], [new FullResponse(), "full"], [new BadRequestResponse(), "invalid"],
        [new TooLargeResponse(), "large"], [new UntimedLimitResponse(), "busy"], [new UnreadyResponse(), "unclear"], [new Error("offline"), "unclear"],
        [new UnauthorizedResponse(), "unauthorized", "disconnected"]
    ]) {
        const session = await signedIn(fail(error));
        assert.deepEqual(await session.act({ action: "add", name: "frog", data }), { state });
        assert.equal(session.state(), after);
        assert.deepEqual(await session.act({ action: "delete", id: "1" }), { state: after === "active" ? state : "unauthorized" });
    }
    const limited = await signedIn(fail(new RateLimitedResponse({ retryAfterMs: 1500, slowmode: false })));
    assert.deepEqual(await limited.act({ action: "list" }), { state: "limited", seconds: 2 });
});

test("a picture comes by its name, and a missing one differs from a failure", async () => {
    const image = { type: "image/png", data }, loaded = await signedIn(() => image), hash = "a".repeat(32);
    assert.equal(await loaded.picture({ emoji: "1" }), image);
    assert.equal(await loaded.picture({ role: "mods", hash }), image);
    assert.deepEqual(loaded.requests.map(([method, path]) => method + " " + path), ["GET " + base + "/emojis/1", "GET " + base + "/role-icons/mods/" + hash]);
    assert.equal(await (await signedIn(fail(new NotFoundResponse()))).picture({ emoji: "1" }), "missing");
    assert.equal(await (await signedIn(fail(new ForbiddenResponse()))).picture({ emoji: "1" }), undefined);
    assert.deepEqual(await (await signedIn(fail(new RateLimitedResponse({ retryAfterMs: 2000, slowmode: false })))).picture({ emoji: "1" }), { waitMs: 2000 });
    assert.deepEqual(await (await signedIn(fail(new UntimedLimitResponse()))).picture({ emoji: "1" }), { waitMs: 5000 });
    const ended = await signedIn(fail(new UnauthorizedResponse()));
    assert.equal(await ended.picture({ emoji: "1" }), undefined);
    assert.equal(ended.state(), "disconnected");
});

function answering(t, statusCode, headers, body) {
    t.mock.method(https, "request", (_options, reply) => Object.assign(new EventEmitter(), {
        end() { reply(Object.assign(Readable.from([body]), { statusCode, headers })); }
    }));
}
const send = (method, path, member = true) => requestJson({ method, path }, AbortSignal.timeout(5000), 262_144, undefined, credential, member);

test("the transport takes only a small still picture, an icon only with its own hash", async t => {
    const bytes = picture(), hash = createHash("sha256").update(bytes).digest("hex").slice(0, 32), type = { "content-type": "image/png" };
    answering(t, 200, type, bytes);
    for (const path of ["/emojis/1", "/role-icons/mods/" + hash]) assert.deepEqual(await send("GET", base + path), { type: "image/png", data });
    await assert.rejects(send("GET", base + "/role-icons/mods/" + "a".repeat(32)));
    await assert.rejects(send("GET", base + "/directory"));
    // A whole still WebP, which the host never stores.
    const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.from([18, 0, 0, 0]), Buffer.from("WEBPVP8L"), Buffer.from([5, 0, 0, 0, 0x2f, 0, 0, 0, 0, 0])]);
    for (const [headers, body] of [[{ "content-type": "image/webp" }, webp], [{}, bytes], [{ "content-type": "image/gif" }, bytes], [{ "content-type": "image/jpeg" }, bytes], [{ "content-type": "image/svg+xml" }, Buffer.from("<svg/>")],
        [type, picture(513)], [type, picture(64, 64, { animated: true })], [type, picture(64, 64, { size: 262_144 })]]) {
        answering(t, 200, headers, body);
        await assert.rejects(send("GET", base + "/emojis/1"));
    }
});

test("a new emoji is an answer of 201, and a full list says so", async t => {
    const type = { "content-type": "application/json" };
    answering(t, 201, type, Buffer.from(JSON.stringify(row("1", "frog"))));
    assert.equal((await send("POST", guild + "/emojis")).name, "frog");
    await assert.rejects(send("PATCH", guild + "/emojis/1"));
    await assert.rejects(send("POST", guild + "/emojis", false));
    answering(t, 400, type, Buffer.from('{"code":30008,"message":"x"}'));
    await assert.rejects(send("POST", guild + "/emojis"), FullResponse);
    await assert.rejects(send("PATCH", guild + "/emojis/1"), BadRequestResponse);
    answering(t, 400, type, Buffer.from('{"code":50035}'));
    await assert.rejects(send("POST", guild + "/emojis"), BadRequestResponse);
});

test("a host offers them only with the exact capabilities, and an older one stays as it was", async () => {
    const one = { version: 1 }, full = {
        id, name: "Retro", membership: { version: 1, direct: true }, historyPagination: one, memberMessageActions: one, memberDirectory: one, memberMentions: one,
        memberDiscordApi: { version: 1, guildId }, memberEmoji: { version: 1, change: true }, memberRoleIcons: { version: 1, change: false }
    };
    const offered = async change => (await resolveCommunity("intercord.test/retro", async (_host, path) =>
        path.startsWith("/.well-known") ? { version: 1, origin, default: "retro", communities: { retro: id } } : { ...full, ...change })).expressions;
    assert.deepEqual(await offered({}), { guildId, emoji: { change: true }, roleIcons: { change: false } });
    assert.deepEqual(await offered({ memberEmoji: { version: 2, change: true } }), { guildId, roleIcons: { change: false } });
    for (const change of [{ memberEmoji: undefined, memberRoleIcons: undefined }, { memberDiscordApi: undefined }, { memberDiscordApi: { version: 1, guildId: "x" } },
        { memberMentions: undefined }]) assert.equal(await offered(change), undefined);
});

test("a role's icon and the rights to emoji come with the directory, and a wrong one is refused", async () => {
    const host = directoryHost(), role = { id: "mods", name: "Mods", position: 1, color: null, hoist: false };
    host.members = [{ id: alice, roleIds: ["mods"] }];
    host.head.owner = alice;
    const read = async (icon, can) => {
        host.head = { ...host.head, can: { ...host.head.can, ...can }, roles: [everyone, { ...role, ...icon }] };
        return (await readMemberDirectory(undefined, async () => host.answer())).directory;
    };
    const hash = "a".repeat(32);
    assert.equal((await read({ icon: hash, emoji: null })).members[0].roles[0].icon, hash);
    assert.equal((await read({ icon: null, emoji: "🛡️" })).roles[0].emoji, "🛡️");
    assert.ok(!("icon" in (await read({ icon: null, emoji: null })).roles[0]));
    for (const bad of [{ icon: hash, emoji: "🛡️" }, { icon: "../x", emoji: null }, { icon: null, emoji: "x" }]) await assert.rejects(read(bad), /role icon/);
    assert.equal((await read({})).can.createExpressions, undefined);
    const { can } = await read({}, { createExpressions: true, manageExpressions: false });
    assert.deepEqual([can.createExpressions, can.manageExpressions], [true, false]);
    await assert.rejects(read({}, { createExpressions: 1 }), /flag/);
});
