// The register of every camera and screen that is open or asked for.
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { cameraDevice, CHOSEN_MISSING, createMediaCapture, screenDevice, sendPicture } from "../plugin/mediaCapture.ts";

class Track extends EventTarget {
    readyState = "live";
    contentHint = "motion";
    constraints = [];
    constructor(kind = "video") { super(); this.kind = kind; }
    stop() { this.readyState = "ended"; }
    async applyConstraints(constraints) { this.constraints.push(constraints); }
    getSettings() { return { width: 2560, height: 1440 }; }
    // As when the member closes the window that is shared.
    end() { this.stop(); this.dispatchEvent(new Event("ended")); }
}
const stream = (...tracks) => ({ getTracks: () => tracks, getVideoTracks: () => tracks.filter(({ kind }) => kind === "video") });

function setup() {
    const w = { asked: [], gone: [], tracks: [] };
    const device = source => ({
        open() {
            w.asked.push(source);
            return new Promise((resolve, reject) => {
                w.answer = (...kinds) => { const tracks = (kinds.length ? kinds : ["video"]).map(kind => new Track(kind)); w.tracks.push(...tracks); resolve(stream(...tracks)); return setImmediate(); };
                w.refuse = error => { reject(error); return setImmediate(); };
            });
        },
        prepare: () => w.preparing ?? Promise.resolve()
    });
    w.capture = createMediaCapture({ camera: device("camera"), screen: device("screen") });
    w.start = source => w.capture.start(source, () => w.gone.push(source));
    w.live = () => w.tracks.filter(({ readyState }) => readyState === "live").length;
    return w;
}

test("camera and screen are asked for alone, and stopping one leaves the other", async () => {
    const w = setup();
    const camera = w.start("camera");
    assert.deepEqual(w.asked, ["camera"]);
    await w.answer();
    assert.equal((await camera).kind, "video");
    const screen = w.start("screen");
    assert.deepEqual(w.asked, ["camera", "screen"]);
    await w.answer();
    await screen;
    w.capture.stop("camera");
    assert.deepEqual(w.tracks.map(({ readyState }) => readyState), ["ended", "live"]);
    w.capture.stopAll();
    assert.equal(w.live(), 0);
    assert.deepEqual(w.gone, [], "the own stop is no surprise");
});

test("a permission that comes late opens nothing, whatever ended the wait", async () => {
    for (const end of [w => w.capture.stop("screen"), w => w.capture.stopAll()]) {
        const w = setup(), asked = w.start("screen");
        end(w);
        await w.answer("video", "audio");
        assert.equal(await asked, undefined);
        assert.equal(w.live(), 0);
        const refused = w.start("screen");
        end(w);
        await w.refuse(new DOMException("no", "NotAllowedError"));
        assert.equal(await refused, undefined);
    }
    // Also while its size is being set.
    const w = setup(), gate = Promise.withResolvers();
    w.preparing = gate.promise;
    const asked = w.start("screen");
    await w.answer();
    assert.equal(w.live(), 1);
    w.capture.stopAll();
    assert.equal(w.live(), 0, "at once, and not when the size is set");
    gate.resolve();
    assert.equal(await asked, undefined);
});

test("a camera that is stopped while it is looked for never opens", async t => {
    const before = Object.getOwnPropertyDescriptor(globalThis, "navigator"), asked = [];
    t.after(() => Object.defineProperty(globalThis, "navigator", before));
    let answer;
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: {
        getUserMedia({ video }) { asked.push(video.deviceId?.exact); return new Promise((_, reject) => { answer = reject; }); }
    } } });
    const search = Promise.withResolvers();
    const capture = createMediaCapture({ camera: cameraDevice(() => search.promise), screen: screenDevice });
    const first = capture.start("camera", () => {});
    capture.stopAll();
    search.resolve("c1");
    await setImmediate();
    assert.deepEqual(asked, [], "left before the camera was found");
    assert.equal(await first, undefined);

    // The member stops while the system looks for the chosen one.
    const second = capture.start("camera", () => {});
    await setImmediate();
    capture.stop("camera");
    answer(new DOMException("gone", "NotFoundError"));
    assert.equal(await second, undefined);
    assert.deepEqual(asked, ["c1"]);
});

test("only a missing camera is called missing, and only if one was chosen", async t => {
    const before = Object.getOwnPropertyDescriptor(globalThis, "navigator"), asked = [];
    t.after(() => Object.defineProperty(globalThis, "navigator", before));
    for (const [id, fault, name] of [
        ["c1", "NotFoundError", CHOSEN_MISSING], ["c1", "OverconstrainedError", CHOSEN_MISSING], ["c1", "NotAllowedError", "NotAllowedError"],
        ["c1", "NotReadableError", "NotReadableError"], [undefined, "NotFoundError", "NotFoundError"]
    ]) {
        asked.length = 0;
        Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: { async getUserMedia({ video }) { asked.push(video.deviceId?.exact); throw new DOMException("no", fault); } } } });
        await assert.rejects(createMediaCapture({ camera: cameraDevice(async () => id), screen: screenDevice }).start("camera", () => {}), { name });
        assert.deepEqual(asked, [id], "asked once");
    }
});

