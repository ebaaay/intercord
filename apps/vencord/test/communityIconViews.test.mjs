import assert from "node:assert/strict";
import test from "node:test";

import * as accountDirectory from "../plugin/accountDirectory.ts";
import { createRuntime } from "./componentRuntime.mjs";

const address = "games.example/retro", origin = "https://games.example";
const host = { origin, id: "retro", name: "Retro Games" };
const communityIcon = { version: 1, hash: "a".repeat(32), change: false };
const stub = () => {};

test("a picture belongs to the named account, and initials replace one that cannot be drawn", async () => {
    const ui = createRuntime(), key = account => "intercord:community-icon:" + account + ":" + address;
    const rows = new Map(["1", "2"].map((account, index) =>
        [key(account), { origin, id: "retro", hash: communityIcon.hash, type: "image/png", data: "AB".repeat(2) + "ABCD".repeat(index) }]));
    const { CommunityIcon } = ui.load("CommunityIcon.tsx", "", {
        get: async name => rows.get(name), desktopIcon: assert.fail, api: { discover: assert.fail },
        UserStore: { getCurrentUser: () => ({ id: "1" }) }
    });
    const image = () => ui.all(({ type }) => type === "img")[0]?.props;
    const draw = async account => {
        const props = { address, name: "Retro Games", account };
        ui.render(CommunityIcon, props);
        await ui.settle();
        ui.render(CommunityIcon, props);
    };
    await draw("2");
    assert.equal(image().src, "data:image/png;base64,ABABABCD");
    await draw();
    assert.equal(image().src, "data:image/png;base64,ABAB");
    image().onError();
    await ui.settle();
    assert.equal(image(), undefined);
    assert.equal(ui.text(), "RG");
});

test("after a 404 the picture named by the community's metadata is loaded", async () => {
    const ui = createRuntime(), asked = [], next = "b".repeat(32);
    const { CommunityIcon, rememberIcon } = ui.load("CommunityIcon.tsx", "", {
        get: async () => undefined, set: async () => {}, UserStore: { getCurrentUser: () => ({ id: "1" }) },
        desktopIcon: async (...request) => { asked.push(request); return request[3] === next ? { type: "image/png", data: "ABAB" } : "missing"; },
        api: { async discover(...place) { asked.push(place); return { ...host, communityIcon: { ...communityIcon, hash: next } }; } }
    });
    await rememberIcon("1", address, { ...host, communityIcon });
    ui.render(CommunityIcon, { address, name: "Retro Games" });
    assert.deepEqual(asked, [[address, origin, "retro", communityIcon.hash], [address], [address, origin, "retro", next]]);
    assert.equal(ui.all(({ type }) => type === "img")[0].props.src, "data:image/png;base64,ABAB");
});

test("an account switch, a logout and switching the plugin off reach the pictures and the voice call", () => {
    const ended = [], call = { accountId: "1", address };
    const kept = [], ui = createRuntime();
    const { keepOnlyAccount, forgetCommunity } = ui.load("memberLifetime.ts", "", {
        voice: { leaveIf: gone => ended.push(gone(call)) }, forgetInvite: stub, forgetUnreadBadges: stub,
        membership: undefined, dropDrafts: stub, keepInvitesOf: stub, keepUnreadBadgesOf: stub, keepIconsOf: account => kept.push(account)
    });
    keepOnlyAccount("2");
    keepOnlyAccount();
    assert.deepEqual(kept, ["2", undefined]);
    keepOnlyAccount("1");
    void forgetCommunity("other.example");
    void forgetCommunity(address);
    assert.deepEqual(ended, [true, true, false, false, true]);
});

