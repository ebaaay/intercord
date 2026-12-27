// Kept sessions and renewal together, with a host that answers from memory.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import "./desktopFixture.mjs";
const { createDesktopMembership } = await import("../plugin/desktopMembership.ts");
const { createChat, UnavailableResponse } = await import("../plugin/chat.ts");

const member = "m_" + "a".repeat(43);

function setup() {
    const hosts = new Map(), log = [], voice = [];
    const state = { renewal: undefined };
    let serial = 0;
    const connect = () => ({
        canSend: false,
        async request(host, path) {
            const { origin, id } = hosts.get(host);
            if (path === "/.well-known/communities") return { version: 1, origin, default: "retro", communities: { retro: id } };
            return { id, name: "Retro", membership: { version: 1, direct: true }, signIn: { version: 1, issuer: "https://signin.example" } };
        }
    });
    const membership = createDesktopMembership({
        anonymous: createChat(connect), connect, issuer: "https://signin.example", configured: () => true, trusts: () => true,
        identify: async () => ({ memberId: member, proof: "p", format: "icp2", discordId: "101" }),
        async request(origin, { method, path, credential }) {
            log.push({ method, path, credential, host: new URL(origin).host });
            if (path.endsWith("/renew")) return state.renewal();
            if (method === "DELETE") return undefined;
            return {
                metadata: { origin, community_id: path.split("/")[3], member_id: member, remaining_ms: 900_000 },
                credential: String(++serial).padStart(43, "A")
            };
        },
        watch() {},
        voice(origin) {
            voice.push(origin);
            return { send() {}, close() {} };
        }
    });
    const sender = new EventEmitter();
    // Opens a community, signs in when needed, and says which it was.
    async function open(host, account = "101") {
        if (!hosts.has(host)) hosts.set(host, { origin: "https://" + host, id: "retro" });
        const visit = randomUUID();
        const seen = await membership.observe({ sender }, visit, account, host);
        if (seen.state === "ready") {
            membership.action(sender, visit, "resume", seen.origin, seen.id);
            for (let i = 0; i < 50 && membership.status(sender, visit).state === "pending"; i++) await setImmediate();
            assert.equal(membership.status(sender, visit).state, "active");
        }
        return { visit, state: seen.state };
    }
    const ended = () => log.filter(({ method }) => method === "DELETE").map(({ host }) => host);
    return { membership, sender, hosts, log, voice, state, open, ended };
}

test("a 17th kept community ends only the one that was left the longest ago", async () => {
    const warnings = [];
    const warned = warning => warnings.push(warning.name);
    process.on("warning", warned);
    const s = setup();
    const host = n => `c${n}.example`;
    for (let n = 0; n < 16; n++) await s.open(host(n));
    // The 16th is still shown, so 15 are kept. Showing the first again makes the second the oldest.
    assert.equal((await s.open(host(0))).state, "active");
    assert.deepEqual(s.ended(), []);
    await s.open(host(16));
    assert.deepEqual(s.ended(), []);
    await s.open(host(17));
    assert.deepEqual(s.ended(), [host(1)]);
    await s.open(host(18));
    assert.deepEqual(s.ended(), [host(1), host(2)]);
    // The view that is left makes room before the next one opens, so this ends one more.
    for (const n of [0, 4, 15, 16, 17, 18]) assert.equal((await s.open(host(n))).state, "active", host(n));
    assert.deepEqual(s.ended(), [host(1), host(2), host(3)]);

    // One set of listeners for the view and one for everything kept.
    for (const name of ["destroyed", "did-navigate", "render-process-gone"]) assert.equal(s.sender.listenerCount(name), 2);
    await setImmediate();
    process.off("warning", warned);
    assert.deepEqual(warnings, []);

    // The end of the page ends all of them, each once.
    s.sender.emit("destroyed");
    assert.equal(new Set(s.ended()).size, 19);
    assert.equal(s.ended().length, 19);
    assert.equal(s.sender.listenerCount("destroyed"), 0);
});

test("a community with a running call never makes room for another one", async () => {
    const s = setup();
    const host = n => `c${n}.example`;
    const handlers = { message() {}, close() {} };
    // The call is in the very first community, so it is always the oldest.
    const { visit } = await s.open(host(0));
    s.membership.startCall(s.sender, visit, "call");
    for (let n = 1; n < 20; n++) await s.open(host(n));
    assert.deepEqual(s.ended(), [host(1), host(2), host(3)]);
    s.membership.connectCall(s.sender, "call", handlers);
    assert.deepEqual(s.voice, ["https://" + host(0)]);
    // After the call it is the oldest again.
    s.membership.endCall(s.sender, "call");
    await s.open(host(20));
    assert.deepEqual(s.ended(), [host(1), host(2), host(3), host(0)]);
    assert.throws(() => s.membership.connectCall(s.sender, "call", handlers), /No voice call/);
});

test("a kept session belongs to one Discord account and one address", async () => {
    for (const [name, account, moved] of [["another account", "102"], ["another address of the same host", "101", true]]) {
        const s = setup();
        await s.open("good.example");
        if (moved) s.hosts.set("other.example", { origin: "https://good.example", id: "retro" });
        const next = await s.open(moved ? "other.example" : "good.example", account);
        assert.equal(next.state, "ready", name + " must sign in");
    }
    // Opening anything as somebody else ends what the first account kept.
    const s = setup();
    await s.open("good.example");
    await s.open("second.example");
    await s.open("third.example", "102");
    assert.deepEqual(s.ended().sort(), ["good.example", "second.example"]);
});

test("20 seconds after an unanswered renewal the old bearer only signs out", async t => {
    const s = setup();
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    s.state.renewal = () => { throw new UnavailableResponse("lost"); };
    const { visit } = await s.open("good.example");
    const ordinary = () => s.membership.ownership(s.sender, visit).catch(error => error);
    const sent = path => s.log.filter(entry => entry.path.endsWith(path)).length;
    async function pass(ms) {
        t.mock.timers.tick(ms);
        for (let i = 0; i < 5; i++) await setImmediate();
    }

    await ordinary();
    assert.equal(sent("/ownership"), 1);
    await pass(10 * 60_000);
    assert.ok(sent("/renew") >= 1);
    await ordinary();
    assert.equal(sent("/ownership"), 2, "a short doubt changes nothing");

    await pass(21_000);
    assert.ok(await ordinary() instanceof UnavailableResponse);
    assert.equal(sent("/ownership"), 2, "nothing may be sent with a bearer that may have been replaced");
    const digests = sent("/renew");
    assert.equal(await s.membership.leave(s.sender, visit), false);
    assert.equal(sent("/membership"), 0, "leaving is an ordinary request");
    assert.ok(digests >= 1);

    // Signing out works with a replaced bearer.
    const again = setup();
    again.state.renewal = s.state.renewal;
    const second = await again.open("good.example");
    await pass(10 * 60_000);
    await pass(21_000);
    assert.equal(await again.membership.signOut(again.sender, second.visit), true);
    assert.deepEqual(again.ended(), ["good.example"]);
});
