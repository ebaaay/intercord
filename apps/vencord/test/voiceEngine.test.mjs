import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { parseVoiceSignalJson } from "../../../packages/protocol/voice.ts";
import { createVoiceEngine } from "../plugin/voiceEngine.ts";

const ME = "m_" + "a".repeat(42) + "A", BO = "m_" + "b".repeat(42) + "A", CY = "m_" + "c".repeat(42) + "A";
const turn = { urls: ["turn:turn.example.org:3478?transport=udp"], username: "1798300000:label", credential: "c2FtcGxlLWNyZWRlbnRpYWw=", expires_in_ms: 1 };
const person = (member, slot, more) => ({ member, muted: false, deafened: false, slot, ...more });

class Track extends EventTarget {
    enabled = true;
    readyState = "live";
    stop() { this.readyState = "ended"; }
}

class Peer {
    connectionState = "new";
    transceivers = [];
    offers = [];
    configurations = [];
    constructor(configuration) { this.configurations.push(configuration); }
    addTransceiver(track, options) {
        const transceiver = { track, options, receiver: { track: new Track() }, sender: { replaceTrack: async next => { transceiver.track = next; } } };
        this.transceivers.push(transceiver);
        return transceiver;
    }
    getTransceivers() { return this.transceivers; }
    setConfiguration(configuration) { this.configurations.push(configuration); }
    async createOffer(options) { this.offers.push(options); return { type: "offer", sdp: "v=0\r\n" }; }
    async setLocalDescription() { this.onicecandidate?.({ candidate: { candidate: "candidate:1 1 udp 1 10.0.0.1 9 typ relay", sdpMid: "0", sdpMLineIndex: 0 } }); }
    async setRemoteDescription(answer) { this.answer = answer; }
    async addIceCandidate() {}
    close() { this.connectionState = "closed"; }
    become(state) { this.connectionState = state; this.onconnectionstatechange?.(); }
}

const settle = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

// Everything outside the engine. Frames in both directions go through the real decoder.
function setup(t, { capture, random = () => 0 } = {}) {
    mock.timers.enable({ apis: ["setTimeout"] });
    let now = 0;
    const world = { wires: [], peers: [], streams: [], playbacks: [], states: [], captures: 0 };
    const engine = world.engine = createVoiceEngine({
        decode: (text, seq) => parseVoiceSignalJson(text, "gateway", seq),
        connect(handlers) {
            const wire = {
                sent: [], closed: false, received: 0,
                send(text) { wire.sent.push(parseVoiceSignalJson(text, "client", wire.sent.length + 1)); },
                close() { wire.closed = true; },
                give(type, fields) { handlers.message(JSON.stringify({ version: 1, seq: wire.received += 1, type, ...fields })); },
                ready(fields) { wire.give("ready", { expires_in_ms: 60_000, resumed: false, turn, ...fields }); },
                raw: handlers.message,
                drop: handlers.close,
                types: () => wire.sent.map(signal => signal.type)
            };
            world.wires.push(wire);
            return wire;
        },
        async capture() {
            world.captures += 1;
            await capture?.(world.captures);
            const track = new Track();
            const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
            world.streams.push(track);
            return stream;
        },
        play() {
            const playback = { silent: true, stopped: false, setSilent(value) { playback.silent = value; }, stop() { playback.stopped = true; } };
            world.playbacks.push(playback);
            return playback;
        },
        peer(configuration) {
            const peer = new Peer(configuration);
            world.peers.push(peer);
            return peer;
        },
        now: () => now,
        random
    }, snapshot => world.states.push(snapshot));
    world.wait = async ms => { now += ms; mock.timers.tick(ms); await settle(); };
    world.wire = () => world.wires.at(-1);
    world.peer = () => world.peers.at(-1);
    world.mic = () => world.streams.at(-1);
    world.state = () => engine.snapshot();
    world.join = async (seat = "publish") => {
        void engine.join("lounge", seat);
        await settle();
    };
    world.connect = async seat => {
        await world.join(seat);
        world.wire().ready();
        await settle();
        world.wire().give("answer", { sdp: "v=0\r\n" });
        await settle();
        world.wire().give("participants", { set: [person(ME, null), person(BO, 0)], left: [] });
        world.peer().become("connected");
        await settle();
    };
    // Nothing of the call may be left, whatever ended it.
    world.silent = () => {
        assert.deepEqual(world.streams.map(track => track.readyState).filter(state => state === "live"), []);
        assert.ok(world.peers.every(peer => peer.connectionState === "closed"));
        assert.ok(world.playbacks.every(playback => playback.stopped));
        assert.equal(world.state().microphone, false);
    };
    t.after(() => { engine.leave(); mock.timers.reset(); });
    return world;
}

