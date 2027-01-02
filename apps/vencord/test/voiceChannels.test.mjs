// Voice channels in the list and in their own view: who is shown, and what a click starts.
import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

const ada = "m_ada", bob = "m_bob", ghost = "m_ghost";
const capability = { version: 1, transport: "sfu", encryption: "dtls-srtp", audioOnly: true };
const person = (id, name) => ({ id, name, role: "Members", color: "#fff", roles: [] });
const members = [person(bob, "Bob"), person(ada, "Ada")];
const room = (id, rights = {}) => ({ id, name: id, type: "voice", topic: "", category: "Talk", canConnect: true, canSpeak: true, ...rights });
const entry = (member, state = {}) => [member, { member, muted: false, deafened: false, slot: null, ...state }];
const place = { visit: "earlier", accountId: "1", address: "host.test", channelId: "lounge", channelName: "lounge", communityName: "Retro" };
const inCall = (changes = {}) => ({
    phase: "connected", seat: "publish", muted: false, deafened: false, microphone: true, place,
    participants: new Map([entry(bob, { deafened: true }), entry(ghost), entry(ada)]), speaking: new Set([ada, bob]), ...changes
});
// The call of the window, as the screens read it.
const idle = { phase: "idle", participants: new Map(), speaking: new Set() };
const voiceOf = call => ({ subscribe: () => () => {}, snapshot: () => call ?? idle });
const parts = { findExportedComponentLazy: name => name, MemberAvatar: "avatar" };

test("people stand under the channel of the own call only, with their state", () => {
    const ui = createRuntime();
    let list, now;
    const { bindList, GuildChannels } = ui.load("GuildChannels.tsx", "", { ...parts, voice: { subscribe: () => () => {}, snapshot: () => voiceOf(now).snapshot() }, findComponentByCodeLazy: () => "row", Category: "category" });
    bindList(function () {
        list = this;
        return [0, 1, 2].map(row => this.renderRow({ section: 0, row }));
    });
    const show = call => { now = call; ui.render(GuildChannels, { accountId: "1", address: "host.test",
        ids: { category: key => key }, read: { muted: new Set(), unread: new Set(), pinned: new Set() }, selected: "general", select: assert.fail, members,
        channels: [{ ...room("general"), type: "text" }, room("lounge"), room("staff")]
    }); };
    show(inCall());
    assert.deepEqual(ui.all(({ type }) => type === "ul").map(node => node.props["aria-label"]), ["In lounge"]);
    assert.deepEqual(ui.all(({ type }) => type === "li").map(node => ui.text(node).replaceAll("null", "")), ["Someone", "Ada, speaking", "Bob, muted, deafened"]);
    // Whoever is muted has no ring, whatever arrived last.
    assert.deepEqual(ui.all(({ type }) => type === "li").map(({ props }) => props.className), ["", "ic-voice-speaking", ""]);
    assert.deepEqual(ui.all(({ type }) => /SlashIcon/.test(type)).map(({ type }) => type), ["MicrophoneSlashIcon", "HeadphonesSlashIcon"]);
    assert.deepEqual([0, 1, 2].map(row => list.getRowHeight(0, row)), [34, 34 + 3 * 32 + 4, 34]);
    for (const call of [undefined, inCall({ participants: new Map() }), inCall({ place: { ...place, channelId: "hidden" } }),
        inCall({ place: { ...place, address: "second.test" } }), inCall({ place: { ...place, accountId: "2" } })]) {
        show(call);
        assert.equal(ui.all(({ type }) => type === "ul").length, 0);
        assert.deepEqual([0, 1, 2].map(row => list.getRowHeight(0, row)), [34, 34, 34]);
    }
});

