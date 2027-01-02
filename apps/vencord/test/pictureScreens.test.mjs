// The buttons, the words and the tiles for cameras and screens.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { CHOICE_UNKNOWN, CHOSEN_MISSING, qualities } from "../plugin/mediaCapture.ts";
import { describePicture } from "../plugin/pictureScreen.ts";
import { createRuntime } from "./componentRuntime.mjs";

const place = { visit: "v", accountId: "1", address: "good.example", channelId: "lounge", channelName: "Lounge", communityName: "Retro", memberId: "me", canStream: true };
const person = (member, more) => [member, { member, muted: false, deafened: false, slot: null, camera: false, screen: false, ...more }];
const members = [{ id: "me", name: "Ada" }, { id: "bo", name: "Bo" }];
const running = (shown = {}, more) => ({
    phase: "connected", place, seat: "publish", pictures: true, muted: false, deafened: false, speaking: new Set(),
    participants: new Map(["me", "bo"].map(id => person(id, { camera: shown.camera === id, screen: shown.screen === id }))), ...more
});

function setup({ vesktop = true, state = {} } = {}) {
    const calls = [], ui = createRuntime(), snapshot = { shared: {}, watched: {}, quality: { camera: 360, screen: 720 }, ...state };
    const pictures = { subscribe: () => () => {}, snapshot: () => snapshot, ...Object.fromEntries(["share", "stopSharing", "watch", "stopWatching"].map(name => [name, source => calls.push([name, source])])) };
    pictures.setQuality = (...args) => calls.push(["setQuality", ...args]);
    const host = { qualities, pictures, canShare: () => vesktop, usePictures: () => snapshot, sources: ["camera", "screen"], MemberAvatar: () => null, Tooltip: ({ children }) => children[0]({}) };
    const load = (file, name) => ui.load(file, "", host)[name];
    return {
        calls, ui, controls: (call, more) => { ui.render(load("PictureControls.tsx", "PictureControls"), { call, ...more }); return buttons(ui); },
        grid: call => { ui.render(load("VideoGrid.tsx", "VideoGrid"), { call, members }); return buttons(ui); },
        people: call => { ui.render(load("VoicePeople.tsx", "VoicePeople"), { call, members, name: "Lounge" }); return ui.all(({ type }) => type === "li").map(node => ui.text(node)); }
    };
}
const buttons = ui => ui.all(({ type, props }) => type === "button" || props?.onClick && typeof type !== "function").map(node => [node.props["aria-label"] ?? ui.text(node), node.props["aria-description"]]);

test("the two buttons have Discord's names and the host's part is said before the first picture", () => {
    const w = setup();
    assert.deepEqual(w.controls(running()), [["Turn On Camera", undefined], ["Share Your Screen", undefined]]);
    assert.match(w.ui.text(), /The host can also see a camera or screen that you share\./);
    w.ui.find("Share Your Screen").props.onClick();
    w.ui.find("Turn On Camera").props.onClick();
    assert.deepEqual(w.calls, [["share", "screen"], ["share", "camera"]]);

    for (const phase of ["asking", "starting", "live", "reconnecting"]) {
        const on = setup({ state: { shared: { camera: { phase } } } });
        assert.deepEqual(on.controls(running({ camera: "me" })).map(([name]) => name), ["Turn Off Camera", "Share Your Screen"]);
        on.ui.find("Turn Off Camera").props.onClick();
        assert.deepEqual(on.calls, [["stopSharing", "camera"]]);
    }
    assert.deepEqual(setup({ state: { shared: { screen: { phase: "live" } } } }).controls(running()).map(([name]) => name), ["Turn On Camera", "Stop Streaming"]);
});