test("no microphone before a click, and none for a listener", async t => {
    const world = setup(t);
    await settle();
    assert.equal(world.captures, 0);
    assert.equal(world.wires.length, 0);
    await world.connect("listen");
    assert.equal(world.captures, 0);
    assert.equal(world.wire().sent[0].seat, "listen");
    assert.equal(world.peer().transceivers[0].options.direction, "inactive");
    assert.equal(world.state().microphone, false);
});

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

test("leaving while the system asks for the microphone leaves no open microphone", async t => {
    let allow;
    const world = setup(t, { capture: () => new Promise(resolve => { allow = resolve; }) });
    await world.join();
    world.engine.leave();
    allow();
    await settle();
    assert.equal(world.streams.length, 1);
    world.silent();
    assert.equal(world.wires.length, 0);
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
    assert.deepEqual(world.wire().types().slice(3), ["mute", "deafen", "deafen", "mute", "deafen", "deafen"]);
});

test("a change before ready is told right after it", async t => {
    const world = setup(t);
    await world.join();
    world.engine.setMuted(true);
    assert.deepEqual(world.wire().types(), ["join"]);
    world.wire().ready();
    assert.deepEqual(world.wire().sent[1], { version: 1, seq: 2, type: "mute", muted: true });
});

for (const [reason, retried] of Object.entries({
    leave: false, session: false, denied: false, full: false, replaced: false, protocol: false,
    expired: true, unavailable: true, authority: true
})) {
    test(`"${reason}" stops the microphone and the connection at once and ${retried ? "tries" : "never tries"} again`, async t => {
        const world = setup(t);
        await world.connect();
        world.wire().give("closed", { reason });
        world.silent();
        assert.equal(world.state().ended, reason);
        assert.equal(world.state().phase, retried ? "waiting" : "idle");
        await world.wait(5000);
        assert.equal(world.wires.length, retried ? 2 : 1);
        if (retried) {
            const [join] = world.wire().sent;
            assert.equal(join.takeover, false);
            assert.equal(join.resume, false);
        }
    });
}

test("a second loss of rights waits for the member", async t => {
    const world = setup(t);
    await world.connect();
    world.wire().give("closed", { reason: "authority" });
    await world.wait(500);
    world.wire().give("closed", { reason: "authority" });
    world.silent();
    await world.wait(120_000);
    assert.equal(world.wires.length, 2);
    assert.equal(world.state().phase, "idle");
});

test("tries ten times with a growing delay, then asks the member", async t => {
    const world = setup(t);
    await world.join();
    const waits = [];
    for (let i = 0; i < 11; i += 1) {
        world.wire().give("closed", { reason: "unavailable" });
        const { length } = world.wires;
        let waited = 0;
        while (world.wires.length === length && waited < 60_000) {
            await world.wait(500);
            waited += 500;
        }
        waits.push(waited);
    }
    assert.deepEqual(waits, [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000, 30_000, 30_000, 60_000]);
    assert.equal(world.state().phase, "idle");
    world.silent();
});

