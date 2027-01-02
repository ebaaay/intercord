// A stage in the app's main process: which seats it passes on, and what it asks the host for.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import "./desktopFixture.mjs";
import { BO } from "./voiceEngineFixture.mjs";
const { createVoiceLine } = await import("../plugin/voiceBridge.ts");
const { createDesktopMembership } = await import("../plugin/desktopMembership.ts");
const { createChat, ForbiddenResponse, NonceConflict, NotFoundResponse, UnavailableResponse } = await import("../plugin/chat.ts");
const { numberOf } = await import("../plugin/membershipOnboarding.ts");

const frame = (seat, more) => JSON.stringify({ version: 1, seq: 1, type: "join", channel_id: "hall", seat, muted: false, deafened: false, takeover: false, resume: false, ...more });
const token = "r".repeat(42) + "A";
const turn = { urls: ["turn:turn.example.org:3478?transport=udp"], username: "1798300000:label", credential: "c2FtcGxlLWNyZWRlbnRpYWw=", expires_in_ms: 1 };

test("the main process passes the seat that speaks on only once after the host's yes", async () => {
    const sockets = [];
    const line = createVoiceLine("hall", "listen", handlers => {
        const socket = { sent: [], ...handlers };
        sockets.push(socket);
        return { send: text => socket.sent.push(JSON.parse(text)), close() {} };
    }, async urls => urls);
    const passed = (...join) => {
        line.connect();
        line.send(frame(...join));
        return sockets.at(-1).sent.length === 1;
    };
    const ready = async () => {
        sockets.at(-1).message(JSON.stringify({ version: 1, seq: 1, type: "ready", expires_in_ms: 60_000, resumed: false, resume_token: token, turn }));
        await setImmediate();
    };
    assert.ok(passed("listen", { takeover: true }));
    await ready();
    assert.ok(!passed("publish", { takeover: true }));
    line.permit();
    assert.ok(passed("publish", { takeover: true }));
    await ready();
    assert.ok(passed("publish", { resume: token }), "the same seat");
    assert.ok(!passed("publish", { takeover: true }), "not twice");
    assert.ok(passed("listen"));
    await ready();
    assert.ok(!passed("publish", { resume: token }), "the seat in the audience is no way to speak");
    assert.ok(!passed("listen", { takeover: true }), "only a click takes the seat of another device");
    line.stop();
});

// The real session of the main process with an invented host.
async function session({ stages = { version: 1 }, guildId = numberOf("https://good.example", "retro", "community", "retro") } = {}) {
    const requests = [], sockets = [], state = { answer: async () => undefined };
    const member = "m_" + "a".repeat(42) + "A";
    const connect = () => ({
        canSend: false,
        async request(_host, path) {
            if (path === "/.well-known/communities") return { version: 1, origin: "https://good.example", default: "retro", communities: { retro: "retro" } };
            return { id: "retro", name: "Retro", membership: { version: 1, direct: true }, signIn: { version: 1, issuer: "https://signin.example" },
                historyPagination: { version: 1 }, memberDirectory: { version: 1 }, voiceChat: { version: 1, transport: "sfu", encryption: "dtls-srtp", audioOnly: true },
                ...stages && { stageChannels: stages }, memberDiscordApi: { version: 1, guildId } };
        }
    });
    const membership = createDesktopMembership({
        anonymous: createChat(connect), connect, issuer: "https://signin.example", configured: () => true, trusts: () => true,
        identify: async () => ({ memberId: member, proof: "p", format: "icp2", discordId: "101" }),
        async request(origin, { method, path, body, credential }) {
            if (path.includes("/voice-states/")) { requests.push([method, path, body, credential]); return state.answer(); }
            return { metadata: { origin, community_id: "retro", member_id: member, remaining_ms: 900_000 }, credential: "A".repeat(43) };
        },
        watch() {}, turnLookup() {},
        voice(_origin, _path, _credential, _signal, handlers) {
            const socket = { sent: [], ...handlers };
            sockets.push(socket);
            return { send: text => socket.sent.push(JSON.parse(text)), close() {} };
        }
    });
    const sender = new EventEmitter(), visit = randomUUID(), key = randomUUID();
    const seen = await membership.observe({ sender }, visit, "101", "good.example");
    membership.action(sender, visit, "resume", seen.origin, seen.id);
    while (membership.status(sender, visit).state === "pending") await setImmediate();
    membership.startCall(sender, visit, key, "hall", "listen");
    return { membership, sender, key, visit, requests, sockets, state, step: (step, of = key) => membership.stage(sender, of, step) };
}