test("the panel says in words what goes out, and nothing before there is a picture", () => {
    const said = (shared, more) => { const w = setup({ state: { shared } }); w.controls(running(), more); return w.ui.all(({ props }) => props.role === "status").map(node => w.ui.text(node)); };
    assert.deepEqual(said({}), [""], "the place is there before the words, or a screen reader says nothing");
    assert.deepEqual(said({ camera: { phase: "asking" } }), [""]);
    for (const phase of ["starting", "live", "reconnecting"]) assert.deepEqual(said({ camera: { phase, track: "mine" } }), ["Your camera is on."]);
    assert.deepEqual(said({ camera: { phase: "live", track: "mine" }, screen: { phase: "live", track: "mine" } }), ["Your camera is on. You’re sharing your screen."]);
    assert.deepEqual(said({ camera: { phase: "live", track: "mine" } }, { view: true }), [], "once, and not in both places");
});

test("a button that cannot work says why and opens nothing", () => {
    for (const [call, camera, screen] of [
        [running({}, { place: { ...place, canStream: false } }), /permission/, /permission/],
        [running({ camera: "bo" }), /Only one camera/, undefined], [running({ screen: "bo" }), undefined, /Only one screen/],
        [running({}, { phase: "reconnecting" }), /once you’re connected/, /once you’re connected/],
        // What the host still says of this member is not somebody else's.
        [running({ camera: "me" }), undefined, undefined]
    ]) {
        const w = setup();
        for (const [index, [label, why]] of w.controls(call).entries()) {
            const wanted = [camera, screen][index];
            if (wanted) assert.match(why, wanted);
            else assert.equal(why, undefined);
            w.ui.find(label).props.onClick();
        }
        assert.equal(w.calls.length, [camera, screen].filter(wanted => !wanted).length);
    }
    // Turning it off always works.
    const on = setup({ state: { shared: { camera: { phase: "live" } } } });
    on.controls(running({}, { place: { ...place, canStream: false }, phase: "reconnecting" }));
    on.ui.find("Turn Off Camera").props.onClick();
    assert.deepEqual(on.calls, [["stopSharing", "camera"]]);
});

test("the channel's view has the quality of each, also during a share, and the panel has not", () => {
    for (const shared of [{}, { screen: { phase: "live" } }]) {
        const w = setup({ state: { shared, quality: { camera: 360, screen: 480 } } });
        w.controls(running());
        assert.equal(w.ui.all(({ type }) => type === "select").length, 0);
        w.controls(running(), { view: true });
        assert.match(w.ui.text(), /Video Quality 360p180p.*Stream Quality 720p480p/);
        const chosen = w.ui.all(({ type }) => type === "select");
        assert.deepEqual(chosen.map(({ props }) => props.value), [360, 480]);
        chosen[1].props.onChange({ currentTarget: { value: "720" } });
        assert.deepEqual(w.calls, [["setQuality", "screen", 720]]);
    }
});

test("nothing is offered outside Vesktop or on a host with sound only, but there one can still watch", () => {
    assert.deepEqual(setup({ vesktop: false }).controls(running()), []);
    assert.deepEqual(setup().controls(running({}, { pictures: false })), []);
    assert.deepEqual(setup().grid(running({ screen: "bo" }, { pictures: false })), []);
    assert.deepEqual(setup({ vesktop: false }).grid(running({ screen: "bo" })).map(([name]) => name), ["Watch Stream"]);
    const refused = setup({ vesktop: false, state: { problem: { source: "screen", seat: "watch", reason: "full" } } });
    assert.deepEqual(refused.controls(running({ screen: "bo" })), []);
    assert.equal(refused.ui.text(), "Too many people are watching this already.");
});

test("others see who shows something, and get it only after a click", () => {
    const w = setup();
    assert.deepEqual(w.people(running({ screen: "bo", camera: "me" })), ["Ada, camera on", "Bo, sharing their screenLive"]);
    assert.deepEqual(w.grid(running()), []);
    assert.deepEqual(w.grid(running({ screen: "bo", camera: "bo" })).map(([name]) => name), ["Watch Stream", "Watch Camera"]);
    assert.match(w.ui.text(), /^Bo · Screen.*Bo · Camera/);
    assert.equal(w.ui.all(({ type }) => type === "video").length, 0);
    w.ui.button("Watch Camera").props.onClick();
    assert.deepEqual(w.calls, [["watch", "camera"]]);
    assert.deepEqual(w.grid(running({ screen: "me" })), [], "the own one is over, and the host has not said so yet");
});

