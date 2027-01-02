// A stage in the app: when the microphone opens and closes, and which seat is asked for.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import { setImmediate } from "node:timers/promises";

import "./desktopFixture.mjs";
import { BO, ME, person, setup, settle } from "./voiceEngineFixture.mjs";
const { createVoiceCall } = await import("../plugin/voiceCall.ts");
const { describeCall } = await import("../plugin/voiceScreen.ts");

const open = world => world.streams.filter(track => track.readyState === "live").length;
const join = world => world.wire().sent[0];

async function seated(world) {
    world.wire().ready();
    await settle();
    world.wire().give("answer", { sdp: "v=0\r\n" });
    await settle();
    world.wire().give("participants", { set: [person(ME, null), person(BO, 0)], left: [] });
    world.peer().become("connected");
    await settle();
}

async function audience(t, options) {
    const world = setup(t, options);
    void world.engine.join("hall", "publish", 1, true);
    await settle();
    await seated(world);
    return world;
}

async function speaker(t, options) {
    const world = await audience(t, options);
    void world.engine.speak();
    await settle();
    await seated(world);
    assert.deepEqual([world.state().seat, world.state().phase, world.state().microphone], ["publish", "connected", true]);
    return world;
}

test("everybody begins in the audience with a closed microphone, whatever seat is asked for", async t => {
    const world = await audience(t);
    assert.deepEqual([join(world).seat, join(world).takeover, world.captures, world.state().microphone], ["listen", true, 0, false]);
});

test("speaking opens the microphone and takes the new seat without leaving the old one before", async t => {
    const world = await audience(t);
    const before = world.wire();
    void world.engine.speak();
    await settle();
    assert.equal(before.closed, true);
    assert.ok(!before.types().includes("leave"), "the host would end the seat and the permission with it");
    assert.deepEqual([join(world).seat, join(world).takeover, join(world).resume, world.captures], ["publish", true, false, 1]);
    assert.equal(world.state().moving, true);
    await seated(world);
    assert.equal(world.state().moving, undefined);
    // A second click changes nothing.
    void world.engine.speak();
    await settle();
    assert.equal(world.wires.length, 2);
});

test("sent back: the microphone closes at once, and the audience comes back within half a second without a click", async t => {
    for (const random of [() => 0, () => 0.999]) {
        const world = await speaker(t, { random });
        world.wire().give("closed", { reason: "authority" });
        world.silent();
        assert.deepEqual([world.state().sentBack, world.state().moving], ["authority", true]);
        await world.wait(500);
        assert.deepEqual([join(world).seat, join(world).takeover, join(world).resume], ["listen", false, false]);
        await seated(world);
        assert.deepEqual([world.captures, world.state().microphone, world.state().phase, world.state().sentBack], [1, false, "connected", "authority"]);
        // A kick ends this seat too, and then nothing brings the member back.
        world.wire().give("closed", { reason: "authority" });
        await world.wait(3000);
        world.wire().give("closed", { reason: "denied" });
        await world.wait(600_000);
        assert.deepEqual([world.state().phase, world.state().ended, world.wires.length], ["idle", "denied", 4]);
        world.engine.leave();
        mock.timers.reset();
    }
});

test("whatever else ends the seat of a speaker, the next one is in the audience and opens no microphone", async t => {
    for (const reason of ["denied", "full", "expired", "unavailable"]) {
        const world = await speaker(t);
        world.wire().give("closed", { reason });
        world.silent();
        for (let i = 0; i < 6; i += 1) {
            await world.wait(15_000);
            assert.equal(join(world).seat, "listen", reason);
            world.wire().give("closed", { reason: "unavailable" });
        }
        await world.wait(15_000);
        await seated(world);
        assert.deepEqual([world.captures, open(world), world.state().sentBack], [1, 0, reason]);
        world.engine.leave();
        mock.timers.reset();
    }
    for (const reason of ["leave", "session", "replaced", "protocol"]) {
        const world = await speaker(t);
        world.wire().give("closed", { reason });
        await world.wait(600_000);
        world.silent();
        assert.deepEqual([world.state().phase, world.wires.length], ["idle", 2], reason);
        mock.timers.reset();
    }
});

test("without a microphone somebody who was let speak stays in the audience", async t => {
    const world = await audience(t, { capture: () => { throw Object.assign(new Error("no"), { name: "NotAllowedError" }); } });
    void world.engine.speak();
    await settle();
    await world.wait(500);
    assert.equal(join(world).seat, "listen");
    await seated(world);
    assert.deepEqual([world.state().phase, world.state().sentBack, open(world)], ["connected", "microphone", 0]);
});

