import test, { mock } from "node:test";
import assert from "node:assert/strict";
import vectors from "../../../packages/protocol/voice-signal-vectors.json" with { type: "json" };
import { parseVoiceSignalJson } from "../plugin/voiceSignal.ts";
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
        const transceiver = { track, options, receiver: { track: new Track() }, sender: { replaceTrack: async next => { await this.replacing?.(next, transceiver); transceiver.track = next; } } };
        this.transceivers.push(transceiver);
        return transceiver;
    }
    getTransceivers() { return this.transceivers; }
    setConfiguration(configuration) { this.configurations.push(configuration); }
    async createOffer(options) { this.offers.push(options); return { type: "offer", sdp: "v=0\r\n" }; }
    async setLocalDescription() { this.onicecandidate?.({ candidate: { candidate: "candidate:1 1 udp 1 10.0.0.1 9 typ relay", sdpMid: "0", sdpMLineIndex: 0 } }); }
    async setRemoteDescription(answer) { this.answer = answer; }
    added = [];
    async addIceCandidate(candidate) {
        assert.ok(this.answer, "A candidate needs the answer first");
        this.added.push(candidate);
    }
    close() { this.connectionState = "closed"; }
    become(state) { this.connectionState = state; this.onconnectionstatechange?.(); }
}

const settle = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