function openCommunity({ voiceChat = capability, stageChannels = { version: 1 }, call, channels = [room("lounge"), room("listen", { canSpeak: false }), room("closed", { canConnect: false }), { ...room("general"), type: "text" }], session = true } = {}) {
    const ui = createRuntime(), shown = {}, joined = [], left = [], sharing = [], stages = [];
    let onReturn, offered = voiceChat;
    const visit = { visit: "now", memberId: ada, domain: "host.test", origin: "https://host.test", id: "retro", check() {}, disconnect: assert.fail, renamed() {} };
    const directory = () => ({ id: "retro", origin: "https://host.test", domain: "host.test", name: "Retro", canSend: true, members, channels, ...session && { memberId: ada }, ...offered && { voiceChat: offered }, ...stageChannels && { stageChannels } });
    const { Session } = ui.load("Community.tsx", "Session", {
        ...parts, api: { community: async () => directory() }, GuildSidebar: ({ list }) => list, GuildChannels: props => { shown.list = props; return null; },
        VoiceConversation: props => { shown.view = props; return null; }, StageConversation: props => { shown.stage = props; return null; }, Conversation: props => { shown.text = props; return null; },
        joinVoice: (...args) => joined.push(args), voice: { ...voiceOf(call), leaveIf(gone) { if (gone(place)) left.push(true); }, setCanStream: of => sharing.push(of(call?.place ?? place)), setStage: of => stages.push(of(call?.place ?? place)) },
        onReturnToCall: run => { onReturn = run; return () => {}; }, takeReturn: () => undefined,
        createDirectoryRefresh: (_source, _load, apply) => ({ refresh: () => apply(directory(), directory()), stop() {} }), reconcileDirectory: (_started, _server, next) => next
    });
    ui.render(Session, { reads: new Map(), address: "host.test", accountId: "1", sidebar: {}, session: session ? visit : undefined });
    return {
        ui, shown, joined, left, sharing, stages, back: target => onReturn(target), offer(value) { offered = value; shown.view.room.refreshDirectory.current(); },
        async click(id) { shown.list.select(shown.list.channels.find(channel => channel.id === id)); await ui.settle(); }
    };
}

test("a click on a voice channel joins it with the seat that the member may have, and opens it", async () => {
    const view = openCommunity();
    await view.ui.settle();
    assert.deepEqual(view.joined, [], "opening the community joins nothing");
    await view.click("lounge");
    const target = { visit: "now", accountId: "1", address: "host.test", channelId: "lounge", channelName: "lounge", communityName: "Retro", memberId: ada, canStream: false };
    assert.deepEqual(view.joined.map(([where, seat]) => [{ ...where }, seat]), [[target, "publish"]]);
    assert.equal(view.shown.view.room.channel.id, "lounge");
    await view.click("listen");
    assert.deepEqual([view.joined[1][0].channelId, view.joined[1][1]], ["listen", "listen"]);
    for (const id of ["closed", "general"]) await view.click(id);
    assert.equal(view.joined.length, 2);
});

test("without the host's capability or a sign-in, a click only opens the channel", async () => {
    for (const options of [{ voiceChat: undefined }, { session: false }]) {
        const view = openCommunity({ ...options, ...!("session" in options) && { voiceChat: null } });
        await view.ui.settle();
        await view.click("lounge");
        assert.equal(view.shown.view.room.channel.id, "lounge");
        assert.deepEqual(view.joined, []);
        view.shown.view.join();
        assert.deepEqual(view.joined, []);
    }
});

test("inside the call a click opens the channel, and another channel moves the call", async () => {
    const view = openCommunity({ call: inCall() });
    await view.ui.settle();
    await view.click("general");
    await view.click("lounge");
    assert.deepEqual(view.joined, []);
    await view.click("listen");
    assert.equal(view.joined.length, 1);
    const over = openCommunity({ call: inCall({ phase: "idle", ended: "full" }) });
    await over.ui.settle();
    await over.click("lounge");
    assert.equal(over.joined.length, 1, "a call that is over can be joined again");
});

test("a call in another community or of another account does not count here", async () => {
    for (const other of [{ address: "second.test" }, { accountId: "2" }]) {
        const view = openCommunity({ call: inCall({ place: { ...place, ...other } }) });
        await view.ui.settle();
        await view.click("lounge");
        assert.equal(view.joined.length, 1);
    }
});

test("the panel leads back to the channel, and only in its own community", async () => {
    const view = openCommunity({ call: inCall() });
    await view.ui.settle();
    await view.click("general");
    view.back({ address: "second.test", channelId: "lounge" });
    await view.ui.settle();
    assert.equal(view.shown.list.selected, "general");
    view.back({ address: "host.test", channelId: "lounge" });
    await view.ui.settle();
    assert.equal(view.shown.list.selected, "lounge");
});

test("the buttons of a call follow the right to share in its channel", async () => {
    for (const [canStream, changes, expected] of [[true, {}, true], [false, {}, false], [undefined, {}, false], [true, { address: "second.test" }, undefined], [true, { accountId: "2" }, undefined], [true, { channelId: "gone" }, false]]) {
        const view = openCommunity({ call: inCall({ place: { ...place, ...changes } }), channels: [room("lounge", { canStream }), { ...room("general"), type: "text" }] });
        await view.ui.settle();
        assert.equal(view.sharing.at(-1), expected, JSON.stringify([canStream, changes]));
    }
    const view = openCommunity({ channels: [room("lounge", { canStream: true }), { ...room("general"), type: "text" }] });
    await view.ui.settle();
    await view.click("lounge");
    assert.equal(view.joined[0][0].canStream, true);
});

