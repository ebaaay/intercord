// The devices and the volume that were chosen in Discord, with stand-ins for its store and for Chromium's devices.
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { CHOICE_UNKNOWN } from "../plugin/mediaCapture.ts";
import { createRuntime } from "./componentRuntime.mjs";

const device = (kind, deviceId, label) => ({ kind, deviceId, label });
const usual = [
    device("audioinput", "default", "Default - Headset (Acme)"), device("audioinput", "c1", "Headset (Acme) (1234:abcd)"), device("audioinput", "c2", "Webcam"),
    device("audiooutput", "c3", "Speakers"), device("audiooutput", "c4", "Headset (Acme)")
];

function setup({ input = "default", output = "default", volume = 100, devices = usual, inputs, outputs, capture, store: broken } = {}) {
    const asked = [], played = [], listeners = new Set();
    const state = { input, output, volume };
    const store = {
        getInputDeviceId: () => state.input, getOutputDeviceId: () => state.output, getOutputVolume: () => state.volume,
        getInputDevices: () => inputs ?? { default: { id: "default", name: "Default" }, d1: { id: "d1", name: "Headset (Acme)" }, d2: { id: "d2", name: "Webcam" } },
        getOutputDevices: () => outputs ?? { default: { id: "default", name: "Default" }, d3: { id: "d3", name: "Speakers" } },
        getEchoCancellation: () => false, getNoiseSuppression: () => true, getAutomaticGainControl: () => false,
        isEnabled: () => true, isSelfMute: () => false, isSelfDeaf: () => false, getMode: () => "VOICE_ACTIVITY", getSettings: () => ({ mute: false }),
        addChangeListener: run => listeners.add(run), removeChangeListener: run => listeners.delete(run), ...broken
    };
    const module = createRuntime({ globals: { DOMException, navigator: { mediaDevices: { enumerateDevices: async () => devices } } } }).load("voiceDevices.ts", "", {
        MediaEngineStore: store,
        CHOICE_UNKNOWN, cameraDevice: id => id,
        async captureVoice(settings) { asked.push({ ...settings }); return capture?.(settings) ?? "stream"; },
        playVoice() {
            const seen = { stopped: 0 };
            played.push(seen);
            return { setSilent() {}, setVolume(value) { seen.volume = value; }, setSpeaker(id) { seen.speaker = id; }, stop() { seen.stopped += 1; } };
        }
    });
    return { ...module, asked, played, listeners, async change(next) { Object.assign(state, next); for (const run of [...listeners]) run(); await setImmediate(); } };
}
const processing = { echoCancellation: false, noiseSuppression: true, autoGainControl: false };

test("the chosen microphone is found by its ID or its name, and by nothing vague", async () => {
    for (const [options, deviceId] of [
        [{}, undefined], [{ input: "d1" }, "c1"], [{ input: "d2" }, "c2"], [{ input: "gone" }, undefined],
        // Vesktop has Chromium's own IDs.
        [{ input: "c2", inputs: { c2: { id: "c2", name: "Other" } } }, "c2"],
        // Without permission there are no names yet.
        [{ input: "d1", devices: usual.map(entry => ({ ...entry, label: "" })) }, undefined],
        [{ input: "d2", devices: [...usual, device("audioinput", "c9", "Webcam")] }, undefined],
        [{ input: "d3", inputs: { d3: { id: "d3", name: "Speakers" } } }, undefined],
        [{ input: "d2", inputs: { d2: { id: "d2", name: "" } } }, undefined]
    ]) {
        const { asked, captureChosen } = setup(options);
        assert.equal(await captureChosen(), "stream");
        assert.deepEqual(asked, [{ ...processing, ...deviceId && { deviceId } }], JSON.stringify(options));
    }
});

test("the camera is the one that was chosen, also when Discord would take another one", async () => {
    const cameras = [device("videoinput", "v1", "Desk (Acme) (1234:abcd)"), device("videoinput", "v2", "Virtual")];
    const find = (chosen, { devices = cameras, known = { v1: { id: "v1", name: "Desk" }, v2: { id: "v2", name: "Virtual" } } } = {}) => setup({ devices, store: {
        getSettings: () => ({ videoDeviceId: chosen }), getVideoDevices: () => known,
        // As Discord: the first one if the chosen one is not there.
        getVideoDeviceId: () => known[chosen]?.id ?? Object.keys(known)[0]
    } }).chosenCamera();
    assert.equal(await find("default"), undefined, "never chosen");
    assert.equal(await find("v2"), "v2");
    assert.equal(await find("gone"), "gone", "Chromium has to look for it, and finds nothing");
    assert.equal(await find("v2", { devices: [], known: { default: { id: "default", name: "No Video Devices" } } }), "v2");
    // IDs of Discord's own engine. A name that two cameras have decides nothing.
    const own = { d1: { id: "d1", name: "Desk (Acme)" } };
    assert.equal(await find("d1", { known: own }), "v1");
    assert.equal(await find("d1", { known: own, devices: [...cameras, device("videoinput", "v3", "Desk (Acme)")] }), "d1");
    for (const unread of [undefined, null, "", 1]) await assert.rejects(find(unread), { name: CHOICE_UNKNOWN });
    await assert.rejects(setup({ store: { getSettings: undefined } }).chosenCamera(), { name: CHOICE_UNKNOWN });
});

