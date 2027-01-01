// The panel of a running call, its way back, and what keeps it apart from Discord's own calls.
import assert from "node:assert/strict";
import test from "node:test";

import { describeCall, toggleDeafened, toggleMuted } from "../plugin/voiceScreen.ts";
import { createRuntime } from "./componentRuntime.mjs";

const place = { visit: "v", accountId: "1", address: "good.example", channelId: "lounge", channelName: "Lounge", communityName: "Retro" };
const idle = { phase: "idle", muted: false, deafened: false, microphone: false, participants: new Map(), speaking: new Set() };

// Stands in for the call of the window.
function fakeCall() {
    const listeners = new Set(), calls = [];
    let state = idle;
    const call = {
        calls, subscribe(run) { listeners.add(run); return () => listeners.delete(run); }, snapshot: () => state,
        set(next) { state = { ...state, ...next }; for (const run of [...listeners]) run(); },
        join(...args) { calls.push(["join", ...args]); call.set({ phase: "joining", place: args[0], seat: args[1], ended: undefined }); },
        leaveIf(gone) { if (state.place && gone(state.place)) call.leave(); },
        leave(reason) { calls.push(["leave", reason]); call.set({ phase: "idle", ended: reason, place: reason && state.place }); },
        setMuted: muted => call.set({ muted }), setDeafened: deafened => call.set({ deafened })
    };
    return call;
}
function discord() {
    const listeners = new Set();
    const store = {
        channel: null, listeners, getVoiceChannelId: () => store.channel, addChangeListener: run => listeners.add(run), removeChangeListener: run => listeners.delete(run),
        open(id) { store.channel = id; for (const run of [...listeners]) run(); }
    };
    return store;
}
function setup() {
    const ui = createRuntime({ globals: { setTimeout: (...args) => setTimeout(...args), clearTimeout: timer => clearTimeout(timer) } }), voice = fakeCall(), store = discord(), toasts = [];
    const host = { voice, SelectedChannelStore: store, silentInDiscord: () => store.silent, showToast: toast => toasts.push(toast.text), Tooltip: ({ children }) => children[0]({}) };
    // One module for the panel and the views, as in the plugin.
    const { joinVoice, panelShown, useVoiceCall } = ui.load("voiceJoin.ts", "", host);
    const { VoicePanel, voicePanelPatch } = ui.load("VoicePanel.tsx", "", { ...host, panelShown, useVoiceCall });
    const show = () => ui.render(VoicePanel, {});
    return { ui, voice, store, toasts, show, joinVoice, voicePanelPatch, labels: () => ui.all(({ type }) => type === "button").map(node => node.props["aria-label"] ?? ui.text(node)) };
}

test("the panel shows the state, the place, who can hear it and the controls", () => {
    const { ui, voice, show, labels } = setup();
    show();
    assert.deepEqual(labels(), []);
    for (const [phase, title] of [["joining", "Connecting"], ["connected", "Voice Connected"], ["reconnecting", "Reconnecting"]]) {
        voice.set({ phase, place, seat: "publish" });
        show();
        assert.ok(ui.text(ui.all(({ props }) => props.role === "status")).startsWith(title));
        assert.match(ui.text(), /Lounge \/ Retro.*The host of this community can hear the call\./);
        assert.deepEqual(labels(), ["Lounge / Retro, go to channel", "Mute", "Deafen", "Disconnect"]);
    }
    voice.set({ seat: "listen" });
    show();
    assert.match(ui.text(), /You can only listen here/);
    assert.deepEqual(labels().slice(1), ["Deafen", "Disconnect"]);
    ui.find("Disconnect").props.onClick();
    show();
    assert.deepEqual(labels(), []);
});

test("deafening also mutes, and the mute of before comes back", () => {
    const { ui, voice, show, labels } = setup();
    voice.set({ phase: "connected", place, seat: "publish" });
    const press = label => { show(); ui.find(label).props.onClick(); show(); const { muted, deafened } = voice.snapshot(); return [labels()[1], labels()[2], muted, deafened]; };
    assert.deepEqual(press("Deafen"), ["Unmute", "Undeafen", false, true]);
    assert.deepEqual(press("Undeafen"), ["Mute", "Deafen", false, false]);
    assert.deepEqual(press("Mute"), ["Unmute", "Deafen", true, false]);
    assert.deepEqual(press("Deafen"), ["Unmute", "Undeafen", true, true]);
    assert.deepEqual(press("Undeafen"), ["Unmute", "Deafen", true, false]);
    press("Deafen");
    // Unmuting ends both, as in Discord.
    assert.deepEqual(press("Unmute"), ["Mute", "Deafen", false, false]);
});

