import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { BO, CY, person, resumeToken, settle, setup } from "./voiceEngineFixture.mjs";

test("a click joins, offers one sending and 16 receiving sections, and connects", async t => {
    const world = setup(t);
    await world.join();
    assert.equal(world.state().phase, "joining");
    assert.equal(world.state().microphone, true);
    assert.deepEqual(world.wire().sent, [{
        version: 1, seq: 1, type: "join", channel_id: "lounge", seat: "publish", muted: false, deafened: false, takeover: true, resume: false
    }]);
    world.wire().ready();
    await settle();
    const [configuration] = world.peer().configurations;
    assert.equal(configuration.iceTransportPolicy, "relay");
    assert.equal(configuration.bundlePolicy, "max-bundle");
    assert.deepEqual(world.peer().transceivers.map(({ options }) => options.direction), ["sendonly", ...Array(16).fill("recvonly")]);
    assert.deepEqual(world.wire().types(), ["join", "offer", "candidate"]);
    world.wire().give("answer", { sdp: "v=0\r\n" });
    await settle();
    assert.equal(world.state().phase, "joining");
    world.peer().become("connected");
    assert.equal(world.state().phase, "connected");
});

test("without a microphone the call does not start and says why", async t => {
    const failure = new Error("denied");
    const world = setup(t, { capture: async () => { throw failure; } });
    await world.join();
    assert.equal(world.state().phase, "idle");
    assert.equal(world.state().ended, "microphone");
    assert.equal(world.state().error, failure);
    await world.wait(120_000);
    assert.equal(world.captures, 1);
});

test("a slot plays only while someone holds it", async t => {
    const world = setup(t);
    await world.connect();
    const playing = () => world.playbacks.flatMap(({ silent }, slot) => silent ? [] : [slot]);
    assert.deepEqual(playing(), [0]);
    world.wire().give("participants", { set: [person(CY, 3)], left: [] });
    assert.deepEqual(playing(), [0, 3]);
    world.wire().give("participants", { set: [person(CY, 5)], left: [BO] });
    assert.deepEqual(playing(), [5]);
    world.engine.setDeafened(true);
    assert.deepEqual(playing(), []);
    world.engine.setDeafened(false);
    assert.deepEqual(playing(), [5]);
});

test("mute and deafen stop sending at once, and undeafen keeps an earlier mute", async t => {
    const world = setup(t);
    world.engine.setMuted(true);
    await world.connect();
    assert.equal(world.wire().sent[0].muted, true);
    assert.equal(world.mic().enabled, false);
    world.engine.setMuted(false);
    assert.equal(world.mic().enabled, true);
    world.engine.setDeafened(true);
    assert.equal(world.mic().enabled, false, "Deafening alone must stop sending");
    world.engine.setDeafened(false);
    assert.equal(world.mic().enabled, true);
    world.engine.setMuted(true);
    world.engine.setDeafened(true);
    world.engine.setDeafened(false);
    assert.equal(world.mic().enabled, false);
    assert.deepEqual(world.wire().sent.slice(3).map(({ version, seq, ...message }) => message), [
        { type: "mute", muted: false },
        { type: "deafen", deafened: true }, { type: "deafen", deafened: false },
        { type: "mute", muted: true },
        { type: "deafen", deafened: true }, { type: "deafen", deafened: false }
    ]);
});

test("a change before ready is told right after it", async t => {
    const world = setup(t);
    await world.join();
    world.engine.setMuted(true);
    assert.deepEqual(world.wire().types(), ["join"]);
    world.wire().ready();
    assert.deepEqual(world.wire().sent[1], { version: 1, seq: 2, type: "mute", muted: true });
});

for (const [name, act] of Object.entries({
    "text that is not a message": wire => wire.raw("{}"),
    "a repeated number": wire => { wire.received -= 1; wire.give("speaking", { members: [] }); },
    "an answer without an offer": wire => wire.give("answer", { sdp: "v=0\r\n" }),
    "a second new seat": wire => wire.ready()
})) {
    test(`${name} ends the call as a protocol fault`, async t => {
        const world = setup(t);
        await world.connect();
        act(world.wire());
        world.silent();
        assert.equal(world.state().ended, "protocol");
        assert.ok(world.wire().closed);
    });
}

test("a call in Discord ends this one and says why", async t => {
    const world = setup(t);
    await world.connect();
    world.engine.leave("discord");
    world.silent();
    assert.equal(world.state().ended, "discord");
    await world.wait(120_000);
    assert.equal(world.captures, 1);
});

test("joining another channel leaves the first one", async t => {
    const world = setup(t);
    await world.connect();
    const [first] = world.wires;
    void world.engine.join("games", "publish");
    await settle();
    assert.equal(first.types().at(-1), "leave");
    assert.equal(world.wire().sent[0].channel_id, "games");
    assert.deepEqual(world.streams.map(track => track.readyState), ["ended", "live"]);
});

