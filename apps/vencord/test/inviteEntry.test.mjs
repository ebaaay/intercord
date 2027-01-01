import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime, modules } from "./componentRuntime.mjs";

const { rememberInvite, waitingInvite } = modules["./inviteCodes"];
const code = "c".repeat(42) + "A", pin = { name: "Retro", address: "games.example/retro", after: 0 };

// The real plugin entry, with the settings, the dialogs and the rail captured.
function plugin(pins = [], discover = () => ({ name: "Retro", domain: "games.example", origin: "https://games.example" })) {
    const ui = createRuntime(), looked = [], opened = [], menus = [];
    const store = { pins };
    const definition = { store, plain: store, use: () => store }, account = { id: "101" };
    const memberVisits = new Map();
    const element = (type, props, ...children) => ({ type, key: props?.key, props: { ...props, children } });
    const exports = ui.load("index.tsx", "Editor, Rail, serverMenu, invite, unpin", {
        __esModule: true, default: Object.assign(value => value, { customEntries: [] }), definePluginSettings: () => definition, OptionType: {}, configured: true,
        api: { discover: async address => { looked.push(address); return discover(address); } },
        Modal: props => [props.title, props.notice?.message, ...(props.actions ?? []).map(({ text, onClick, disabled }) => element("button", { key: text, onClick, disabled }, text)), props.children],
        Flex: ({ children }) => children, openModal: render => opened.push(render), getIntlMessageFromHash: () => "Invite to Server", copyWithToast() {},
        useStateFromStores: (_stores, read) => read(), useCallback: run => run, UserStore: { getCurrentUser: () => account },
        SelectedGuildStore: { getGuildId() {} }, SelectedChannelStore: { getChannelId() {} },
        openGuildMenu: (_event, actions) => menus.push(actions), openCreateInvite: (...args) => opened.push(["create", ...args]),
        openInviteManager: (...args) => opened.push(["manage", ...args]), memberVisits,
        ...Object.fromEntries(["nativeMessagePatches", "messageMenuPatches"].map(name => [name, []])),
        ...Object.fromEntries(["voicePanelPatch", "replyBarPatch", "sidebarPatch", "memberListPatch", "groupIconPatch", "channelMenuPatch", "channelExperimentPatch", "channelCurrentPatch", "inviteChoicePatch", "inviteListboxPatch"].map(name => [name, {}])),
        ...Object.fromEntries(["bindNativeMessage", "bindReplyBar", "bindMessageMenu", "bindChannelMenu", "bindMemberList", "bindSidebar", "bindGuildMenu",
            "captureCategory", "bindChannelView", "bindList", "DiscordSlot", "Workspace", "groupMap", "interleave"].map(name => [name, () => null]))
    });
    return { ui, looked, opened, menus, store, account, memberVisits, ...exports };
}

test("a pasted invite shows where it leads, and only the address is looked up", async () => {
    const { ui, Editor, looked } = plugin();
    ui.render(Editor, { modal: { onClose() {} } });
    const paste = async value => { ui.find("Address").props.onChange(value); await ui.settle(); };
    await paste("Games.Example/retro#" + code);
    assert.match(ui.text(), /Invite for games\.example\/retro/);
    assert.doesNotMatch(ui.text(), /can look like others/);
    assert.ok(!ui.text().includes(code));
    ui.button("Look up server").props.onClick();
    await ui.settle();
    assert.deepEqual(looked, ["games.example/retro"]);
    // The second letter is Cyrillic.
    for (const [typed, text] of [["gаmes.example#" + code, /Invite for xn--gmes-53d\.example/], ["gаmes.example", /Address: xn--gmes-53d\.example/]]) {
        await paste(typed);
        assert.match(ui.text(), text);
        assert.match(ui.text(), /can look like others/);
    }
});

test("sidebar checks verified aliases and lets distinct or unverified addresses share a domain", async () => {
    for (const [slug, aliases] of [["arcade", [pin.address, "games.example/arcade"]], ["other", undefined], ["offline", undefined]]) {
        const { ui, Editor, store, looked } = plugin([pin], () => {
            if (slug === "offline") throw new Error("Lookup failed");
            return { name: "Arcade", domain: "games.example", origin: "https://games.example", aliases };
        });
        const address = "games.example/" + slug;
        ui.render(Editor, { modal: { onClose() {} } });
        ui.find("Server name").props.onChange("Arcade");
        ui.find("Address").props.onChange(address);
        await ui.settle();
        assert.deepEqual(looked, []);
        ui.button("Look up server").props.onClick();
        await ui.settle();
        assert.deepEqual(looked, [address]);
        if (slug === "offline") assert.match(ui.text(), /Could not verify/);
        const add = ui.button("Add to sidebar");
        assert.equal(add.props.disabled, !!aliases);
        if (aliases) assert.match(ui.text(), /already in your sidebar/);
        else add.props.onClick();
        assert.deepEqual(Array.from(store.pins, p => p.address), aliases ? [pin.address] : [pin.address, address]);
    }
});