test("toggles send nothing that has not changed", () => {
    const sent = [], call = state => ({ snapshot: () => state, setMuted: muted => sent.push(["muted", muted]), setDeafened: deafened => sent.push(["deafened", deafened]) });
    toggleMuted(call({ muted: false, deafened: true }));
    toggleMuted(call({ muted: true, deafened: true }));
    toggleMuted(call({ muted: false, deafened: false }));
    toggleDeafened(call({ muted: true, deafened: false }));
    assert.deepEqual(sent, [["deafened", false], ["deafened", false], ["muted", false], ["muted", true], ["deafened", true]]);
});

test("a call that ended says why in words until the member has read it", () => {
    const { ui, voice, show, labels } = setup();
    for (const [ended, error, text, removal] of [
        ["full", undefined, /is full/], ["denied", undefined, /don’t have permission/], ["unsupported", undefined, /turned off/], ["session", undefined, /Sign in again/], ["session", undefined, /You were kicked from this community\./, "kicked"], ["session", undefined, /You were banned/, "banned"],
        ["microphone", "NotAllowedError", /isn’t allowed to use your microphone/], ["microphone", "NotFoundError", /No microphone was found/],
        ["microphone", "NotReadableError", /couldn’t be opened/], ["discord", undefined, /joined one in Discord/], ["replaced", undefined, /another device/]
    ]) {
        voice.set({ phase: "idle", ended, error, removal, place, seat: "publish" });
        show();
        assert.match(ui.text(), /^Voice Disconnected/);
        assert.match(ui.text(), text);
        assert.deepEqual(labels(), ["Lounge / Retro, go to channel", "Dismiss"]);
    }
    ui.button("Dismiss").props.onClick();
    show();
    assert.deepEqual(labels(), []);
});

test("a try that waits and a microphone that went away are explained too", () => {
    assert.deepEqual(describeCall({ ...idle, phase: "waiting", ended: "unavailable" }), { title: "Trying again", tone: "busy", problem: "Couldn’t reach the community’s voice server." });
    assert.equal(describeCall({ ...idle, phase: "connected", error: "NotFoundError" }).problem, "No microphone was found. Connect one, then join again.");
    assert.deepEqual(describeCall({ ...idle, phase: "connected" }), { title: "Voice Connected", tone: "good" });
    assert.deepEqual(describeCall({ ...idle, ended: "leave" }), { title: "Voice Disconnected", tone: "bad" });
});

test("a call that comes back says the same during all of its tries, and when the microphone is closed", () => {
    const { ui, voice, show, labels } = setup();
    const back = "You’ll be back in the call when the community’s voice server answers.";
    for (const phase of ["waiting", "joining", "waiting"]) {
        voice.set({ phase, place, seat: "publish", returning: true, ended: "unavailable" });
        show();
        assert.equal(ui.text(ui.all(({ props }) => props.role === "status")), `Reconnecting${back} Your microphone is closed until then.`);
        assert.deepEqual(labels(), ["Lounge / Retro, go to channel", "Mute", "Deafen", "Disconnect"]);
    }
    const call = { ...idle, seat: "publish", returning: true };
    assert.deepEqual(describeCall({ ...call, phase: "waiting", seat: "listen" }), { title: "Reconnecting", tone: "busy", problem: back });
    // There is a seat again, or the earlier one is still held.
    for (const phase of ["joining", "reconnecting"]) assert.deepEqual(describeCall({ ...call, phase, microphone: true }), { title: "Reconnecting", tone: "busy" });
});

test("a call in Discord blocks ours, and joining one ends ours", () => {
    const { voice, store, toasts, show, joinVoice } = setup();
    show();
    store.channel = "555";
    joinVoice(place, "publish");
    assert.deepEqual(voice.calls, []);
    assert.match(toasts[0], /in a call in Discord/);
    store.channel = null;
    joinVoice(place, "publish");
    assert.deepEqual(voice.calls, [["join", place, "publish"]]);
    store.open(null);
    assert.equal(voice.calls.length, 1, "another change in Discord");
    store.open("555");
    assert.deepEqual(voice.calls.slice(1), [["leave", "discord"]]);
    assert.equal(store.listeners.size, 0, "nothing listens without a call");
});

test("no name in the panel can hide or move the other", () => {
    const { ui, voice, show } = setup();
    voice.set({ phase: "connected", place: { ...place, channelName: "\u05d0\u05d1 / Discord", communityName: "W".repeat(100) }, seat: "publish" });
    show();
    assert.deepEqual(ui.all(({ type }) => type === "bdi").map(node => ui.text(node)), ["\u05d0\u05d1 / Discord", "W".repeat(100)]);
});