// Everything outside the engine. Frames in both directions go through the real decoder.
function setup(t, { capture, replaceTrack, sendFails, changed, random = () => 0 } = {}) {
    mock.timers.enable({ apis: ["setTimeout"] });
    let now = 0;
    const world = { wires: [], peers: [], streams: [], playbacks: [], states: [], captures: 0 };
    const engine = world.engine = createVoiceEngine({
        decode: (text, seq) => parseVoiceSignalJson(text, "gateway", seq),
        connect(handlers) {
            const wire = {
                sent: [], closed: false, received: 0,
                send(text) {
                    if (sendFails?.(JSON.parse(text))) throw new Error("the socket is gone");
                    wire.sent.push(parseVoiceSignalJson(text, "client", wire.sent.length + 1));
                },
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
            peer.replacing = replaceTrack;
            world.peers.push(peer);
            return peer;
        },
        now: () => now,
        random
    }, snapshot => {
        world.states.push(snapshot);
        changed?.(snapshot, world);
    });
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

test("a retry opens the microphone only after the host has agreed", async t => {
    for (const reason of ["unavailable", "authority"]) {
        const world = setup(t);
        await world.connect();
        world.wire().give("closed", { reason });
        world.silent();
        await world.wait(3000);
        assert.equal(world.wires.length, 2);
        assert.equal(world.state().phase, "joining");
        assert.equal(world.captures, 1, "No microphone before ready");
        world.silent();
        world.wire().give("closed", { reason: "denied" });
        await world.wait(60_000);
        assert.equal(world.captures, 1);
        world.engine.leave();
        mock.timers.reset();
    }
    const world = setup(t);
    await world.connect();
    world.wire().give("closed", { reason: "unavailable" });
    await world.wait(1000);
    world.wire().ready();
    await settle();
    assert.equal(world.captures, 2);
    assert.equal(world.state().microphone, true);
    assert.deepEqual(world.wire().types(), ["join", "offer", "candidate"]);
    assert.equal(world.peer().transceivers[0].track, world.mic());
});

test("a microphone that opens after the retry was lost is closed again", async t => {
    let allow;
    const world = setup(t, { capture: count => count === 2 && new Promise(resolve => { allow = resolve; }) });
    await world.connect();
    world.wire().give("closed", { reason: "unavailable" });
    await world.wait(1000);
    world.wire().ready();
    await settle();
    world.wire().drop();
    allow();
    await settle();
    world.silent();
    assert.equal(world.state().phase, "waiting");
});

test("only the last chosen microphone is used, whichever opens first", async t => {
    for (const order of [[2, 3], [3, 2]]) {
        const gates = new Map();
        const world = setup(t, { capture: count => count > 1 && new Promise(resolve => gates.set(count, resolve)) });
        await world.connect();
        void world.engine.changeMicrophone();
        void world.engine.changeMicrophone();
        await settle();
        const opened = [];
        for (const count of order) {
            gates.get(count)();
            await settle();
            opened.push([count, world.mic()]);
        }
        const last = opened.find(([count]) => count === 3)[1];
        assert.deepEqual(world.streams.filter(track => track.readyState === "live"), [last]);
        assert.equal(world.peer().transceivers[0].track, last);
        world.engine.leave();
        mock.timers.reset();
    }
});

test("a replacement microphone that opens after the end is closed again", async t => {
    let allow;
    const world = setup(t, { capture: count => count === 2 && new Promise(resolve => { allow = resolve; }) });
    await world.connect();
    void world.engine.changeMicrophone();
    await settle();
    world.engine.leave();
    allow();
    await settle();
    assert.equal(world.streams.length, 2);
    world.silent();
});

test("the old microphone stops before the new one is connected, and a failure leaves none open", async t => {
    let refuse;
    const world = setup(t, { replaceTrack: () => new Promise((_, reject) => { refuse = reject; }) });
    await world.connect();
    void world.engine.changeMicrophone();
    await settle();
    assert.deepEqual(world.streams.map(track => track.readyState), ["ended", "live"]);
    refuse(new Error("closed"));
    await settle();
    assert.equal(world.state().microphone, false);
    assert.equal(world.state().error.message, "closed");
});

for (const { name, outcome } of vectors.resume) {
    test(`client handles the shared resume outcome for ${name}`, async t => {
        const world = setup(t);
        await world.connect();
        const original = world.peer();
        world.wire().drop();
        await world.wait(500);
        assert.equal(world.wire().sent[0].resume, true);

        if (outcome === "refuse") {
            world.wire().drop();
            assert.equal(original.connectionState, "connected");
            await world.wait(9500);
            world.silent();
        } else if (outcome === "replaced") {
            world.wire().give("closed", { reason: "replaced" });
            world.silent();
            assert.equal(world.state().phase, "idle");
            const sockets = world.wires.length;
            await world.wait(120_000);
            assert.equal(world.wires.length, sockets, "Taking the seat back is up to the member");
        } else {
            world.wire().ready({ resumed: outcome === "resume" });
            await settle();
            assert.equal(world.peer() === original, outcome === "resume");
            assert.equal(world.captures, 1);
        }
    });
}

test("closing the old socket as replaced does not touch the resumed call", async t => {
    const world = setup(t);
    await world.connect();
    const [old] = world.wires;
    old.drop();
    await world.wait(500);
    world.wire().ready({ resumed: true });
    old.give("closed", { reason: "replaced" });
    old.drop();
    await world.wait(20_000);
    assert.equal(world.state().phase, "connected");
    assert.equal(world.state().microphone, true);
    assert.equal(world.wires.length, 2);
});

for (const udpArrives of [true, false]) {
    test(`mixed TURN waits briefly for UDP and ${udpArrives ? "offers as soon as it gathers" : "falls back to TCP"}`, async t => {
        const world = setup(t);
        await world.join();
        world.wire().ready({ turn: { ...turn, urls: [turn.urls[0], "turn:turn.example.org:3478?transport=tcp"] } });
        await settle();
        assert.deepEqual(world.wire().types(), ["join"]);
        await world.wait(1790);
        assert.deepEqual(world.wire().types(), ["join"]);
        if (udpArrives) {
            world.peer().onicecandidate({ candidate: {
                candidate: "candidate:1 1 udp 1 10.0.0.1 9 typ relay",
                sdpMid: "0", sdpMLineIndex: 0, type: "relay", url: turn.urls[0]
            } });
            await settle();
        } else {
            await world.wait(210);
        }
        assert.deepEqual(world.wire().types().slice(0, 2), ["join", "offer"]);
    });
}

test("leaving while gathering TURN candidates cancels the deferred offer", async t => {
    const world = setup(t);
    await world.join();
    world.wire().ready({ turn: { ...turn, urls: [turn.urls[0], "turn:turn.example.org:3478?transport=tcp"] } });
    await settle();
    world.engine.leave();
    await world.wait(2000);
    world.silent();
    assert.deepEqual(world.wire().types(), ["join", "leave"]);
});
