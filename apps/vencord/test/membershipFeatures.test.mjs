import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import https from "node:https";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { address, aliceVisit, fixture, native } from "./desktopFixture.mjs";
import { refusedLivePaths } from "./membershipRequestCases.mjs";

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
const { ForbiddenResponse, InvalidResponse, NonceConflict, UnauthorizedResponse } = await import("../plugin/chat.ts");
const { RateLimitedResponse } = await import("../plugin/rateLimit.ts");
hooks.deregister();

const origin = "https://intercord.test", id = "retro", base = "/v1/communities/" + id;
const alice = "m_" + "A".repeat(43), bob = "m_" + "B".repeat(42) + "A", credential = "c".repeat(43);
const visit = "00000000-0000-4000-8000-000000000001";

// A signed-in session on an injected transport. reply answers each request made
// after sign-in, and can throw what the transport throws.
async function signedIn(reply, watch = () => assert.fail("Unexpected live socket"), create = createDesktopMembership) {
    const requests = [], sender = new EventEmitter();
    const membership = create({
        anonymous: { discover: async () => ({ domain: "intercord.test", origin, id, name: "Retro", membership: { version: 1, direct: true } }) },
        connect: () => assert.fail("Unexpected anonymous request"),
        configured: () => true,
        trusts: () => true,
        identify: async () => ({ memberId: alice, proof: "proof", format: "icp2" }),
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
    return { requests, call, state: () => membership.status(sender, visit).state };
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

test("only a ban and its removal name someone who never was here", async () => {
    const { requests, call } = await signedIn(({ body }) => ({ member_id: body.target, retry: false }));
    for (const kind of ["ban", "unban"]) {
        assert.deepEqual(await call("moderate", { kind, target: "d_42" }, "r"), { state: "done" });
        for (const target of ["d_", "d_0", "d_042", "d_18446744073709551616", "42", "x_42"]) {
            assert.deepEqual(await call("moderate", { kind, target }, "r"), { state: "invalid" }, target);
        }
    }
    for (const kind of ["kick", "endTimeout", "timeout"]) {
        assert.deepEqual(await call("moderate", { kind, target: "d_42", generation: 1, seconds: 60 }, "r"), { state: "invalid" });
    }
    assert.deepEqual(requests.map(([, path, body]) => [path, body.target]), [[base + "/bans", "d_42"], [base + "/bans/removals", "d_42"]]);

    const row = { member: "d_42", discordId: "42", by: alice, at: 1, reason: null };
    const list = await signedIn(() => ({ bans: [row, { ...row, member: member(1), discordId: null }], more: false }));
    assert.equal((await list.call("bans")).bans.length, 2);
    await list.call("bans", "d_41");
    assert.equal(list.requests.at(-1)[1], base + "/bans?after=d_41");
    for (const discordId of [null, "43"]) {
        const bad = await signedIn(() => ({ bans: [{ ...row, discordId }], more: false }));
        await assert.rejects(bad.call("bans"), /Invalid ban list/);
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
