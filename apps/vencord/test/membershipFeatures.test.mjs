import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import https from "node:https";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { address, aliceVisit, fixture, native } from "./desktopFixture.mjs";
import { refusedLivePaths } from "./membershipRequestCases.mjs";

const { createRuntime } = await import("./componentRuntime.mjs");

const hooks = registerHooks({
    resolve(specifier, context, next) {
        // This copy of the core hands the voice feature's session to the test.
        if (context.parentURL?.endsWith("?capture") && specifier === "./membershipVoice") {
            return next("data:text/javascript,export function createVoice(session) { globalThis.testFeature = session; return {}; }");
        }
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { createDesktopMembership } = await import("../plugin/desktopMembership.ts");
const { createDesktopMembership: createCaptured } = await import("../plugin/desktopMembership.ts?capture");
const { ForbiddenResponse, FullResponse, InvalidResponse, NonceConflict, NotFoundResponse, TooLargeResponse, UnauthorizedResponse, UnavailableResponse, UnreadyResponse } = await import("../plugin/chat.ts");
const { RateLimitedResponse, UntimedLimitResponse } = await import("../plugin/rateLimit.ts");
const { createIcon } = await import("../plugin/membershipIcon.ts");
const { requestJson } = await import("../plugin/hostTransport.ts");
hooks.deregister();

const origin = "https://intercord.test", id = "retro", base = "/v1/communities/" + id;
const alice = "m_" + "A".repeat(43), bob = "m_" + "B".repeat(42) + "A", credential = "c".repeat(43);
const visit = "00000000-0000-4000-8000-000000000001";

// A signed-in session on an injected transport. reply answers each request made
// after sign-in, and can throw what the transport throws.
const destination = async () => ({ domain: "intercord.test", origin, id, name: "Retro", membership: { version: 1, direct: true } });

async function signedIn(reply, watch = () => assert.fail("Unexpected live socket"), create = createDesktopMembership, discover = destination) {
    const requests = [], sender = new EventEmitter();
    let signIns = 0;
    const membership = create({
        anonymous: { discover },
        connect: () => assert.fail("Unexpected anonymous request"),
        configured: () => true,
        trusts: () => true,
        identify: async () => {
            signIns++;
            return { memberId: alice, proof: "proof", format: "icp2" };
        },
        async request(target, { signal, ...request }) {
            assert.equal(target, origin);
            assert.ok(signal instanceof AbortSignal);
            if (request.path === base + "/membership/resume") {
                return { metadata: { origin, community_id: id, member_id: alice, remaining_ms: 60_000 }, credential };
            }
            assert.equal(request.credential, credential);
            requests.push([request.method, request.path, request.body, request.limit]);
            return reply(request, signal);
        },
        watch
    });
    assert.equal((await membership.observe({ sender }, visit, "101", "intercord.test/retro")).state, "ready");
    membership.action(sender, visit, "resume", origin, id);
    while (membership.status(sender, visit).state === "pending") await setImmediate();
    assert.deepEqual(membership.status(sender, visit), { state: "active", memberId: alice });
    const call = (name, ...values) => membership[name](sender, visit, ...values);
    return { requests, call, membership, sender, signIns: () => signIns,
        state: () => membership.status(sender, visit).state, changeAccount: accountId => membership.account(sender, accountId) };
}

const fail = error => () => { throw error; };
const general = {
    id: "general", name: "general", type: "text", parentId: null, position: 0, topic: null,
    slowmode: 0, permissionsMode: "custom", overwrites: []
};
const edit = { id: "general", name: "lobby", type: "text", parentId: null, topic: null, slowmode: 5 };
const catalog = { revision: 3, channels: [general] };

test("owner channels are read, then replaced at the revision that was read", async () => {
    const { requests, call, state } = await signedIn(({ method }) => method === "GET" ? catalog : { revision: 4 });
    const { overwrites: _overwrites, ...visible } = general;
    assert.deepEqual(await call("ownerChannels"), { revision: 3, channels: [visible] });
    assert.deepEqual(await call("replaceChannels", 3, [edit]), { state: "saved", revision: 4 });
    assert.deepEqual(requests.map(([method, path]) => [method, path]), [
        ["GET", base + "/roles"], ["GET", base + "/roles"], ["PUT", base + "/channels"]
    ]);
    const [, , body, limit] = requests.at(-1);
    assert.deepEqual(Object.keys(body), ["revision", "channels"]);
    assert.equal(body.revision, 3);
    assert.equal(body.channels[0].name, "lobby");
    assert.equal(limit, 1_048_576);
    assert.equal(state(), "active");
});

const storedChannel = {
    id: "help", name: " Help", type: "forum", parent: "games", topic: null, slowmode: 5, synced: true,
    forum: { guidelines: "Be kind.", tags: [{ id: "bug", name: "Bug ", required: false, restricted: false }] }
};
const rename = { action: "update", id: "help", changes: { name: { from: " Help", to: "Questions" } } };

test("a channel is read exactly as stored, and each action is one request", async () => {
    const { requests, call, state } = await signedIn(({ method }) => method === "GET" ? storedChannel : { channel: "help", retry: false });
    assert.deepEqual(await call("readChannel", "help"), storedChannel);
    const forum = { guidelines: "Be kind.", tags: [{ id: "bug", name: "Bug", required: true, restricted: false }] };
    const place = { parent: null, after: null }, to = { parent: "games", after: "chess" };
    for (const action of [
        { action: "create", channel: { name: "Ask", type: "forum", parent: "games", forum } },
        { action: "create", channel: { name: "Desk", type: "text", parent: null, private: true } }, rename,
        { action: "move", id: "help", from: place, to }, { action: "delete", id: "help", name: " Help" }
    ]) assert.deepEqual(await call("changeChannel", action, "r"), { state: "saved", channel: "help" });
    const at = base + "/channel-settings";
    assert.deepEqual(requests.map(([method, path, body]) => [method, path, body]), [
        ["GET", at + "/help", undefined],
        ["POST", at, { name: "Ask", type: "forum", parent: "games", forum, request_id: "r" }],
        ["POST", at, { name: "Desk", type: "text", parent: null, private: true, request_id: "r" }],
        ["PATCH", at + "/help", { changes: rename.changes, request_id: "r" }],
        ["POST", at + "/help/move", { from: place, to, request_id: "r" }],
        ["POST", at + "/help/delete", { name: " Help", request_id: "r" }]
    ]);
    assert.equal(state(), "active");
});

test("permissions of a channel are read and changed by their own routes", async () => {
    const rule = { type: "role", id: "vip", allow: "1024", deny: "0" };
    const permissions = {
        id: "help", name: "Help", type: "text", parent: null, synced: false, rules: [rule],
        roles: [{ id: "everyone", permissions: "68608" }], own: "18446744073709551615"
    };
    const { requests, call } = await signedIn(({ method }) => method === "GET" ? permissions : { channel: "help", retry: false });
    assert.deepEqual(await call("readChannelPermissions", "help"), permissions);
    const changes = [{ type: "role", id: "vip", from: { allow: "1024", deny: "0" }, to: { allow: "0", deny: "0" } }];
    for (const action of [{ action: "permissions", id: "help", changes }, { action: "sync", id: "help", from: [rule] }]) {
        assert.deepEqual(await call("changeChannel", action, "r"), { state: "saved", channel: "help" });
    }
    const at = base + "/channel-permissions/help";
    assert.deepEqual(requests.map(([method, path, body]) => [method, path, body]),
        [["GET", at, undefined], ["PATCH", at, { changes, request_id: "r" }], ["POST", at + "/sync", { from: [rule], request_id: "r" }]]);
    for (const bad of [{ action: "permissions", id: "help", changes: [] }, { action: "sync", id: "help" }, { action: "sync", id: "help", from: [rule, rule] }]) {
        assert.deepEqual(await call("changeChannel", bad, "r"), { state: "invalid" });
    }
    assert.equal(requests.length, 3);
    for (const bad of [{ ...permissions, id: "other" }, { ...permissions, own: 1 }, { ...permissions, rules: [rule, rule] }, { ...permissions, extra: 1 }, { ...permissions, roles: [{ id: "vip" }] }]) {
        const { call } = await signedIn(() => bad);
        await assert.rejects(call("readChannelPermissions", "help"), /Invalid channel permissions/);
    }
});

test("a channel action that the host would refuse is not sent", async () => {
    const { requests, call } = await signedIn(() => assert.fail("sent"));
    const change = (key, from, to) => ({ action: "update", id: "help", changes: { [key]: { from, to } } });
    const create = channel => ({ action: "create", channel: { name: "Ask", type: "text", parent: null, ...channel } });
    const place = { parent: null, after: null };
    for (const bad of [
        null, {}, { action: "rename", id: "help" }, { ...rename, id: "../roles" }, { ...rename, changes: {} },
        change("position", 1, 2), change("name", "a", "b "), change("name", "a", "\u3164"), change("type", "forum", "voice"),
        change("topic", null, ""), change("slowmode", 0, 21_601), change("tags", [], []), change("guidelines", "a", ""),
        { action: "update", id: "help", changes: { name: { to: "b" } } }, { action: "update", id: "help", changes: { __proto__: null, constructor: { from: 1, to: 2 } } },
        create({ type: "thread" }), create({ type: "category", parent: "games" }), create({ type: "forum" }), create({ forum: storedChannel.forum }),
        create({ topic: "x" }), create({ private: false }), { action: "move", id: "help", from: place, to: { parent: null, after: "help" } },
        { action: "move", id: "help", to: place }, { action: "delete", id: "general", name: "general" }, { action: "delete", id: "help" }
    ]) assert.deepEqual(await call("changeChannel", bad, "r"), { state: "invalid" }, JSON.stringify(bad));
    assert.deepEqual(await call("changeChannel", rename, "a b"), { state: "invalid" });
    await assert.rejects(call("readChannel", "../roles"), /Invalid channel/);
    assert.deepEqual(requests, []);
});

test("channel actions map each failure to one result, and only a revoked session signs out", async () => {
    for (const [reply, result, after] of [
        [fail(new ForbiddenResponse()), "denied", "active"], [fail(new NotFoundResponse()), "missing", "active"],
        [fail(new NonceConflict()), "conflict", "active"], [fail(new InvalidResponse()), "invalid", "active"],
        [fail(new TooLargeResponse()), "invalid", "active"], [fail(new FullResponse()), "full", "active"],
        [fail(new Error("offline")), "indeterminate", "active"], [() => ({ channel: "help" }), "indeterminate", "active"],
        [fail(new UnauthorizedResponse()), "unauthorized", "disconnected"]
    ]) {
        const { call, state } = await signedIn(reply);
        assert.deepEqual(await call("changeChannel", rename, "r"), { state: result });
        assert.equal(state(), after);
    }
    const limited = await signedIn(fail(new RateLimitedResponse({ retryAfterMs: 1500, slowmode: false })));
    assert.deepEqual(await limited.call("changeChannel", rename, "r"), { state: "limited", seconds: 2 });
    for (const error of [new ForbiddenResponse(), new NotFoundResponse()]) {
        const { call, state } = await signedIn(fail(error));
        assert.equal(await call("readChannel", "help"), undefined);
        assert.equal(state(), "active");
    }
    for (const bad of [{ ...storedChannel, id: "other" }, { ...storedChannel, forum: null }, { ...storedChannel, type: "text" }, { ...storedChannel, extra: 1 }, { ...storedChannel, synced: 1 }]) {
        const { call } = await signedIn(() => bad);
        await assert.rejects(call("readChannel", "help"), /Invalid channel settings/);
    }
});

const values = { name: "Arcade", description: null, direct: false };
const stored = { revision: 3, name: "Re\u202etro", description: "Games", direct: true };

test("community settings are read and saved with exactly the shown values", async () => {
    const { requests, call, state } = await signedIn(({ method }) => method === "GET" ? stored : { revision: 4, retry: false });
    // The editor must see a bad stored name to be able to replace it.
    assert.deepEqual(await call("readSettings"), stored);
    assert.deepEqual(await call("saveSettings", stored, values, "r-1"), { state: "saved", revision: 4 });
    const { revision: _revision, ...from } = stored;
    assert.deepEqual(requests, [
        ["GET", base + "/settings", undefined, 16_384],
        ["PUT", base + "/settings", { revision: 3, from, ...values, request_id: "r-1" }, 16_384]
    ]);
    for (const bad of [
        [3, values, "r"], [{ ...stored, revision: -1 }, values, "r"], [{ ...stored, revision: "3" }, values, "r"],
        [{ ...stored, icon: null }, values, "r"], [{ ...stored, description: undefined }, values, "r"], [stored, values, "a b"], [stored, null, "r"], [stored, { ...values, icon: "x" }, "r"],
        [stored, { ...values, name: "Arcade " }, "r"], [stored, { ...values, name: "A\u202e" }, "r"], [stored, { ...values, name: "x".repeat(101) }, "r"],
        [stored, { ...values, description: "" }, "r"], [stored, { ...values, description: undefined }, "r"], [stored, { ...values, direct: 1 }, "r"]
    ]) assert.deepEqual(await call("saveSettings", ...bad), { state: "invalid" });
    assert.equal(requests.length, 2);
    assert.equal(state(), "active");
});

test("settings failures map to one result and only a revoked session signs out", async () => {
    for (const [write, result, after] of [
        [fail(new ForbiddenResponse()), "denied", "active"],
        [fail(new NonceConflict()), "conflict", "active"],
        [fail(new InvalidResponse()), "invalid", "active"],
        [fail(new Error("offline")), "indeterminate", "active"],
        [() => ({ revision: 9, retry: false }), "indeterminate", "active"],
        [() => ({ revision: 4 }), "indeterminate", "active"],
        [fail(new UnauthorizedResponse()), "unauthorized", "disconnected"]
    ]) {
        const { call, state } = await signedIn(write);
        assert.deepEqual(await call("saveSettings", stored, values, "r"), { state: result });
        assert.equal(state(), after);
    }
    const limited = await signedIn(fail(new RateLimitedResponse({ retryAfterMs: 1500, slowmode: false })));
    assert.deepEqual(await limited.call("saveSettings", stored, values, "r"), { state: "limited", seconds: 2 });
    const denied = await signedIn(fail(new ForbiddenResponse()));
    assert.equal(await denied.call("readSettings"), undefined);
    assert.equal(denied.state(), "active");
    const revoked = await signedIn(fail(new UnauthorizedResponse()));
    await assert.rejects(revoked.call("readSettings"));
    assert.equal(revoked.state(), "disconnected");
    for (const reply of [{}, null, { revision: 1, name: "A", description: 1, direct: true }, { revision: 1, name: "A", direct: true },
        { revision: 1, name: "A", description: null, direct: true, owner: alice }]) {
        const { call, state } = await signedIn(() => reply);
        await assert.rejects(call("readSettings"), /Invalid community settings/);
        assert.equal(state(), "active");
    }
});

// The header of a PNG, which is all that the native process reads.
function picture(width = 512, height = width, { size = 0, animated = false } = {}) {
    const chunk = (type, data) => Buffer.concat([Buffer.from([0, 0, 0, 0].map((_, index) => data.length >>> 24 - index * 8)), Buffer.from(type), data, Buffer.alloc(4)]);
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width);
    header.writeUInt32BE(height, 4);
    return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), ...animated ? [chunk("acTL", Buffer.alloc(8))] : [],
        chunk("IDAT", Buffer.alloc(size)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}
const oldIcon = "a".repeat(32), newIcon = "b".repeat(32);

test("a community picture is sent as an upload, and only a small still square PNG", async t => {
    const uploads = [];
    const { requests, call, state } = await signedIn(({ body, upload }) => {
        uploads.push(upload);
        return { icon: body.data && newIcon, changed: true, retry: false };
    });
    // An ordinary request ends after five seconds. A picture may take the host longer.
    const timeout = t.mock.method(AbortSignal, "timeout");
    const data = picture();
    assert.deepEqual(await call("changeIcon", oldIcon, data, "r-1"), { state: "saved", icon: newIcon });
    assert.deepEqual(await call("changeIcon", newIcon, null, "r-2"), { state: "saved", icon: null });
    assert.deepEqual(requests, [
        ["PUT", base + "/settings/icon", { from: oldIcon, request_id: "r-1", data }, 16_384],
        ["PUT", base + "/settings/icon", { from: newIcon, request_id: "r-2", data: null }, 16_384]
    ]);
    assert.ok(uploads.every(upload => typeof upload.moved === "function"));
    assert.equal(timeout.mock.callCount(), 0);

    const jpeg = Buffer.from("ffd8ffc0000b080010001001011100ffd9", "hex").toString("base64");
    for (const bad of [
        [oldIcon, picture(513), "r"], [oldIcon, picture(200, 100), "r"], [oldIcon, picture(512, 512, { animated: true }), "r"],
        [oldIcon, picture(512, 512, { size: 1_100_000 }), "r"], [oldIcon, jpeg, "r"], [oldIcon, Buffer.from("<svg/>").toString("base64"), "r"],
        [oldIcon, "data:image/png;base64," + data, "r"], [oldIcon, "", "r"], [oldIcon, undefined, "r"], [oldIcon, { data }, "r"],
        [undefined, data, "r"], ["A".repeat(32), data, "r"], ["a".repeat(64), data, "r"], [oldIcon, data, "a b"], [oldIcon, data, undefined]
    ]) assert.deepEqual(await call("changeIcon", ...bad), { state: "invalid" });
    assert.equal(requests.length, 2);
    assert.equal(state(), "active");
});

test("a picture is never sent for another member than the one signed in", async () => {
    const asked = [];
    const { changeIcon } = createIcon({ base, stop: assert.fail, send: assert.fail, currentMember: member => { asked.push(member); return false; } });
    assert.deepEqual(await changeIcon(bob, null, picture(), "r"), { state: "unauthorized" });
    assert.deepEqual(asked, [bob]);
});

test("every refusal of a picture has its own result, and only a revoked session signs out", async () => {
    for (const [write, result, after = "active"] of [
        [fail(new ForbiddenResponse()), "denied"], [fail(new NonceConflict()), "conflict"], [fail(new TooLargeResponse()), "large"],
        [fail(new InvalidResponse()), "invalid"], [fail(new FullResponse()), "busy"], [fail(new UntimedLimitResponse()), "busy"],
        [fail(new UnreadyResponse()), "unavailable"], [fail(new NotFoundResponse()), "unavailable"],
        [fail(new UnavailableResponse()), "indeterminate"], [fail(new Error("offline")), "indeterminate"],
        [() => ({ icon: "x", changed: true, retry: false }), "indeterminate"], [() => ({ icon: null, changed: true, retry: false }), "indeterminate"],
        [() => ({ icon: newIcon, changed: true }), "indeterminate"], [fail(new UnauthorizedResponse()), "unauthorized", "disconnected"]
    ]) {
        const { call, state } = await signedIn(write);
        assert.deepEqual(await call("changeIcon", null, picture(), "r"), { state: result });
        assert.equal(state(), after);
    }
    const limited = await signedIn(fail(new RateLimitedResponse({ retryAfterMs: 1500, slowmode: false })));
    assert.deepEqual(await limited.call("changeIcon", null, picture(), "r"), { state: "limited", seconds: 2 });
});

test("a host that says it is not ready differs from one that does not answer", async t => {
    for (const [statusCode, kind] of [[503, UnreadyResponse], [502, UnavailableResponse], [413, TooLargeResponse], [422, InvalidResponse]]) {
        t.mock.method(https, "request", (_options, reply) => {
            const request = Object.assign(new EventEmitter(), { end: () => reply(Object.assign(new EventEmitter(), { statusCode, headers: {}, destroy() {} })) });
            return request;
        });
        await assert.rejects(requestJson({ method: "PUT" }, new AbortController().signal, 1024, "{}", credential, true), error => error.constructor === kind);
    }
});

test("a stale, invalid or overlapping channel edit is not sent", async () => {
    const { requests, call } = await signedIn(() => catalog);
    assert.deepEqual(await call("replaceChannels", 2, [edit]), { state: "conflict" });
    assert.deepEqual(await call("replaceChannels", 3, [{ ...edit, id: "other" }]), { state: "invalid" });
    const pending = call("replaceChannels", 2, [edit]);
    assert.deepEqual(await call("replaceChannels", 2, [edit]), { state: "indeterminate" });
    await pending;
    assert.ok(requests.every(([method]) => method === "GET"));
});

test("channel failures map to one result and only a revoked session signs out", async () => {
    for (const [write, result, after] of [
        [fail(new ForbiddenResponse()), "denied", "active"],
        [fail(new NonceConflict()), "conflict", "active"],
        [fail(new InvalidResponse()), "invalid", "active"],
        [fail(new Error("offline")), "indeterminate", "active"],
        [() => ({ revision: 9 }), "indeterminate", "active"],
        [() => ({ revision: 4, extra: true }), "indeterminate", "active"],
        [fail(new UnauthorizedResponse()), "unauthorized", "disconnected"]
    ]) {
        const { call, state } = await signedIn(({ method }) => method === "GET" ? catalog : write());
        assert.deepEqual(await call("replaceChannels", 3, [edit]), { state: result });
        assert.equal(state(), after);
    }
    for (const [error, result, after] of [
        [new ForbiddenResponse(), "denied", "active"], [new Error("offline"), "unavailable", "active"],
        [new UnauthorizedResponse(), "unauthorized", "disconnected"]
    ]) {
        const { requests, call, state } = await signedIn(fail(error));
        assert.deepEqual(await call("replaceChannels", 3, [edit]), { state: result });
        assert.equal(requests.length, 1);
        assert.equal(state(), after);
    }
    const denied = await signedIn(fail(new ForbiddenResponse()));
    assert.equal(await denied.call("ownerChannels"), undefined);
});

const mark = { channel: "general", message: "msg-5", unread: false };
const readState = { revision: 1, positions: [{ channel: "general", message: "msg-5" }, { channel: "news", message: null }] };

test("read state is read and marked for the signed-in member only", async () => {
    const { requests, call, state } = await signedIn(() => readState);
    assert.deepEqual(await call("readState"), readState);
    assert.deepEqual(await call("markRead", 0, [{ ...mark }]), readState);
    assert.deepEqual(requests.map(([method, path, body]) => [method, path, body]), [
        ["GET", base + "/read-state", undefined],
        ["POST", base + "/read-state", { revision: 0, marks: [mark] }]
    ]);
    const sent = requests.length;
    for (const [revision, marks] of [
        [-1, [mark]], [0.5, [mark]], [0, []], [0, undefined], [0, [null]], [0, [mark, { ...mark, message: "msg-6" }]],
        [0, [{ ...mark, extra: 1 }]], [0, [{ ...mark, unread: "no" }]], [0, [{ ...mark, channel: "a/b" }]],
        [0, [{ ...mark, message: "msg-0" }]], [0, [{ ...mark, message: "msg-9223372036854775808" }]],
        [0, Array.from({ length: 201 }, (_, n) => ({ ...mark, channel: "c" + n }))]
    ]) assert.equal(await call("markRead", revision, marks), "refused");
    assert.equal(requests.length, sent);
    assert.equal(state(), "active");
});

test("numbers of mentions are asked for by name, and an answer has all of them or none", async () => {
    const numbered = { revision: 1, positions: [{ channel: "general", message: "msg-5", mentions: 0 }, { channel: "news", message: null, mentions: 100 }] };
    let answer = numbered;
    const { requests, call, state } = await signedIn(() => answer);
    for (answer of [numbered, readState, { revision: 0, positions: [] }]) {
        assert.deepEqual(await call("readState", true), answer);
        assert.deepEqual(await call("markRead", 0, [mark], true), answer);
    }
    assert.deepEqual(requests.slice(0, 2).map(([method, path, body]) => [method, path, body]), [
        ["GET", base + "/read-state?mentions=true", undefined], ["POST", base + "/read-state", { revision: 0, marks: [mark], mentions: true }]
    ]);
    const [general, news] = numbered.positions;
    for (const positions of [
        [general, readState.positions[1]], [readState.positions[0], news], ...[-1, 101, 0.5, "1", null].map(mentions => [{ ...general, mentions }, news])
    ]) {
        answer = { revision: 1, positions };
        await assert.rejects(call("readState", true), /Invalid read state/);
        await assert.rejects(call("markRead", 0, [mark], true), /Invalid read state/);
    }
    answer = numbered;
    await assert.rejects(call("readState"), /Invalid read state/, "nobody asked for numbers");
    assert.equal(state(), "active");
});

test("a read state that breaks the format is refused", async () => {
    const [position] = readState.positions;
    for (const doc of [
        null, {}, { ...readState, extra: 1 }, { ...readState, revision: -1 }, { ...readState, positions: {} },
        { ...readState, positions: [position, position] }, { ...readState, positions: [{ ...position, member: bob }] },
        { ...readState, positions: [{ ...position, message: "msg-01" }] }, { ...readState, positions: [{ channel: "general" }] },
        { ...readState, positions: Array.from({ length: 201 }, (_, n) => ({ ...position, channel: "c" + n })) }
    ]) {
        const { call, state } = await signedIn(() => doc);
        await assert.rejects(call("readState"), /Invalid read state/);
        await assert.rejects(call("markRead", 0, [mark]), /Invalid read state/);
        assert.equal(state(), "active");
    }
});

test("only an ended session signs out over a read-state request failure", async () => {
    for (const [error, result, after] of [
        [new InvalidResponse(), "refused", "active"], [new ForbiddenResponse(), "refused", "active"],
        [new RateLimitedResponse({ retryAfterMs: 30_000, slowmode: false }), { retryAfterMs: 30_000 }, "active"],
        [new FullResponse("Unexpected HTTP status 429"), { retryAfterMs: 0 }, "active"],
        [new UntimedLimitResponse("Unexpected HTTP status 429"), { retryAfterMs: 0 }, "active"],
        [new UnavailableResponse("Unexpected HTTP status 503"), { retryAfterMs: 0 }, "active"],
        [new Error("offline"), undefined, "active"], [new UnauthorizedResponse(), undefined, "disconnected"]
    ]) {
        const { call, state } = await signedIn(fail(error));
        const marked = call("markRead", 0, [mark]);
        if (result) assert.deepEqual(await marked, result);
        else await assert.rejects(marked);
        assert.equal(state(), after);
    }
});

test("sign-out or an account change aborts an in-flight read request and refuses later marks", async () => {
    for (const end of [({ call }) => call("signOut"), ({ changeAccount }) => changeAccount("102")]) {
        const signals = [], pending = Promise.withResolvers();
        const client = await signedIn((request, signal) => {
            signals.push([request.method, signal]);
            return request.method === "DELETE" ? undefined : pending.promise;
        });
        const get = client.call("readState"), post = client.call("markRead", 0, [mark]);
        await end(client);
        assert.deepEqual(signals.map(([method, signal]) => [method, signal.aborted]), [["GET", true], ["POST", true], ["DELETE", false]]);
        pending.resolve(readState);
        await Promise.all([assert.rejects(get, /No member session/), assert.rejects(post, /No member session/)]);
        await assert.rejects(client.call("markRead", 1, [mark]), /No member session/);
        assert.equal(signals.length, 3);
    }
});

const otherAddress = "intercord.test/other";

// Wire the real renderer visit and read queue straight to the desktop owner
// and kept-session store. Only the operator transport and the DOM are simulated.
async function closeWhileSaving(t) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(Math, "random", () => 0);
    const held = Promise.withResolvers(), marks = [], reads = [];
    const before = { revision: 0, positions: [{ channel: "general", message: "msg-4" }] };
    const after = { revision: 1, positions: [{ channel: "general", message: "msg-5" }] };
    const client = await signedIn(({ method, path, body }, signal) => {
        if (method === "DELETE") return;
        assert.equal(path, base + "/read-state");
        if (method === "GET") {
            const state = marks.length === 2 ? { ...before, revision: 2 } : before;
            reads.push(state.revision);
            return state;
        }
        marks.push({ body: structuredClone(body), signal });
        if (marks.length === 1) return held.promise;
        return { ...before, revision: 2 };
    }, undefined, undefined, async address => ({
        ...await destination(), ...address === otherAddress && { id: "other", name: "Other" }
    }));
    const { membership, sender } = client;
    const runtime = createRuntime({ globals: { setTimeout, clearTimeout, Math } });
    const { openVisit } = runtime.load("Membership.tsx", "openVisit");
    const { createHostReads } = runtime.load("hostReads.ts");
    const bridge = {
        observe: (...args) => membership.observe({ sender }, ...args),
        ...Object.fromEntries(["status", "close", "hide", "readState", "markRead"].map(method => [
            method, async (...args) => membership[method](sender, ...args)
        ]))
    };
    async function open(address, accountId = "101") {
        let view;
        const hide = openVisit(bridge, { address, accountId }, next => { view = next; }, assert.fail, { current: false });
        await setImmediate();
        return { view, hide };
    }
    const normal = await open(address);
    assert.equal(normal.view.state, "active");
    const { session } = normal.view;
    const tracker = createHostReads(session.reads, () => {});
    session.onEnding(tracker);
    tracker.updateChannels([{ id: "general", latestMessageId: "msg-5" }]);
    await tracker.start();
    tracker.snapshot().markRead("general", "msg-5", [{ id: "msg-5" }]);
    t.mock.timers.tick(1000);
    assert.equal(marks.length, 1);
    tracker.snapshot().markUnread("general");
    normal.hide();
    t.after(() => sender.emit("destroyed"));
    return { ...client, open, oldVisit: session.visit, marks, reads, reply: () => held.resolve(after) };
}

test("reopening during a hanging save reuses the sign-in and sends the last queued mark once", async t => {
    const { open, membership, sender, oldVisit, marks, reads, reply, signIns } = await closeWhileSaving(t);
    const statusWhenHidden = membership.status(sender, oldVisit).state;
    const reopened = await open(address);
    assert.equal(reopened.view.state, "active");
    assert.equal(signIns(), 1);
    assert.deepEqual(membership.signedIn(sender).map(row => row.memberId), [alice]);
    assert.notEqual(reopened.view.session.visit, oldVisit);
    const resumed = reopened.view.session.reads.load();
    await setImmediate();
    const early = reads.slice();
    reply();
    assert.equal((await resumed).revision, 2);
    assert.deepEqual(early, [0], "the returning visit waits for the previous mark before reading");
    assert.equal(membership.status(sender, reopened.view.session.visit).state, "active");
    assert.deepEqual(marks.map(({ body }) => body), [
        { revision: 0, marks: [mark] },
        { revision: 1, marks: [{ ...mark, unread: true }] }
    ]);
    assert.equal(statusWhenHidden, "disconnected", "the old visit was released as soon as it closed");
});

test("opening a different community leaves time for the original kept session to save", async t => {
    const { open, membership, sender, oldVisit, marks, reply } = await closeWhileSaving(t);
    const other = await open(otherAddress);
    assert.equal(other.view.destination.id, "other");
    await assert.rejects(membership.readState(sender, oldVisit), /No member session/);
    await assert.rejects(membership.markRead(new EventEmitter(), oldVisit, 1, [mark]), /No member session/);
    reply();
    await setImmediate();
    assert.deepEqual(marks.map(({ body }) => body), [
        { revision: 0, marks: [mark] },
        { revision: 1, marks: [{ ...mark, unread: true }] }
    ]);
    assert.equal(membership.signedIn(sender)[0].address, address);
});

for (const [name, end] of [
    ["switching accounts", ({ membership, sender }) => membership.account(sender, "102")],
    ["closing the page", ({ sender }) => sender.emit("destroyed")],
    ["removing the community", ({ membership, sender }) => membership.forget(sender, address)]
]) {
    test(`${name} cancels the kept session's hanging read save and blocks further marks`, async t => {
        const client = await closeWhileSaving(t);
        const { membership, sender, oldVisit, marks, reply } = client;
        end(client);
        assert.equal(marks[0].signal.aborted, true);
        reply();
        await setImmediate();
        await assert.rejects(membership.markRead(sender, oldVisit, 1, [mark]), /No member session/);
        assert.equal(marks.length, 1);
        assert.deepEqual(membership.signedIn(sender), []);
    });
}

test("the native read-only flush window ends in five seconds on a kept sign-in", async t => {
    const pending = Promise.withResolvers();
    const client = await signedIn(() => pending.promise);
    const deadline = new AbortController();
    const clock = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
    client.call("hide", true);
    assert.equal(clock.mock.calls[0]?.arguments[0], 5000);
    const save = client.call("markRead", 0, [mark]);
    const aborted = assert.rejects(save, { name: "AbortError" });
    deadline.abort();
    pending.resolve(readState);
    await aborted;
    await assert.rejects(client.call("markRead", 0, [mark]), /No member session/);
    assert.equal(client.membership.signedIn(client.sender).length, 1);
});

test("an already dispatched kept mark can finish when the sign-in is reopened", async () => {
    const pending = Promise.withResolvers();
    const client = await signedIn(() => pending.promise);
    client.call("hide", true);
    const save = client.call("markRead", 0, [mark]);
    void save.catch(() => {});
    assert.equal(client.requests.filter(([method]) => method === "POST").length, 1);
    const next = crypto.randomUUID();
    assert.equal((await client.membership.observe({ sender: client.sender }, next, "101", address)).state, "active");
    pending.resolve(readState);
    assert.deepEqual(await save, readState);
    assert.equal(client.membership.status(client.sender, next).state, "active");
    assert.equal(client.signIns(), 1);
});

const voice = { channelId: "voice", seat: "publish" };
const lease = { ...voice, lease: "a".repeat(43), expiresAt: 1 };

test("voice calls send only their own fields and bind the reply to the channel and seat", async () => {
    const expiresAt = Date.now() + 60_000;
    const reply = { version: 1, lease: "b".repeat(43), channel_id: "voice", seat: "publish", expires_at: expiresAt };
    const { requests, call, state } = await signedIn(({ method }) => method === "DELETE" ? undefined : reply);
    assert.deepEqual(await call("voiceAdmit", "voice", "publish"), { ...voice, lease: reply.lease, expiresAt });
    assert.deepEqual(await call("voiceRenew", lease), { ...voice, lease: reply.lease, expiresAt });
    assert.equal(await call("voiceLeave", lease), true);
    assert.deepEqual(requests, [
        ["POST", base + "/voice/admit", { channel_id: "voice", seat: "publish" }, 16 * 1024],
        ["POST", base + "/voice/renew", { lease: lease.lease }, 16 * 1024],
        ["DELETE", base + "/voice/lease", { lease: lease.lease }, 16 * 1024]
    ]);
    for (const change of [
        { seat: "listen" }, { channel_id: "other" }, { version: 2 }, { lease: "short" }, { extra: true },
        { expires_at: Date.now() - 1 }, { expires_at: Date.now() + 200_000 }
    ]) {
        const bad = await signedIn(() => ({ ...reply, ...change }));
        await assert.rejects(bad.call("voiceAdmit", "voice", "publish"), /Voice admission failed/);
        await assert.rejects(bad.call("voiceRenew", lease), /Voice lease renewal failed/);
    }
    assert.equal(state(), "active");
});

test("voice denials keep the session, revocation ends it and invalid input is not sent", async () => {
    const calls = [["voiceAdmit", "voice", "listen"], ["voiceRenew", lease], ["voiceGrant", lease], ["voiceLeave", lease]];
    for (const values of calls) {
        const denied = await signedIn(fail(new ForbiddenResponse()));
        await assert.rejects(denied.call(...values), /was denied/);
        assert.equal(denied.state(), "active");
        const revoked = await signedIn(fail(new UnauthorizedResponse()));
        await assert.rejects(revoked.call(...values), UnauthorizedResponse);
        assert.equal(revoked.state(), "disconnected");
        await assert.rejects(revoked.call(...values), /No member session/);
        assert.equal(revoked.requests.length, 1);
    }
    const { requests, call } = await signedIn(() => assert.fail("Unexpected request"));
    await assert.rejects(call("voiceAdmit", "a/b", "listen"), /Invalid voice admission request/);
    await assert.rejects(call("voiceAdmit", "voice", "admin"), /Invalid voice admission request/);
    for (const name of ["voiceRenew", "voiceGrant", "voiceLeave"]) {
        await assert.rejects(call(name, { ...lease, lease: "short" }), /Invalid voice lease/);
    }
    assert.equal(requests.length, 0);
});

test("ownership sends only its own fields with the generation that was read", async () => {
    const targets = [{ member: bob, generation: 7 }];
    const { requests, call } = await signedIn(({ method }) => {
        if (method === "GET") return { owner: alice, revision: 2, targets };
        throw new ForbiddenResponse();
    });
    await assert.rejects(call("consent", "https://other.test", id), /unavailable for this community/);
    await assert.rejects(call("consent", origin, "other"), /unavailable for this community/);
    assert.equal(requests.length, 0);
    await assert.rejects(call("consent", origin, id), /was denied/);
    await assert.rejects(call("transfer", bob), /was denied/);
    assert.deepEqual(requests, [
        ["GET", base + "/ownership", undefined, 64 * 1024],
        ["POST", base + "/ownership/consent", { revision: 2 }, undefined],
        ["GET", base + "/ownership", undefined, 64 * 1024],
        ["POST", base + "/ownership/transfer", { target: bob, target_generation: 7, revision: 2 }, 16 * 1024]
    ]);
});

test("overlapping voice admission is refused and values that only look like text end nothing", async () => {
    const expires_at = Date.now() + 60_000, held = Promise.withResolvers();
    let sent = 0;
    const { requests, call, state } = await signedIn(() => sent++ ? {} : held.promise);
    const pending = call("voiceAdmit", "voice", "listen");
    await assert.rejects(call("voiceAdmit", "voice", "listen"), /Voice admission already in progress/);
    held.resolve({ version: 1, lease: lease.lease, channel_id: "voice", seat: "listen", expires_at });
    await pending;
    assert.equal(requests.length, 1);
    // A one-item array passes a bare regular expression check.
    await assert.rejects(call("voiceAdmit", ["voice"], "listen"), /Invalid voice admission request/);
    for (const name of ["voiceRenew", "voiceGrant"]) {
        await assert.rejects(call(name, { ...lease, channelId: ["voice"] }), /Invalid voice lease/);
    }
    for (const name of ["voiceRenew", "voiceGrant", "voiceLeave"]) {
        await assert.rejects(call(name, { ...lease, lease: [lease.lease] }), /Invalid voice lease/);
    }
    assert.equal(requests.length, 1);
    assert.equal(state(), "active");
});

test("a revoked session is ended by the owner channel read", async () => {
    const { requests, call, state } = await signedIn(fail(new UnauthorizedResponse()));
    await assert.rejects(call("ownerChannels"), UnauthorizedResponse);
    assert.equal(state(), "disconnected");
    await assert.rejects(call("ownerChannels"), /No member session/);
    assert.equal(requests.length, 1);
});

test("a feature request ends after five seconds or as soon as the visit closes", async t => {
    const timers = [];
    t.mock.method(AbortSignal, "timeout", ms => {
        const controller = new AbortController();
        timers.push({ ms, controller });
        return controller.signal;
    });
    const hang = (_request, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const slow = await signedIn(hang);
    timers.length = 0;
    const late = assert.rejects(slow.call("voiceLeave", lease), error => error.cause?.message === "too slow");
    assert.deepEqual(timers.map(({ ms }) => ms), [5000]);
    timers[0].controller.abort(new Error("too slow"));
    await late;
    assert.equal(slow.state(), "active");

    let sent;
    const closed = await signedIn((request, signal) => { sent ??= signal; return hang(request, signal); });
    const cancelled = assert.rejects(closed.call("voiceLeave", lease), /Voice lease release failed/);
    assert.equal(sent.aborted, false);
    closed.call("close");
    assert.equal(sent.aborted, true);
    await cancelled;
});

async function captured() {
    const session = await signedIn(() => undefined, undefined, createCaptured);
    const feature = globalThis.testFeature;
    delete globalThis.testFeature;
    return { ...session, feature };
}

test("a feature session carries no bearer and refuses requests outside its own table", async () => {
    const body = { lease: lease.lease };
    const { requests, feature, state } = await captured();
    assert.deepEqual(Object.keys(feature).sort(), ["base", "currentMember", "id", "origin", "send", "status", "stop"]);
    await feature.send({ method: "POST", path: base + "/voice/renew", body, credential: "forged", signal: null });
    assert.deepEqual(requests, [["POST", base + "/voice/renew", body, undefined]]);
    assert.equal(state(), "active");
    for (const request of [
        { method: "GET", path: base + "/ownership" },
        { method: "GET", path: base + "/channels" },
        { method: "POST", path: "/v1/communities/other/voice/renew", body },
        { method: "POST", path: origin + base + "/voice/renew", body },
        { method: "DELETE", path: base + "/voice/renew", body }
    ]) {
        const refused = await captured();
        assert.throws(() => refused.feature.send(request), /Unsupported member request/);
        assert.equal(refused.requests.length, 0);
        assert.equal(refused.state(), "disconnected");
    }
});

test("a feature call for another member ends the session", async () => {
    const { feature, state } = await captured();
    assert.equal(feature.currentMember(alice), true);
    assert.equal(state(), "active");
    assert.equal(feature.currentMember(bob), false);
    assert.equal(state(), "expired");
});

const member = n => "m_" + String(n).padStart(43, "0");
const listed = count => Array.from({ length: count }, (_, n) => ({ member: member(n), generation: 1 }));

test("moderation lists are limited to 256 rows before any row is read", async () => {
    const full = await signedIn(() => ({ members: listed(256), timeouts: listed(256).map(row => ({ ...row, until: 5, revision: 0 })) }));
    const state = await full.call("timeouts");
    assert.deepEqual([state.members.length, state.timeouts.length], [256, 256]);
    const unread = Array.from({ length: 257 });
    Object.defineProperty(unread, 0, { get: () => assert.fail("Row was read") });
    for (const reply of [{ members: listed(257), timeouts: [] }, { members: unread, timeouts: [] }, { members: [], timeouts: unread }]) {
        const { call } = await signedIn(() => reply);
        await assert.rejects(call("timeouts"), /Invalid member timeout state/);
    }
});

test("each kind of action has its own route and sends exactly its fields", async () => {
    const answers = { target_generation: 7, revision: 8 };
    const { requests, call } = await signedIn(({ path, body }) => ({
        member_id: bob, retry: false, ...!path.includes("/bans") && answers, ...body.duration_seconds && { until: body.duration_seconds }
    }));
    const named = { target: bob, target_generation: 7, request_id: "r" }, person = { target: bob, request_id: "r" };
    for (const [action, path, body] of [
        [{ kind: "timeout", seconds: 1 }, "/moderation/timeouts", { ...named, duration_seconds: 1 }],
        [{ kind: "timeout", seconds: 2_419_200, reason: " x " }, "/moderation/timeouts", { ...named, duration_seconds: 2_419_200, reason: " x " }],
        [{ kind: "endTimeout" }, "/moderation/timeout-removals", named], [{ kind: "kick", reason: "Spam" }, "/moderation/kicks", { ...named, reason: "Spam" }],
        // A ban is about the person, so it leaves the membership out.
        [{ kind: "ban", reason: "Spam" }, "/bans", { ...person, reason: "Spam" }], [{ kind: "unban" }, "/bans/removals", person]
    ]) {
        requests.length = 0;
        const personal = path.startsWith("/bans");
        const result = await call("moderate", { target: bob, ...!personal && { generation: 7 }, ...action }, "r");
        assert.deepEqual(result, { state: "done", ...action.seconds && { until: action.seconds } });
        assert.deepEqual(requests, [["POST", base + path, body, 16 * 1024]]);
    }
});

test("a removed timeout may have any revision, and a kick only the next generation", async () => {
    const answer = revision => signedIn(() => ({ member_id: bob, target_generation: 7, revision, retry: false }));
    for (const [kind, revision, state] of [
        ["endTimeout", 0, "done"], ["endTimeout", 3, "done"], ["endTimeout", -1, "indeterminate"], ["endTimeout", "3", "indeterminate"],
        ["kick", 8, "done"], ["kick", 9, "indeterminate"]
    ]) {
        const { call } = await answer(revision);
        assert.deepEqual(await call("moderate", { kind, target: bob, generation: 7 }, "r"), { state }, `${kind} ${revision}`);
    }
});

test("a host that asks to wait is not an unclear answer", async () => {
    const { call, state } = await signedIn(fail(new RateLimitedResponse({ retryAfterMs: 1200, slowmode: false })));
    assert.deepEqual(await call("moderate", { kind: "ban", target: bob }, "r"), { state: "limited", seconds: 2 });
    assert.equal(state(), "active");
});

test("bans are read in checked pages", async () => {
    const ban = n => ({ member: member(n), discordId: String(n + 1), by: alice, at: 1_800_000_000_000, reason: null });
    const full = Array.from({ length: 100 }, (_, n) => ban(n));
    const { requests, call } = await signedIn(({ path }) => path.includes("?") ? { bans: [ban(100)], more: false } : { bans: full, more: true });
    assert.deepEqual(await call("bans"), { bans: full, more: true });
    assert.deepEqual((await call("bans", member(99))).bans, [ban(100)]);
    assert.deepEqual(requests.map(([method, path]) => [method, path]), [["GET", base + "/bans"], ["GET", base + "/bans?after=" + member(99)]]);
    for (const [doc, after] of [
        [{ bans: [ban(1)], more: true }], [{ bans: [...full, ban(100)], more: false }], [{ bans: [ban(2), ban(1)], more: false }],
        [{ bans: [ban(1), ban(1)], more: false }], [{ bans: [ban(1)], more: false }, member(1)], [{ bans: [{ ...ban(1), extra: 1 }], more: false }],
        [{ bans: [{ ...ban(1), discordId: "0" }], more: false }], [{ bans: [{ ...ban(1), at: 0 }], more: false }],
        [{ bans: [{ ...ban(1), reason: "a\u202eb" }], more: false }], [{ bans: [] }], [null]
    ]) {
        const bad = await signedIn(() => doc);
        await assert.rejects(bad.call("bans", after), undefined, JSON.stringify(doc)?.slice(0, 80));
        assert.equal(bad.state(), "active");
    }
    const refused = await signedIn(fail(new ForbiddenResponse()));
    assert.equal(await refused.call("bans"), undefined);
    const ended = await signedIn(fail(new UnauthorizedResponse()));
    await assert.rejects(ended.call("bans"), UnauthorizedResponse);
    assert.equal(ended.state(), "disconnected");
});

test("audit pages accept host limits and preserve unknown actions and keys", async () => {
    const id = "9223372036854775807", key = "x".repeat(64), reason = "\u{1BCA0}" + " ".repeat(511);
    const changes = Array.from({ length: 25 }, () => ({ key, old_value: -Number(id), new_value: "🛠".repeat(256) }));
    const doc = { entries: [{ id, action_type: 65_535, user_id: alice, target_id: null, reason, changes, options: { count: id } }], next: id };
    const { call, requests } = await signedIn(() => doc);
    const result = await call("auditLog", { actor: alice, action: 65_535 });
    assert.deepEqual(requests[0].slice(0, 3), ["GET", base + "/audit-log?actor=" + alice + "&action=65535&limit=50", undefined]);
    assert.deepEqual(result.entries[0], {
        id, action: 65_535, userId: alice, targetId: null, reason, count: id, cut: false,
        changes: changes.map(({ old_value: old, new_value: now }) => ({ key, old, new: now }))
    });
    const empty = await signedIn(() => ({ entries: [], next: "80" }));
    assert.equal((await empty.call("auditLog", { before: "90", action: 20 })).next, "80");
    await assert.rejects(empty.call("auditLog", { before: "90" }), /Invalid audit log/);
    for (const query of [{ before: "01" }, { actor: alice + "&bad=1" }, { action: 65_536 }, { limit: 50 }]) {
        await assert.rejects(call("auditLog", query), /Invalid audit log request/);
    }
    assert.equal(requests.length, 1);
});

test("audit pages reject malformed or inconsistent fields and handle refusals", async () => {
    const item = { id: "90", action_type: 20, user_id: alice, target_id: bob };
    for (const changes of [[], [{ key: "bad key", new_value: 1 }], [{ key: "name" }], [{ key: "name", old_value: {} }]]) {
        const { call } = await signedIn(() => ({ entries: [{ ...item, changes }], next: null }));
        await assert.rejects(call("auditLog"), /Invalid audit log/);
    }
    for (const changes of [Array.from({ length: 26 }, () => ({ key: "name", new_value: "test" })),
        [{ key: "name", new_value: "🛠".repeat(257) }]]) {
        const { call } = await signedIn(() => ({ entries: [{ ...item, changes }], next: null }));
        await assert.rejects(call("auditLog"), /Invalid audit log/);
    }
    const bad = await signedIn(() => ({ entries: [{ ...item, reason: "\u202E" }], next: null }));
    await assert.rejects(bad.call("auditLog"), /Invalid audit log/);
    const { call } = await signedIn(() => ({ entries: [item], next: "89" }));
    for (const query of [{}, { actor: bob }, { action: 22 }, { before: "90", action: 20 }]) {
        await assert.rejects(call("auditLog", query), /Invalid audit log/);
    }
    const refused = await signedIn(fail(new ForbiddenResponse()));
    assert.equal(await refused.call("auditLog"), undefined);
    const ended = await signedIn(fail(new UnauthorizedResponse()));
    await assert.rejects(ended.call("auditLog"), UnauthorizedResponse);
    assert.equal(ended.state(), "disconnected");
});

test("audit reads share the visit's in-flight guard and rate limit", async () => {
    const wait = Promise.withResolvers();
    const { call, requests } = await signedIn(() => wait.promise);
    const pending = call("auditLog");
    await assert.rejects(call("auditLog"), /already running/);
    wait.reject(new RateLimitedResponse({ retryAfterMs: 60_000, slowmode: false }));
    await assert.rejects(pending, RateLimitedResponse);
    await assert.rejects(call("auditLog", { action: 20 }), RateLimitedResponse);
    assert.equal(requests.length, 1);
});

test("the live socket opens only for the session's own community", async () => {
    const opened = [], live = base + "/channels/live";
    const { requests, call, state } = await signedIn(() => undefined, (target, path, token) => {
        opened.push([target, path, token]);
        return { send() {}, close() {} };
    });
    for (const path of refusedLivePaths) assert.throws(() => call("watch", path, {}), /Unsupported live path/, String(path));
    assert.deepEqual(opened, []);
    assert.equal(state(), "active");
    call("watch", live, {});
    call("watch", live + "?epoch=boot-1&seq=4", {});
    assert.deepEqual(opened, [[origin, live, credential], [origin, live + "?epoch=boot-1&seq=4", credential]]);
    assert.equal(requests.length, 0);
});

test("the desktop bridge asks for numbers of mentions only when the view does", async t => {
    fixture(t);
    const event = { sender: new EventEmitter() };
    const settle = async () => { while ((await native.status(event, aliceVisit)).state === "pending") await setImmediate(); };
    await native.observe(event, aliceVisit, "101", address);
    await native.signIn(event, aliceVisit, origin, id);
    await settle();
    await native.join(event, aliceVisit, origin, id);
    await settle();
    const sent = [];
    t.mock.method(https, "request", ({ method, path }) => {
        const request = Object.assign(new EventEmitter(), { destroy() {}, end(body) {
            sent.push([method, path.slice(path.lastIndexOf("/")), body && JSON.parse(body).mentions]);
            queueMicrotask(() => request.emit("error", new Error("offline")));
        } });
        return request;
    });
    for (const mentions of [undefined, true, "yes"]) {
        await assert.rejects(native.readState(event, aliceVisit, mentions));
        await assert.rejects(native.markRead(event, aliceVisit, 0, [{ ...mark }], mentions));
    }
    assert.deepEqual(sent, [["GET", "/read-state", undefined], ["POST", "/read-state", undefined], ["GET", "/read-state?mentions=true", undefined],
        ["POST", "/read-state", true], ["GET", "/read-state", undefined], ["POST", "/read-state", undefined]]);
});

test("watchDirectory sends no bearer for a community the visit did not join", async t => {
    fixture(t);
    const event = { sender: new EventEmitter() };
    const settle = async () => {
        while ((await native.status(event, aliceVisit)).state === "pending") await setImmediate();
        return (await native.status(event, aliceVisit)).state;
    };
    await native.observe(event, aliceVisit, "101", address);
    await native.signIn(event, aliceVisit, origin, id);
    assert.equal(await settle(), "inactive");
    await native.join(event, aliceVisit, origin, id);
    assert.equal(await settle(), "active");
    const sockets = [];
    t.mock.method(https, "request", ({ path, headers }) => {
        sockets.push([path, /^Bearer /.test(headers.Authorization)]);
        return Object.assign(new EventEmitter(), { end() {}, destroy() {} });
    });
    const open = (key, community) => {
        const notice = native.watchDirectory(event, key, aliceVisit, origin, community);
        native.unwatchDirectory(event, key);
        return notice;
    };
    assert.equal(await open("00000000-0000-4000-8000-00000000000a", "other"), "closed");
    assert.deepEqual(sockets, []);
    assert.equal(await open("00000000-0000-4000-8000-00000000000b", id), "closed");
    assert.deepEqual(sockets, [[base + "/channels/live", true]]);
    assert.equal((await native.status(event, aliceVisit)).state, "active");
});

const inviteCode = "c".repeat(42) + "A", inviteId = "inv-" + "a".repeat(32);
const made = changes => ({ id: inviteId, inviter: alice, created: 1, expires: 2, remaining: 1, max_uses: 1, ...changes });
const madeHere = { id: inviteId, inviter: alice, created: 1, expires: 2, remaining: 1, maxUses: 1 };

test("invites are listed, created and revoked with exact requests", async t => {
    const logs = ["log", "info", "warn", "error", "debug"].map(name => t.mock.method(console, name, () => {}));
    const { requests, call } = await signedIn(({ method, path }) => method === "GET" ? { all: true, invites: [made()] }
        : path.endsWith("/revoke") ? { id: inviteId, retry: false } : { invite: made(), code: inviteCode, retry: false });
    assert.deepEqual(await call("invites"), { state: "listed", all: true, invites: [madeHere] });
    assert.deepEqual(await call("createInvite", 3600, 1, "r1"), { state: "created", invite: madeHere, code: inviteCode });
    assert.deepEqual(await call("revokeInvite", inviteId, "r2"), { state: "revoked" });
    assert.deepEqual(requests.map(([method, path, body]) => [method, path, body]), [
        ["GET", base + "/invites", undefined],
        ["POST", base + "/invites", { max_age: 3600, max_uses: 1, request_id: "r1" }],
        ["POST", base + "/invites/revoke", { id: inviteId, request_id: "r2" }]
    ]);
    for (const [name, ...values] of [["createInvite", 59, 1, "r"], ["createInvite", 604_801, 1, "r"], ["createInvite", 60, 0, "r"],
        ["createInvite", 60, 1001, "r"], ["createInvite", 60, 1, "bad id"], ["revokeInvite", "inv-1", "r"], ["revokeInvite", inviteCode, "r"]]) {
        await assert.rejects(call(name, ...values), /Invalid invite request/);
    }
    assert.equal(requests.length, 3);
    assert.ok(logs.every(log => log.mock.callCount() === 0), "nothing is logged");
});

test("a repeated invite request without a code means that it was used", async () => {
    for (const invite of [null, made({ remaining: 1, max_uses: 5 })]) {
        const { call } = await signedIn(() => ({ invite, code: null, retry: true }));
        assert.deepEqual(await call("createInvite", 60, 5, "r"), { state: "used" });
    }
});

test("an invite answer that does not fit the request is unclear and leaks nothing", async t => {
    const logs = ["log", "info", "warn", "error", "debug"].map(name => t.mock.method(console, name, () => {}));
    for (const doc of [
        { invite: made({ inviter: bob }), code: inviteCode, retry: false }, { invite: made({ max_uses: 2 }), code: inviteCode, retry: false },
        { invite: null, code: inviteCode, retry: true }, { invite: made(), code: null, retry: false }, { invite: made(), code: "short", retry: false },
        { invite: made(), code: inviteCode }, { invite: made(), code: inviteCode, retry: false, extra: 1 },
        { invite: made({ remaining: 2 }), code: inviteCode, retry: false }, { invite: made({ created: null }), code: inviteCode, retry: false }, inviteCode, null
    ]) {
        const { call, state } = await signedIn(() => doc);
        assert.deepEqual(await call("createInvite", 60, 1, "r"), { state: "unknown" });
        assert.equal(state(), "active");
    }
    for (const doc of [{ all: 1, invites: [] }, { all: true, invites: [made(), made()] }, { all: true, invites: [made({ code: inviteCode })] },
        { all: true, invites: [made({ inviter: null })] }, { all: true, invites: Array(1001).fill(made()) }]) {
        const { call } = await signedIn(() => doc);
        assert.deepEqual(await call("invites"), { state: "unavailable" });
    }
    const { call } = await signedIn(() => ({ id: "inv-" + "b".repeat(32), retry: false }));
    assert.deepEqual(await call("revokeInvite", inviteId, "r"), { state: "unknown" });
    assert.ok(logs.every(log => log.mock.callCount() === 0), "nothing is logged");
});

test("refusals, limits and lost answers to invite requests stay apart, and only a 401 ends the session", async t => {
    const logs = ["log", "info", "warn", "error", "debug"].map(name => t.mock.method(console, name, () => {}));
    for (const [error, created, listed, revoked] of [
        [new ForbiddenResponse(), "denied", "denied", "denied"], [new NotFoundResponse(), "refused", "unavailable", "gone"],
        [new InvalidResponse(), "refused", "unavailable", "refused"], [new NonceConflict(), "refused", "unavailable", "refused"],
        [new RateLimitedResponse({ retryAfterMs: 5_000, slowmode: false }), "limited", "unavailable", "limited"],
        [new UntimedLimitResponse(), "limited", "unavailable", "limited"], [new Error("timed out " + inviteCode), "unknown", "unavailable", "unknown"]
    ]) {
        const { call, state } = await signedIn(fail(error));
        const result = await call("createInvite", 60, 1, "r");
        assert.equal(result.state, created);
        assert.equal(result.retryAfterMs, error.limited?.retryAfterMs);
        assert.ok(!JSON.stringify(result).includes(inviteCode));
        assert.deepEqual([(await call("invites")).state, (await call("revokeInvite", inviteId, "r")).state], [listed, revoked]);
        assert.equal(state(), "active");
    }
    // Not "unknown": the host refused before it did anything.
    for (const request of [["invites"], ["createInvite", 60, 1, "r"], ["revokeInvite", inviteId, "r"]]) {
        const { call, state } = await signedIn(fail(new UnauthorizedResponse()));
        await assert.rejects(call(...request), /No member session/);
        assert.equal(state(), "disconnected");
        await assert.rejects(call("invites"), /No member session/);
    }
    assert.ok(logs.every(log => log.mock.callCount() === 0), "nothing is logged");
});