test("a dropped socket keeps the microphone, the connection and the sound", async t => {
    const world = setup(t);
    await world.connect();
    const peer = world.peer();
    world.wire().drop();
    assert.equal(world.state().phase, "reconnecting");
    assert.equal(world.state().microphone, true);
    assert.equal(peer.connectionState, "connected");
    assert.equal(world.playbacks[0].silent, false);
    world.engine.setMuted(true);
    assert.equal(world.mic().enabled, false);
    await world.wait(500);
    assert.deepEqual(world.wire().sent, [{
        version: 1, seq: 1, type: "join", channel_id: "lounge", seat: "publish", muted: true, deafened: false, takeover: false, resume: true
    }]);
    world.wire().ready({ resumed: true });
    assert.equal(world.state().phase, "connected");
    // The first list replaces the room. BO left meanwhile, and nobody else has the slot.
    world.wire().give("participants", { set: [person(ME, null), person(CY, 1)], left: [] });
    assert.deepEqual([...world.state().participants.keys()], [ME, CY]);
    assert.equal(world.playbacks[0].silent, true);
    assert.equal(world.playbacks[1].silent, false);
    assert.equal(world.peers.length, 1);
    assert.equal(world.captures, 1);
    assert.deepEqual(world.wire().types(), ["join"]);
    await world.wait(20_000);
    assert.equal(world.state().phase, "connected");
});

test("a resumed socket does not claim sound while the media path is down", async t => {
    const world = setup(t);
    await world.connect();
    await world.wait(6000);
    world.peer().become("failed");
    world.wire().drop();
    await world.wait(500);
    world.wire().ready({ resumed: true });
    await settle();
    assert.equal(world.state().phase, "reconnecting");
    world.peer().become("connected");
    assert.equal(world.state().phase, "connected");
});

test("only a steady minute gives the retries back", async t => {
    const world = setup(t);
    const delay = async () => {
        world.wire().give("closed", { reason: "unavailable" });
        const { length } = world.wires;
        let waited = 0;
        while (world.wires.length === length && waited < 60_000) {
            await world.wait(500);
            waited += 500;
        }
        return waited;
    };
    await world.connect();
    assert.equal(await delay(), 1000);
    world.wire().ready();
    await world.wait(5000);
    assert.equal(await delay(), 2000);
    world.wire().ready();
    await settle();
    world.wire().give("answer", { sdp: "v=0\r\n" });
    world.peer().become("connected");
    await world.wait(30_000);
    world.wire().ready({ resumed: true });
    await world.wait(30_000);
    assert.equal(await delay(), 1000);
});

test("a resume that brings a new seat rebuilds the connection with the same microphone", async t => {
    const world = setup(t);
    await world.connect();
    const [old] = world.peers;
    world.wire().drop();
    await world.wait(500);
    world.wire().ready();
    await settle();
    assert.equal(old.connectionState, "closed");
    assert.equal(world.peers.length, 2);
    assert.equal(world.captures, 1);
    assert.equal(world.state().participants.size, 0);
    assert.deepEqual(world.wire().types(), ["join", "offer", "candidate"]);
});

test("ten seconds without the socket end the call and join afresh", async t => {
    const world = setup(t);
    await world.connect();
    world.wire().drop();
    let waited = 0;
    while (world.state().phase === "reconnecting") {
        await world.wait(100);
        waited += 100;
        if (!world.wire().closed) world.wire().drop();
    }
    assert.equal(waited, 10_000);
    world.silent();
    assert.ok(world.wires.slice(1).every(({ sent }) => sent[0].resume));
    assert.ok(world.wires.length > 4, "It must try several times");
    await world.wait(1500);
    assert.equal(world.wire().sent[0].resume, false);
    assert.equal(world.wire().sent[0].takeover, false);
});

test("a kick while reconnecting ends the call at once", async t => {
    const world = setup(t);
    await world.connect();
    world.wire().drop();
    await world.wait(500);
    world.wire().give("closed", { reason: "denied" });
    world.silent();
    assert.equal(world.state().phase, "idle");
});

for (const [status, reason] of [[401, "session"], [403, "denied"]]) {
    test(`an upgrade refused with ${status} ends the call as ${reason}`, async t => {
        const world = setup(t);
        await world.connect();
        world.wire().drop();
        await world.wait(500);
        world.wire().drop(status);
        world.silent();
        assert.equal(world.state().ended, reason);
        assert.equal(world.state().phase, "idle");
    });
}