test("a store that changed means the system's default", async () => {
    const broken = () => { throw new TypeError("gone"); };
    const { asked, played, captureChosen, playChosen } = setup({ store: Object.fromEntries(["getInputDevices", "getOutputDevices", "getOutputVolume", "getEchoCancellation", "getNoiseSuppression", "getAutomaticGainControl"].map(name => [name, broken])) });
    await captureChosen();
    assert.deepEqual(asked, [{ echoCancellation: true, noiseSuppression: true, autoGainControl: true }]);
    playChosen("track");
    await setImmediate();
    assert.deepEqual([played[0].volume, played[0].speaker], [1, ""]);
});

test("an unplugged microphone gives way to the default one, and a refusal does not", async () => {
    const fail = name => ({ deviceId }) => { if (deviceId) throw Object.assign(new Error(), { name }); };
    const gone = setup({ input: "d1", capture: fail("OverconstrainedError") });
    assert.equal(await gone.captureChosen(), "stream");
    assert.deepEqual(gone.asked.map(({ deviceId }) => deviceId), ["c1", undefined]);
    const refused = setup({ input: "d1", capture: fail("NotAllowedError") });
    await assert.rejects(refused.captureChosen(), { name: "NotAllowedError" });
    assert.equal(refused.asked.length, 1);
});

test("a fault of the chosen microphone opens no other one", async () => {
    const busy = setup({ input: "d1", capture: () => { throw Object.assign(new Error(), { name: "NotReadableError" }); } });
    await assert.rejects(busy.captureChosen(), { name: "NotReadableError" });
    assert.deepEqual(busy.asked.map(({ deviceId }) => deviceId), ["c1"]);
});

test("a call starts and ends without Discord's store", () => {
    const { followChoices } = setup({ store: { addChangeListener: undefined, removeChangeListener: undefined } });
    followChoices(assert.fail, assert.fail)();
});

test("muting, deafening or push to talk in Discord mutes here, and nothing there unmutes", async () => {
    for (const [name, on, off] of [["isSelfMute", true, false], ["isSelfDeaf", true, false], ["getMode", "PUSH_TO_TALK", "VOICE_ACTIVITY"]]) {
        let value = off, muted = 0;
        const { change, followChoices, silentInDiscord } = setup({ store: { [name]: () => value } });
        assert.equal(silentInDiscord(), false);
        followChoices(assert.fail, () => { muted += 1; });
        value = on;
        await change({});
        assert.equal(silentInDiscord(), true);
        await change({});
        value = off;
        await change({});
        assert.equal(muted, 1, name);
    }
});

test("before Discord has used its microphone, its stored setting decides", async () => {
    // As its store answers then: isSelfMute() is true whatever the setting is.
    const idle = { isEnabled: () => false, isSelfMute: () => true };
    assert.equal(setup({ store: idle }).silentInDiscord(), false);
    assert.equal(setup({ store: { ...idle, getSettings: () => ({ mute: true }) } }).silentInDiscord(), true);
    assert.equal(setup({ store: { ...idle, isSelfDeaf: () => true } }).silentInDiscord(), true);
    assert.equal(setup({ store: { ...idle, getMode: () => "PUSH_TO_TALK" } }).silentInDiscord(), true);
    // Afterwards the setting alone does not decide, because Discord can have other reasons.
    assert.equal(setup({ store: { isSelfMute: () => true } }).silentInDiscord(), true);

    let mute = false, enabled = false, muted = 0;
    const call = setup({ store: { isEnabled: () => enabled, isSelfMute: () => !enabled || mute, getSettings: () => ({ mute }) } });
    call.followChoices(assert.fail, () => { muted += 1; });
    enabled = true;
    await call.change({});
    assert.equal(muted, 0, "the first use of the microphone is no change of the setting");
    enabled = false;
    await call.change({});
    mute = true;
    await call.change({});
    assert.equal(muted, 1, "muting counts also while Discord does not use the microphone");
});

test("whatever Discord cannot tell counts as muted", () => {
    const broken = () => { throw new TypeError("gone"); };
    for (const enabled of [true, false]) {
        for (const name of [enabled ? "isSelfMute" : "isEnabled", ...enabled ? [] : ["getSettings"], "isSelfDeaf", "getMode"]) {
            for (const answer of [undefined, broken, () => undefined, () => null, () => ({})]) {
                const store = { isEnabled: () => enabled, isSelfMute: () => !enabled, [name]: answer };
                assert.equal(setup({ store }).silentInDiscord(), true, `${name}: ${answer}`);
            }
        }
    }
});

test("everyone is heard on the chosen speaker at the chosen volume, also after a change", async () => {
    const { played, listeners, change, playChosen, followChoices } = setup({ output: "d3", volume: 40 });
    const first = playChosen("one");
    playChosen("two");
    await setImmediate();
    assert.deepEqual(played, Array(2).fill({ stopped: 0, volume: 0.4, speaker: "c3" }));
    let microphones = 0;
    const stop = followChoices(() => { microphones += 1; }, assert.fail);
    await change({});
    assert.equal(microphones, 0, "the store also tells of much else");
    await change({ input: "d1" });
    assert.equal(microphones, 1);
    first.stop();
    await change({ volume: 180, output: "default" });
    assert.deepEqual(played, [{ stopped: 1, volume: 0.4, speaker: "c3" }, { stopped: 0, volume: 1, speaker: "" }]);
    stop();
    assert.equal(listeners.size, 0);
    assert.equal(microphones, 1);
});