test("sidebar lookup flags the default community as a duplicate in both address forms", async t => {
    const domain = "games.example", origin = "https://" + domain;
    const { resolveCommunity } = createRuntime({ globals: { URL } }).load("discover.ts");
    for (const [saved, address] of [[pin.address, domain], [domain, pin.address]]) await t.test(address, async () => {
        const requests = [];
        const { ui, Editor, store, looked } = plugin([{ ...pin, address: saved }], selected =>
            resolveCommunity(selected, async (host, path) => {
                requests.push([host, path]);
                if (path === "/.well-known/communities") return { version: 1, origin, default: "retro", communities: { retro: "games" } };
                assert.equal(path, "/v1/communities/games");
                return { id: "games", name: "Retro" };
            }));
        ui.render(Editor, { modal: { onClose() {} } });
        ui.find("Server name").props.onChange("Retro");
        ui.find("Address").props.onChange(address);
        await ui.settle();
        ui.button("Look up server").props.onClick();
        await ui.settle();
        assert.deepEqual(looked, [address]);
        assert.deepEqual(requests, [[domain, "/.well-known/communities"], [domain, "/v1/communities/games"]]);
        assert.match(ui.text(), /already in your sidebar/);
        const add = ui.button("Add to sidebar");
        assert.equal(add.props.disabled, true);
        add.props.onClick();
        assert.deepEqual(Array.from(store.pins, p => p.address), [saved]);
    });
});

test("the server menu creates and lists invites only for a signed-in visit", () => {
    const { serverMenu, menus, opened, memberVisits } = plugin([pin]);
    serverMenu({}, pin);
    assert.equal(menus[0].invites, undefined);
    menus[0].invite();
    assert.equal(typeof opened.pop(), "function", "without a session it only shares the address");
    menus[0].add();
    assert.equal(typeof opened.pop(), "function");
    const invites = { memberId: "m" };
    memberVisits.set(pin.address, { invites });
    serverMenu({}, pin);
    menus[1].invites();
    menus[1].invite();
    assert.deepEqual(opened, [["manage", pin, invites], ["create", pin, invites]]);
});

test("removing a server from the sidebar also drops its pasted code", () => {
    const { unpin, store } = plugin([pin]);
    rememberInvite(pin.address, code);
    unpin(pin);
    assert.deepEqual([...store.pins], []);
    assert.equal(waitingInvite(pin.address), undefined);
});

test("a pasted code does not outlive a change of Discord account", () => {
    const { ui, Rail, account } = plugin();
    const show = () => ui.render(Rail, { entries: [] });
    show();
    rememberInvite(pin.address, code);
    show();
    assert.equal(waitingInvite(pin.address), code);
    account.id = "102";
    show();
    assert.equal(waitingInvite(pin.address), undefined);
});

test("a pasted code ends with a logout and when the plugin stops", () => {
    for (const end of [plugin => plugin.default.flux.LOGOUT(), plugin => plugin.default.stop()]) {
        const entry = plugin([pin]);
        entry.ui.render(entry.Rail, { entries: [] });
        rememberInvite(pin.address, code);
        end(entry);
        assert.equal(waitingInvite(pin.address), undefined);
    }
});

test("a visit is known to the menus only while it is open", async () => {
    const ui = createRuntime();
    const { OpenVisit, memberVisits } = ui.load("Workspace.tsx", "OpenVisit");
    const first = {}, second = {};
    ui.render(OpenVisit, { address: pin.address, session: first, children: null });
    assert.equal(memberVisits.get(pin.address), first);
    ui.render(OpenVisit, { address: pin.address, session: second, children: null });
    assert.equal(memberVisits.get(pin.address), second);
    ui.render(OpenVisit, { address: pin.address, children: null });
    assert.equal(memberVisits.has(pin.address), false);
});
