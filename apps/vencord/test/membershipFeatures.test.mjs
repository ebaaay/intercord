import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { createDesktopMembership } = await import("../plugin/desktopMembership.ts");
const { memberRequests } = await import("../plugin/membershipRequests.ts");
const { ForbiddenResponse, InvalidResponse, NonceConflict, UnauthorizedResponse } = await import("../plugin/chat.ts");
hooks.deregister();

const origin = "https://intercord.test", id = "retro", base = "/v1/communities/" + id;
const alice = "m_" + "A".repeat(43), bob = "m_" + "B".repeat(42) + "A", credential = "c".repeat(43);
const visit = "00000000-0000-4000-8000-000000000001";

// A signed-in session on an injected transport. reply answers each request made
// after sign-in, and can throw what the transport throws.
async function signedIn(reply) {
    const requests = [], sender = new EventEmitter();
    const membership = createDesktopMembership({
        anonymous: { discover: async () => ({ domain: "intercord.test", origin, id, name: "Retro", membership: { version: 1, direct: true } }) },
        connect: () => assert.fail("Unexpected anonymous request"),
        configured: () => true,
        identify: async () => ({ memberId: alice, proof: "proof", format: "icp2" }),
        async request(target, { signal, ...request }) {
            assert.equal(target, origin);
            assert.ok(signal instanceof AbortSignal);
            if (request.path === base + "/membership/resume") {
                return { metadata: { origin, community_id: id, member_id: alice, remaining_ms: 60_000 }, credential };
            }
            assert.equal(request.credential, credential);
            requests.push([request.method, request.path, request.body, request.limit]);
            return reply(request);
        },
        watch: () => assert.fail("Unexpected live socket")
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

test("ownership and moderation send only their own fields with the generation that was read", async () => {
    const targets = [{ member: bob, generation: 7 }];
    const { requests, call } = await signedIn(({ method, path }) => {
        if (method === "GET") {
            return path.endsWith("/ownership") ? { owner: alice, revision: 2, targets } : { members: targets, timeouts: [] };
        }
        throw new ForbiddenResponse();
    });
    await assert.rejects(call("consent", "https://other.test", id), /unavailable for this community/);
    await assert.rejects(call("consent", origin, "other"), /unavailable for this community/);
    assert.equal(requests.length, 0);
    await assert.rejects(call("consent", origin, id), /was denied/);
    await assert.rejects(call("transfer", bob), /was denied/);
    await assert.rejects(call("applyTimeout", bob, 60, "r-1"), /was denied/);
    await assert.rejects(call("kickMember", bob, "r-2"), /was denied/);
    assert.deepEqual(requests, [
        ["GET", base + "/ownership", undefined, 64 * 1024],
        ["POST", base + "/ownership/consent", { revision: 2 }, undefined],
        ["GET", base + "/ownership", undefined, 64 * 1024],
        ["POST", base + "/ownership/transfer", { target: bob, target_generation: 7, revision: 2 }, 16 * 1024],
        ["GET", base + "/moderation/timeouts", undefined, 256 * 1024],
        ["POST", base + "/moderation/timeouts",
            { target: bob, target_generation: 7, duration_seconds: 60, request_id: "r-1" }, 16 * 1024],
        ["GET", base + "/moderation/timeouts", undefined, 256 * 1024],
        ["POST", base + "/moderation/kicks", { target: bob, target_generation: 7, request_id: "r-2" }, 16 * 1024]
    ]);
});

test("a request missing from the feature's own table ends the session before the bearer is used", async () => {
    const { requests, call, state } = await signedIn(() => undefined);
    const rules = memberRequests.voice.splice(0);
    try {
        await assert.rejects(call("voiceLeave", lease), /Unsupported member request/);
    } finally {
        memberRequests.voice.push(...rules);
    }
    assert.equal(requests.length, 0);
    assert.equal(state(), "disconnected");
});