test("stepping down closes the microphone before the host is asked, also if it never answers", async t => {
    const world = await speaker(t);
    void world.engine.listen();
    assert.equal(open(world), 0, "before anything else has run");
    await settle();
    assert.deepEqual([join(world).seat, join(world).takeover], ["listen", false]);
    await seated(world);
    assert.deepEqual([world.state().sentBack, world.captures], [undefined, 1]);
});

test("a lost connection keeps the seat of a speaker, and a refused return does not", async t => {
    const world = await speaker(t);
    world.wire().drop();
    await world.wait(500);
    assert.deepEqual([join(world).seat, typeof join(world).resume], ["publish", "string"]);
    assert.equal(open(world), 1);
    world.wire().give("closed", { reason: "denied" });
    assert.equal(open(world), 0);
    await world.wait(500);
    assert.deepEqual([join(world).seat, join(world).resume], ["listen", false]);
});

test("hands and invitations are known in a stage only", async t => {
    const world = await audience(t);
    assert.deepEqual(world.state().stage, { hands: [], invited: [] });
    world.wire().give("stage", { hands: [BO], invited: [ME] });
    assert.deepEqual(world.state().stage, { hands: [BO], invited: [ME] });
    assert.equal(open(world), 0, "an invitation opens nothing");
    world.wire().give("stage", { hands: [], invited: [] });
    assert.deepEqual(world.state().stage, { hands: [], invited: [] });
    world.engine.leave();
    mock.timers.reset();
    const voice = setup(t);
    await voice.connect("listen");
    void voice.engine.speak();
    void voice.engine.listen();
    await settle();
    assert.equal(voice.wires.length, 1, "a voice channel has no audience");
    voice.wire().give("stage", { hands: [], invited: [] });
    assert.equal(voice.state().ended, "protocol");
});

test("the screen says what happens, and not that the call was lost", async t => {
    const world = await speaker(t);
    const said = () => describeCall({ ...world.state(), error: undefined });
    assert.deepEqual(said(), { title: "Speaking", tone: "good" });
    world.wire().give("closed", { reason: "authority" });
    assert.deepEqual([said().title, said().tone], ["Moving to the audience", "busy"]);
    await world.wait(500);
    await seated(world);
    assert.equal(said().title, "In the audience");
    assert.match(said().problem, /You’re in the audience now/);
});

function pageCall(t, step = async () => ({ state: "done" }), clicked = () => true) {
    mock.timers.enable({ apis: ["setTimeout"] });
    const asked = [], joins = [];
    const voice = createVoiceCall({
        native: {
            async voiceStart(...args) { asked.push(args.at(-1)); }, async voiceConnect() {}, voiceNext: () => new Promise(() => {}),
            async voiceSend(_key, text) { joins.push(JSON.parse(text)); }, async voiceDisconnect() {}, async voiceStop() {},
            voiceStage(...args) { asked.push(args[1].do); return step(...args); }
        },
        newKey: randomUUID, clicked, decode() {}, now: () => 0, random: () => 0, play() {}, peer() {},
        async capture() { asked.push("capture"); return { getTracks: () => [], getAudioTracks: () => [] }; }
    });
    t.after(() => { voice.leave(); mock.timers.reset(); });
    const place = { visit: "v", accountId: "1", address: "a", channelId: "hall", channelName: "Hall", communityName: "Retro", stage: { canAsk: true, canModerate: false } };
    return { voice, asked, joins, place, wait: async () => { for (let i = 0; i < 10; i += 1) await setImmediate(); } };
}

test("the microphone opens only after the host's yes, and never without a click", async t => {
    for (const state of ["denied", "gone", "full", "limited", "unclear", "closing", "done"]) {
        const call = pageCall(t, async () => ({ state }));
        void call.voice.join(call.place, "publish");
        await call.wait();
        assert.deepEqual([call.asked, call.joins.map(({ seat }) => seat)], [["listen"], ["listen"]]);
        assert.deepEqual(await call.voice.stageStep({ do: "speak" }), { state });
        await call.wait();
        assert.deepEqual(call.asked, ["listen", "speak", ...state === "done" ? ["capture"] : []], state);
        call.voice.leave();
        mock.timers.reset();
    }
    let clicked = true;
    const call = pageCall(t, undefined, () => clicked);
    void call.voice.join(call.place, "listen");
    await call.wait();
    clicked = false;
    assert.equal(await call.voice.stageStep({ do: "speak" }), undefined);
    assert.deepEqual(call.asked, ["listen"]);
});

test("whoever has left before the host's yes does not begin to speak", async t => {
    const answer = Promise.withResolvers();
    const call = pageCall(t, () => answer.promise);
    void call.voice.join(call.place, "listen");
    await call.wait();
    const step = call.voice.stageStep({ do: "speak" });
    call.voice.leave();
    answer.resolve({ state: "done" });
    assert.equal(await step, undefined);
    await call.wait();
    assert.ok(!call.asked.includes("capture"));
});