test("another microphone replaces the old one without a new offer", async t => {
    const world = setup(t);
    await world.connect();
    world.engine.setMuted(true);
    world.mic().dispatchEvent(new Event("ended"));
    await settle();
    assert.equal(world.streams.length, 2);
    assert.equal(world.streams[0].readyState, "ended");
    assert.equal(world.peer().transceivers[0].track, world.mic());
    assert.equal(world.mic().enabled, false, "The new microphone must stay muted");
    assert.equal(world.peer().offers.length, 1);
});

test("without another microphone the call goes on and says so", async t => {
    const world = setup(t, { capture: async count => { if (count > 1) throw new Error("none"); } });
    await world.connect();
    world.mic().stop();
    world.mic().dispatchEvent(new Event("ended"));
    await settle();
    assert.equal(world.state().phase, "connected");
    assert.equal(world.state().microphone, false);
    assert.equal(world.state().error.message, "none");
});

test("a room takes 64 members and not one more", async t => {
    const world = setup(t);
    await world.connect();
    const guests = Array.from({ length: 63 }, (_, i) => person("m_" + String(i).padStart(42, "x") + "A", null));
    world.wire().give("participants", { set: guests.slice(0, 62), left: [] });
    assert.equal(world.state().participants.size, 64);
    assert.equal(world.state().phase, "connected");
    world.wire().give("participants", { set: guests.slice(62), left: [] });
    world.silent();
    assert.equal(world.state().ended, "protocol");
});

test("two members in one slot is a protocol fault", async t => {
    const world = setup(t);
    await world.connect();
    world.wire().give("participants", { set: [person(CY, 0)], left: [] });
    world.silent();
    assert.equal(world.state().ended, "protocol");
});

test("two screens in a room are a protocol fault, also in two messages", async t => {
    const world = setup(t, { version: 2 });
    await world.connect();
    const shows = (member, slot, screen) => person(member, slot, { camera: false, screen });
    world.wire().give("participants", { set: [shows(BO, 0, true)], left: [] });
    world.wire().give("participants", { set: [shows(BO, 0, false), shows(CY, 1, true)], left: [] });
    assert.equal(world.state().phase, "connected", "one after the other is fine");
    world.wire().give("participants", { set: [shows(BO, 0, true)], left: [] });
    world.silent();
    assert.equal(world.state().ended, "protocol");
});

test("a slot may pass to another member in one message", async t => {
    const world = setup(t);
    await world.connect();
    world.wire().give("participants", { set: [person(CY, 0)], left: [BO] });
    assert.equal(world.state().phase, "connected");
    assert.equal(world.playbacks[0].silent, false);
});

test("candidates that come before the answer wait for it, and only so many", async t => {
    const candidate = { candidate: "candidate:1 1 udp 1 10.0.0.1 9 typ host", sdp_mid: "0" };
    const world = setup(t);
    await world.join();
    world.wire().ready();
    await settle();
    world.wire().give("candidate", candidate);
    assert.deepEqual(world.peer().added, []);
    world.wire().give("answer", { sdp: "v=0\r\n" });
    await settle();
    assert.equal(world.peer().added.length, 1);
    world.wire().give("candidate", candidate);
    assert.equal(world.peer().added.length, 2);
    world.engine.leave();
    mock.timers.reset();

    const flood = setup(t);
    await flood.join();
    flood.wire().ready();
    await settle();
    for (let i = 0; i < 32; i += 1) flood.wire().give("candidate", candidate);
    assert.equal(flood.state().phase, "joining", "32 candidates may wait");
    flood.wire().give("candidate", candidate);
    assert.equal(flood.state().ended, "protocol");
});

test("nothing but ready may come first", async t => {
    const world = setup(t);
    await world.join();
    world.wire().give("speaking", { members: [] });
    assert.equal(world.state().ended, "protocol");
});

test("sends at most 32 candidates for an offer", async t => {
    const world = setup(t);
    await world.connect();
    const candidate = { candidate: "candidate:1 1 udp 1 10.0.0.1 9 typ relay", sdpMid: "0", sdpMLineIndex: 0 };
    for (let i = 0; i < 40; i += 1) world.peer().onicecandidate({ candidate });
    assert.equal(world.wire().types().filter(type => type === "candidate").length, 32);
});

test("losing the socket while an answer is applied keeps the call", async t => {
    const world = setup(t);
    await world.connect();
    await world.wait(6000);
    world.engine.networkChanged();
    await settle();
    let apply;
    world.peer().setRemoteDescription = () => new Promise(resolve => { apply = resolve; });
    world.wire().give("answer", { sdp: "v=0\r\n" });
    world.wire().drop();
    apply();
    await settle();
    assert.equal(world.state().phase, "reconnecting");
    assert.equal(world.state().microphone, true);
    await world.wait(500);
    assert.equal(world.wires.length, 2);
    assert.equal(world.wire().sent[0].resume, resumeToken);
    world.wire().ready({ resumed: true });
    await settle();
    assert.equal(world.state().phase, "connected");
    assert.equal(world.peers.length, 1);
    assert.equal(world.captures, 1);
});