test("a picture shows its track, and stops with its own button", () => {
    const w = setup({ state: { shared: { camera: { phase: "live", track: "mine" } }, watched: { screen: { phase: "live", member: "bo", track: "theirs" } } } });
    assert.deepEqual(w.grid(running({ screen: "bo", camera: "me" })).map(([name]) => name), ["Full Screen", "Stop Watching", "Turn Off Camera"]);
    const videos = w.ui.all(({ type }) => type === "video");
    assert.deepEqual(videos.map(({ props }) => [!!props.muted, /mirrored/.test(props.className)]), [[true, false], [true, true]]);
    w.ui.button("Stop Watching").props.onClick();
    w.ui.button("Turn Off Camera").props.onClick();
    assert.deepEqual(w.calls, [["stopWatching", "screen"], ["stopSharing", "camera"]]);
    const waiting = setup({ state: { watched: { screen: { phase: "starting", member: "bo" } } } });
    waiting.grid(running({ screen: "bo" }));
    assert.match(waiting.ui.text(), /Connecting/);
});

test("the button to watch and the one to stop are one, so the keyboard keeps its place", () => {
    const place = watched => {
        const w = setup({ state: { watched } });
        w.grid(running({ screen: "bo" }));
        const [actions] = w.ui.all(({ props }) => props.className === "ic-video-actions");
        return actions.children.flat().findIndex(child => child?.type === "button" && /Watch/.test(w.ui.text(child)));
    };
    assert.equal(place({ screen: { phase: "live", member: "bo", track: "theirs" } }), place({}));
});

test("the buttons to stop can be read on the black tile in every theme", () => {
    const css = readFileSync(new URL("../plugin/voice.css", import.meta.url), "utf8");
    assert.match(css, /\.ic-video-tile \{[^}]*background: #000;/);
    assert.match(css, /\.ic-video-tile \.ic-video-actions button:not\(\.vc-btn-primary\) \{[^}]*background: rgb\(255 255 255 \/ 20%\);\s*color: #fff;/);
});

test("every end has words, except one that the member chose", () => {
    const text = (reason, source = "camera", seat = "send", error) => describePicture({ source, seat, reason, error });
    for (const [words, ...values] of [
        [/camera that you chose in Discord wasn’t found, so no camera was turned on.* choose another one in Discord’s settings under Voice & Video/, "capture", "camera", "send", CHOSEN_MISSING],
        [/can’t tell which camera you chose/, "capture", "camera", "send", CHOICE_UNKNOWN],
        [/isn’t allowed to use your camera/, "capture", "camera", "send", "NotAllowedError"], [/No camera was found/, "capture", "camera", "send", "NotFoundError"],
        [/couldn’t be opened/, "capture", "camera", "send", "NotReadableError"], [/screen couldn’t be shared/, "capture", "screen", "send", "NotReadableError"],
        [/was disconnected/, "gone"], [/because the call was lost/, "call", "screen"], [/Only one camera/, "full"], [/Only one screen/, "full", "screen"],
        [/permission to share/, "denied"], [/permission to share/, "authority"], [/doesn’t offer/, "unsupported"], [/connection was lost/, "unavailable"],
        [/Too many people/, "full", "screen", "watch"], [/permission to watch/, "denied", "camera", "watch"], [/was lost/, "protocol", "camera", "watch"]
    ]) assert.match(text(...values), words);
    for (const values of [["capture", "screen", "send", "NotAllowedError"], ["capture", "screen", "send", "AbortError"], ["session"], ["leave"]]) assert.equal(text(...values), undefined);
    const w = setup({ state: { problem: { source: "camera", seat: "send", reason: "gone" } } });
    w.controls(running());
    assert.equal(w.ui.text(w.ui.all(({ props }) => props.role === "status")).trim(), "Your camera was turned off because it was disconnected.");
});