test("a host that stops offering voice ends the call", async () => {
    const view = openCommunity({ call: inCall() });
    await view.ui.settle();
    await view.click("lounge");
    assert.deepEqual(view.left, []);
    view.offer(undefined);
    await view.ui.settle();
    assert.deepEqual(view.left, [true]);
});

test("the channel's view offers what is possible and says what is not", () => {
    const show = ({ call, server = {}, channel = {}, session = {}, canCall = true }) => {
        const ui = createRuntime(), joined = [];
        const { VoiceConversation } = ui.load("VoiceConversation.tsx", "", { ...parts, canCall, voice: voiceOf(call), Tooltip: ({ children }) => children[0]({}) });
        ui.render(VoiceConversation, { room: { channel: { ...room("lounge"), ...channel }, server: { members, voiceChat: capability, ...server }, ids: {}, session, address: "host.test" }, accountId: "1", join: () => joined.push(true) });
        return { text: ui.text(), join: ui.button("Join Voice"), joined, labels: ui.all(({ type }) => type === "button").map(({ props }) => props["aria-label"]).filter(Boolean) };
    };
    const open = show({});
    assert.match(open.text, /The host of this community can hear the call\./);
    open.join.props.onClick();
    assert.deepEqual(open.joined, [true]);
    for (const [options, text] of [
        [{ server: { voiceChat: undefined } }, /doesn’t offer voice calls/], [{ canCall: false }, /only in the desktop app/],
        [{ session: null }, /Sign in/], [{ channel: { canConnect: false } }, /don’t have permission to join/]
    ]) {
        const closed = show(options);
        assert.match(closed.text, text);
        assert.equal(!!closed.join, false);
    }
    assert.match(show({ channel: { canSpeak: false } }).text, /You can only listen here/);
    const running = show({ call: inCall() });
    assert.match(running.text, /Voice Connected.*Ada, speaking/);
    assert.deepEqual([running.labels, !!running.join], [["Mute", "Deafen", "Disconnect"], false]);
    for (const other of [{ channelId: "staff" }, { address: "second.test" }]) {
        const elsewhere = show({ call: inCall({ place: { ...place, ...other } }) });
        assert.doesNotMatch(elsewhere.text, /Voice Connected|Ada/);
        assert.ok(elsewhere.join);
    }
    const ended = show({ call: inCall({ phase: "idle", ended: "full", participants: new Map() }) });
    assert.match(ended.text, /This voice channel is full/);
    assert.ok(ended.join);
});

test("a click on a stage joins its audience, and the buttons follow the rights there", async () => {
    const hall = { id: "hall", name: "hall", type: "stage", topic: "", category: "Talk", canConnect: true, canRequestToSpeak: true, canModerateStage: false };
    const general = { ...room("general"), type: "text" };
    const view = openCommunity({ channels: [hall, { ...hall, id: "closed", canConnect: false }, general] });
    await view.ui.settle();
    await view.click("hall");
    assert.equal(view.shown.stage.room.channel.id, "hall");
    assert.deepEqual(view.joined.map(([{ channelId, stage }, seat]) => [channelId, { ...stage }, seat]), [["hall", { canAsk: true, canModerate: false }, "listen"]]);
    await view.click("closed");
    assert.equal(view.joined.length, 1);
    // A host that has no stages any more, or never had.
    const without = openCommunity({ stageChannels: null, channels: [hall, general] });
    await without.ui.settle();
    await without.click("hall");
    assert.deepEqual(without.joined, []);
    const during = { ...place, channelId: "hall" };
    for (const [changes, expected] of [[{ canModerateStage: true }, { canAsk: true, canModerate: true }], [{ canRequestToSpeak: false }, { canAsk: false, canModerate: false }]]) {
        const running = openCommunity({ call: inCall({ place: during }), channels: [{ ...hall, ...changes }, general] });
        await running.ui.settle();
        assert.deepEqual({ ...running.stages.at(-1) }, expected);
    }
    for (const other of [{ address: "second.test" }, { accountId: "2" }, { channelId: "gone" }]) {
        const running = openCommunity({ call: inCall({ place: { ...during, ...other } }), channels: [hall, general] });
        await running.ui.settle();
        assert.equal(running.stages.at(-1), undefined);
    }
});