test("the join prompt loads the picture before anyone joins", async () => {
    const ui = createRuntime({ globals: { document: { body: {}, activeElement: null, querySelector: () => null } } }), loads = [];
    const destination = { state: "ready", ...host, domain: "games.example", direct: true, communityIcon };
    const { Membership } = ui.load("Membership.tsx", "", {
        membership: { observe: async () => destination, cancel: async () => {}, close: async () => {} },
        CommunityIcon: () => null, forgetIcon: stub, rememberIcon: (...args) => loads.push(args)
    });
    ui.render(Membership, { accountId: "1", address, onClose: stub, children: () => null });
    await ui.settle();
    assert.ok(ui.button("Sign in to join"));
    assert.deepEqual(loads, [["1", address, destination]]);
});

test("an open community passes each new directory on, so a changed picture arrives", async () => {
    let notify, same = false, hash = communityIcon.hash;
    const ui = createRuntime(), loads = [];
    const { Session } = ui.load("Community.tsx", "Session", {
        api: {
            community: async () => ({ ...host, domain: "games.example", communityIcon: { ...communityIcon, hash },
                members: [{ id: "ren", name: "Ren" }], channels: [], liveDelivery: { version: 1 } }),
            history: async () => []
        },
        rememberIcon: (account, place, { communityIcon }, again) => loads.push([account, place, communityIcon.hash, again]),
        createDirectoryRefresh: (_source, load, apply, _hidden, _resume, _visible, unchanged) => ({
            refresh: () => load().then(next => same ? unchanged(next) : apply(next, next)), stop: stub
        }),
        refreshWhenShown: refresh => { notify = refresh; return stub; },
        live: undefined, directoryLive: undefined,
        trackLastChannel: (_key, open) => { open(); return { choose: stub, stop: stub }; }, Transcript: () => null, Composer: () => null
    });
    ui.render(Session, { reads: new Map(), address, accountId: "1", sidebar: {} });
    await ui.settle();
    assert.deepEqual(loads, [["1", address, hash, undefined]]);
    hash = "b".repeat(32);
    notify();
    await ui.settle();
    assert.deepEqual(loads.slice(1), [["1", address, hash, undefined]]);
    // The picture on screen can be ahead of the directory, so an unchanged one counts too.
    same = true;
    notify();
    await ui.settle();
    assert.deepEqual(loads.slice(2), [["1", address, hash, false]]);
});

test("leaving drops the picture of this account, and removing the shortcut every account's", async () => {
    const ui = createRuntime(), forgotten = [];
    const pin = { name: "Retro", address, after: 0 };
    const store = { pins: [pin], joinedCommunities: {} };
    let workspace;
    const names = ["nativeMessagePatches", "messageMenuPatches", "replyBarPatch", "sidebarPatch", "memberListPatch", "groupIconPatch", "channelMenuPatch",
        "voicePanelPatch", "channelExperimentPatch", "channelCurrentPatch", "inviteChoicePatch", "inviteListboxPatch"];
    const { Rail, unpin } = ui.load("index.tsx", "Rail, unpin", {
        ...accountDirectory, __esModule: true, OptionType: {}, definePluginSettings: () => ({ store, plain: store, use: () => store }),
        ...Object.fromEntries(names.map(name => [name, []])),
        UserStore: { getCurrentUser: () => ({ id: "101" }) }, SelectedGuildStore: { getGuildId: stub }, SelectedChannelStore: { getChannelId: stub },
        Tooltip: ({ children }) => children[0]({}), useRailItem: () => ({}), interleave: (_entries, pins, show) => pins.map(show),
        keepOnlyAccount: stub, forgetCommunity: stub, CommunityIcon: () => null, forgetIcon: (...args) => forgotten.push(args),
        Workspace: props => { workspace = props; return null; }
    });
    ui.render(Rail, { entries: [] });
    ui.all(({ props }) => props.role === "treeitem")[0].props.onClick();
    await ui.settle();
    assert.deepEqual(forgotten, []);
    workspace.onLeft(host);
    assert.deepEqual(forgotten, [[address, "101"]]);
    unpin(pin);
    assert.deepEqual(forgotten.slice(1), [[address]]);
    assert.deepEqual([...store.pins], []);
});