test("a second request ends the first, and the late answer of the first does not end the second", async () => {
    const w = setup(), first = w.start("screen"), { answer } = w;
    const second = w.start("screen");
    await w.answer();
    await answer();
    assert.equal(await first, undefined);
    assert.equal((await second).readyState, "live");
    assert.equal(w.live(), 1);
});

test("the sound that a picker adds is closed at once", async () => {
    const w = setup(), asked = w.start("screen");
    await w.answer("audio", "video", "audio", "video");
    assert.equal((await asked).kind, "video");
    assert.deepEqual(w.tracks.map(({ readyState }) => readyState), ["ended", "live", "ended", "ended"]);
});

test("a refusal, a stream without a picture and one that is over already are errors with nothing left open", async () => {
    const w = setup();
    for (const [answer, name] of [[() => w.refuse(new DOMException("no", "NotAllowedError")), "NotAllowedError"], [() => w.answer("audio"), "NotFoundError"]]) {
        const asked = assert.rejects(w.start("screen"), { name });
        await answer();
        await asked;
        assert.equal(w.live(), 0);
    }
    w.preparing = new Promise(resolve => { w.ready = resolve; });
    const asked = w.start("screen");
    await w.answer();
    w.tracks.at(-1).end();
    w.ready();
    await asked;
    assert.equal(w.live(), 0);
    assert.deepEqual(w.gone, ["screen"]);
});

test("a picture that ends by itself is told once, and only for the one that runs", async () => {
    const w = setup(), first = w.start("screen");
    await w.answer();
    const old = await first, second = w.start("screen");
    await w.answer();
    const track = await second;
    old.end();
    assert.deepEqual(w.gone, []);
    track.end();
    track.end();
    assert.deepEqual(w.gone, ["screen"]);
});

test("each device asks for its own kind, without sound, and a shared screen stays readable", async t => {
    const asked = [], track = new Track();
    const codecs = ["video/VP8", "video/rtx", "video/H264", "video/VP9", "video/red"].map(mimeType => ({ mimeType }));
    t.after(() => { delete globalThis.RTCRtpReceiver; Object.defineProperty(globalThis, "navigator", before); });
    const before = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    globalThis.RTCRtpReceiver = { getCapabilities: () => ({ codecs }) };
    let missing = false;
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: {
        async getUserMedia(constraints) { asked.push(["camera", constraints]); if (missing && constraints.video.deviceId) throw new DOMException("gone", "OverconstrainedError"); return "camera"; },
        async getDisplayMedia(constraints) { asked.push(["screen", constraints]); return "screen"; }
    } } });
    assert.equal(await screenDevice.open(), "screen");
    assert.equal(await cameraDevice(async () => undefined).open(() => true), "camera");
    missing = true;
    await assert.rejects(cameraDevice(async () => "c1").open(() => true), { name: CHOSEN_MISSING });
    assert.deepEqual(asked.map(([kind, { video, audio }]) => [kind, !!audio, video.deviceId]), [["screen", false, undefined], ["camera", false, undefined], ["camera", false, { exact: "c1" }]], "and no other camera is tried");
    assert.ok(!("audio" in asked[1][1]));

    await screenDevice.prepare(track);
    assert.equal(track.contentHint, "text");
    assert.deepEqual(track.constraints, [{ width: { max: 1280 }, height: { max: 720 }, frameRate: { max: 15 } }]);
    track.applyConstraints = () => Promise.reject(new Error("no"));
    await screenDevice.prepare(track);

    for (const [source, quality, maxBitrate, scale, preference, next] of [
        ["screen", 720, 1_000_000, 2, "maintain-resolution", [480, 400_000, 3]], ["camera", 360, 400_000, 4, undefined, [180, 150_000, 8]],
        ["screen", 480, 400_000, 3, "maintain-resolution", [720, 1_000_000, 2]]
    ]) {
        const seen = { parameters: { encodings: [{ active: true }] }, writes: 0, read: -1 };
        const tune = sendPicture({ addTransceiver: (...args) => (seen.args = args, {
            setCodecPreferences(list) { seen.codecs = list.map(({ mimeType }) => mimeType); },
            // As Chromium: only what was read since the last change.
            sender: { getParameters: () => (seen.read = seen.writes, structuredClone(seen.parameters)), async setParameters(given) { assert.equal(seen.read, seen.writes); seen.writes += 1; seen.parameters = given; } }
        }) }, source, track, quality);
        assert.deepEqual(seen.args, [track, { direction: "sendonly", sendEncodings: [{ maxBitrate, scaleResolutionDownBy: scale }] }]);
        assert.deepEqual(seen.codecs, ["video/VP8", "video/rtx"]);
        await setImmediate();
        assert.equal(seen.parameters.degradationPreference, preference);
        tune(quality);
        tune(next[0]);
        await setImmediate();
        assert.deepEqual(seen.parameters, { encodings: [{ active: true, maxBitrate: next[1], scaleResolutionDownBy: next[2] }], ...preference && { degradationPreference: preference } });
    }
});