test("a socket lost before the first answer cannot be resumed", async t => {
    const world = setup(t);
    await world.join();
    world.wire().ready();
    await settle();
    world.wire().drop();
    world.silent();
    assert.equal(world.state().phase, "waiting");
});

test("a lost answer to an ICE restart is asked for again after the resume", async t => {
    const world = setup(t);
    await world.connect();
    await world.wait(6000);
    world.engine.networkChanged();
    await settle();
    assert.equal(world.wire().types().at(-2), "offer");
    world.wire().drop();
    await world.wait(500);
    world.wire().ready({ resumed: true });
    await settle();
    assert.deepEqual(world.wire().types(), ["join", "offer", "candidate"]);
    assert.equal(world.peers.length, 1);
    assert.deepEqual(world.peer().offers, [undefined, { iceRestart: true }, { iceRestart: true }]);
});

test("a lost media path restarts ICE with the newest relay password and keeps its distance", async t => {
    const world = setup(t);
    await world.connect();
    await world.wait(1000);
    world.wire().ready({ resumed: true, turn: { ...turn, username: "1798300060:next" } });
    world.peer().become("disconnected");
    assert.equal(world.state().phase, "reconnecting");
    await world.wait(2000);
    assert.equal(world.peer().offers.length, 1, "Six seconds must lie between two offers");
    await world.wait(3000);
    assert.equal(world.peer().offers.length, 2);
    assert.equal(world.peer().configurations.at(-1).iceServers[0].username, "1798300060:next");
    world.wire().give("answer", { sdp: "v=0\r\n" });
    world.peer().become("connected");
    assert.equal(world.state().phase, "connected");
});

test("a short interruption restarts nothing", async t => {
    const world = setup(t);
    await world.connect();
    await world.wait(6000);
    world.peer().become("disconnected");
    await world.wait(1900);
    world.peer().become("connected");
    await world.wait(5000);
    assert.equal(world.peer().offers.length, 1);
});

test("media that never connects ends the seat", async t => {
    const world = setup(t);
    await world.join();
    world.wire().ready();
    await settle();
    world.wire().give("answer", { sdp: "v=0\r\n" });
    await world.wait(19_999);
    assert.equal(world.state().phase, "joining");
    await world.wait(1);
    world.silent();
    assert.equal(world.state().ended, "unavailable");
});

test("renews at half the lease, and ends the call itself when the lease runs out", async t => {
    const world = setup(t);
    await world.connect();
    const renewals = () => world.wire().types().filter(type => type === "renew").length;
    await world.wait(29_999);
    assert.equal(renewals(), 0);
    await world.wait(1);
    assert.equal(renewals(), 1);
    await world.wait(15_000);
    assert.equal(renewals(), 2, "An unanswered renewal is repeated after 15 seconds");
    world.wire().ready({ resumed: true });
    await world.wait(59_999);
    assert.equal(world.state().phase, "connected");
    await world.wait(1);
    world.silent();
    assert.equal(world.state().ended, "expired");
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

test("the first join cannot be answered with a kept seat", async t => {
    const world = setup(t);
    await world.join();
    world.wire().ready({ resumed: true });
    assert.equal(world.state().ended, "protocol");
});

test("after leaving nothing arrives, retries or plays", async t => {
    const world = setup(t);
    await world.connect();
    const wire = world.wire();
    world.engine.leave();
    assert.equal(wire.types().at(-1), "leave");
    world.silent();
    wire.give("closed", { reason: "unavailable" });
    wire.drop();
    await world.wait(120_000);
    assert.equal(world.wires.length, 1);
    assert.equal(world.state().phase, "idle");
    assert.equal(world.state().ended, undefined);
});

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
    world.mic().dispatchEvent(new Event("ended"));
    await settle();
    assert.equal(world.state().phase, "connected");
    assert.equal(world.state().microphone, false);
    assert.equal(world.state().error.message, "none");
});