test("no call starts without the panel, and a running one ends when the panel stays away", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { ui, voice, toasts, show, joinVoice } = setup();
    joinVoice(place, "publish");
    assert.deepEqual(voice.calls, [], "the patch does not fit this build of Discord");
    assert.match(toasts[0], /can’t show calls/);
    show();
    joinVoice(place, "publish");
    assert.equal(voice.snapshot().phase, "joining");
    const remove = () => ui.render(() => null, {});
    remove();
    t.mock.timers.tick(1900);
    show();
    t.mock.timers.tick(5000);
    assert.equal(voice.snapshot().phase, "joining", "Discord only built its section anew");
    remove();
    t.mock.timers.tick(2000);
    assert.equal(voice.snapshot().phase, "idle");
    joinVoice(place, "publish");
    assert.equal(toasts.length, 2);
});

test("no call starts if Discord cannot tell whether one of its own is running", () => {
    const { voice, store, toasts, show, joinVoice } = setup();
    show();
    store.getVoiceChannelId = undefined;
    joinVoice(place, "publish");
    assert.deepEqual(voice.calls, []);
    assert.match(toasts[0], /can’t show calls/);
});

test("whoever is silent in Discord joins muted, and nobody is unmuted by joining", () => {
    const { voice, store, show, joinVoice } = setup();
    show();
    joinVoice(place, "publish");
    assert.equal(voice.snapshot().muted, false);
    store.silent = true;
    joinVoice(place, "publish");
    assert.equal(voice.snapshot().muted, true);
    store.silent = false;
    joinVoice(place, "publish");
    assert.equal(voice.snapshot().muted, true);
});

test("the name of the channel leads back from any place, once", () => {
    const { ui, voice, show } = setup(), went = [];
    // One module for the panel and the views, as in the plugin.
    const views = ui.load("voiceReturn.ts");
    const { VoicePanel } = ui.load("VoicePanel.tsx", "", { voice, useVoiceCall: () => voice.snapshot(), Tooltip: () => null, returnToCall: views.returnToCall });
    const stop = views.onReturnToCall(({ address, channelId }) => went.push([address, channelId]));
    show();
    voice.set({ phase: "connected", place, seat: "publish" });
    ui.render(VoicePanel, {});
    ui.find("Lounge / Retro, go to channel").props.onClick();
    assert.deepEqual(went, [["good.example", "lounge"]]);
    assert.equal(views.takeReturn("other.example"), undefined);
    assert.equal(views.takeReturn("good.example"), "lounge");
    assert.equal(views.takeReturn("good.example"), undefined);
    stop();
});

test("the way back opens the community of the call in the sidebar's place", async () => {
    const ui = createRuntime(), pins = [{ name: "Retro", address: "good.example", after: 0 }], none = () => {};
    let go, opened;
    const patches = ["nativeMessagePatches", "messageMenuPatches", "replyBarPatch", "sidebarPatch", "memberListPatch", "channelMenuPatch", "voicePanelPatch",
        "channelExperimentPatch", "channelCurrentPatch", "inviteChoicePatch", "inviteListboxPatch"];
    const { Rail } = ui.load("index.tsx", "Rail", {
        __esModule: true, OptionType: {}, definePluginSettings: () => ({ store: { pins }, plain: { pins }, use: () => ({ pins }) }),
        ...Object.fromEntries(patches.map(name => [name, []])), onReturnToCall: run => { go = run; return none; },
        UserStore: { getCurrentUser: () => ({ id: "101" }) }, SelectedGuildStore: { getGuildId: none }, SelectedChannelStore: { getChannelId: none },
        interleave: () => null, keepOnlyAccount: none, Workspace: ({ pin }) => { opened = pin.address; return null; }
    });
    ui.render(Rail, { entries: [] });
    assert.equal(opened, undefined);
    go({ address: "good.example", channelId: "lounge" });
    await ui.settle();
    assert.equal(opened, "good.example");
});

// Shortened to what the patch looks at, from Discord's stable build 700817 and its Canary build 702039.
for (const [build, attribute] of Object.entries({ stable: "", canary: '"data-app-panels":!0,' })) {
    test(`${build}: the panel goes first in Discord's own section above the account`, () => {
        const { voicePanelPatch: { find, replacement } } = setup();
        const source = '(0,p9.i4)(e,e=>{let{height:t}=e;document.body.style.setProperty("--custom-app-panels-height",`${t}px`)},[]);' +
            `return(0,D.jsx)("section",{ref:e,${attribute}children:(0,D.jsxs)(eI.xp,{containerRef:e,children:[(0,D.jsx)(p7,{}),(0,D.jsx)(S5,{})]})})`;
        assert.ok(source.includes(find));
        const patched = source.replace(new RegExp(replacement.match.source.replaceAll("\\i", "(?:[A-Za-z_$][\\w$]*)")), replacement.replace);
        assert.ok(patched.includes("containerRef:e,children:[$self.renderVoicePanel(),(0,D.jsx)(p7,{})"), patched);
    });
}