test("each step is one request with Discord's numbers, and names only people of this community", async t => {
    const s = await session();
    t.after(() => s.sender.emit("destroyed"));
    const guild = "/api/v10/guilds/" + numberOf("https://good.example", "retro", "community", "retro") + "/voice-states/";
    const channel = numberOf("https://good.example", "retro", "channel", "hall");
    for (const [step, user, body] of [
        [{ do: "lower" }, "@me", { request_to_speak_timestamp: null }],
        [{ do: "speak" }, "@me", { suppress: false }],
        [{ do: "decline" }, "@me", { suppress: true }],
        [{ do: "invite", member: BO, discordId: "7" }, "7", { suppress: false }],
        [{ do: "back", member: BO, discordId: "7" }, "7", { suppress: true }]
    ]) {
        assert.deepEqual(await s.step(step), { state: "done" });
        assert.deepEqual(s.requests.pop(), ["PATCH", guild + user, { channel_id: channel, ...body }, "A".repeat(43)]);
    }
    await s.step({ do: "raise" });
    assert.match(s.requests.pop()[2].request_to_speak_timestamp, /^\d{4}-.*Z$/);
    // A member from before hosts knew the Discord account has a number that the host makes.
    await s.step({ do: "invite", member: BO });
    assert.match(s.requests.pop()[1], /voice-states\/[1-9][0-9]{5,}$/);
    for (const step of [{ do: "invite" }, { do: "invite", member: "x" }, { do: "back", member: BO, discordId: "../7" }, { do: "toString" }, { do: 1 }, {}])
        assert.deepEqual(await s.step(step), { state: "invalid" });
    assert.deepEqual(await s.step({ do: "raise" }, randomUUID()), { state: "unauthorized" });
    assert.equal(s.requests.length, 0);
});

test("only a yes of the host permits the seat that speaks, and a host without stages gets no request", async t => {
    const s = await session();
    t.after(() => s.sender.emit("destroyed"));
    const speaks = () => {
        const line = s.membership.call(s.sender, s.key);
        line.connect();
        line.send(frame("publish", { takeover: true }));
        return s.sockets.at(-1).sent.length === 1;
    };
    for (const [answer, state] of [
        [() => { throw new ForbiddenResponse("no"); }, "denied"], [() => { throw new NotFoundResponse("no"); }, "gone"], [() => { throw new NonceConflict("no"); }, "full"],
        [() => { throw new UnavailableResponse("no"); }, "unclear"], [() => ({ voice: "closing" }), "closing"], [() => ({}), "unclear"]
    ]) {
        s.state.answer = async () => answer();
        assert.deepEqual(await s.step({ do: "speak" }), { state });
        assert.ok(!speaks(), state);
    }
    s.state.answer = async () => undefined;
    for (const step of [{ do: "raise" }, { do: "invite", member: BO }]) await s.step(step);
    assert.ok(!speaks(), "another step is no permission");
    await s.step({ do: "speak" });
    assert.ok(speaks());

    for (const without of [{ stages: false }, { stages: { version: 2 } }, { guildId: "5" }]) {
        const other = await session(without);
        t.after(() => other.sender.emit("destroyed"));
        assert.deepEqual(await other.step({ do: "raise" }), { state: "unauthorized" });
        assert.equal(other.requests.length, 0);
    }
});
