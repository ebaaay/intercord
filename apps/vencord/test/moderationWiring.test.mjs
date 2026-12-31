import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

// The other files test the rules and windows by themselves. These tests check
// that a member can reach them.
const id = letter => "m_" + letter.repeat(43);
const me = id("A"), bob = id("B");
const person = (member, position) => ({ id: member, name: "Member " + member.slice(2, 10), role: "Members", color: "#fff", generation: 1, roles: [{ id: "r", name: "r", position }] });
const server = rights => ({ name: "Retro Games", ownerId: id("D"), can: rights, roles: [], channels: [], members: [person(me, 2), person(bob, 0)] });
const event = { preventDefault() {}, stopPropagation() {} };

const createElement = (type, props, ...children) => ({ type, key: props?.key, props: { ...props, ...children.length && { children } } });
const React = {
    createElement, Fragment: ({ children }) => children ?? null,
    cloneElement: (element, props, ...children) => ({ ...element, props: { ...element.props, ...props, children } })
};

// The real menus and popout with one community that this member moderates.
function setup(can) {
    const ui = createRuntime(), opened = [], left = [], ids = { guild: "g", role: role => role };
    let shown;
    const host = {
        React, Menu: { Menu: ({ children }) => children, MenuGroup: ({ children }) => children, MenuItem: ({ label, action }) => createElement("button", { onClick: action }, label) },
        ContextMenuApi: { openContextMenu(_event, render) { shown = render; }, closeContextMenu() {} },
        openModeration: (_source, who, kind) => opened.push([kind, who.id]),
        Dialog: ({ children }) => children, Heading: ({ children }) => children, ErrorBoundary: () => null
    };
    const { offerModeration, useModerationItems, useCanModerate } = ui.load("ModerationMenu.tsx", "", host);
    offerModeration(ids, {
        session: { memberId: me, timeouts: async () => ({ members: [], timeouts: [] }) },
        current: () => server(can), ended: () => false, subscribe: () => () => {}, refresh() {}
    });
    Object.assign(host, { useModerationItems, useCanModerate });
    const labels = () => ui.all(({ type }) => type === "button").map(node => ui.text(node));
    return {
        ui, host, ids, opened, left, labels,
        async menu() { ui.render(() => shown(), {}); await ui.settle(); return labels(); }
    };
}
const all = { moderate: true, kick: true, ban: true }, none = { moderate: false, kick: false, ban: false };
const actions = ["Timeout", "Kick", "Ban"].map(label => label + " Member BBBBBBBB");

test("the menu of a member has the actions that this member may take", async () => {
    for (const [can, expected] of [[all, actions], [none, []]]) {
        const view = setup(can);
        const { openMemberMenu } = view.ui.load("MemberRoles.tsx", "", view.host);
        openMemberMenu(event, person(bob, 0), () => {}, view.ids);
        assert.deepEqual((await view.menu()).slice(3), expected);
    }
});

test("the menu of a message has them too, for its author", async () => {
    for (const [can, expected] of [[all, actions], [none, []]]) {
        const view = setup(can);
        const { bindMessageMenu, openMessageMenu } = view.ui.load("MessageMenu.tsx", "", view.host);
        bindMessageMenu("menu", () => createElement(view.host.Menu.Menu, {}, createElement("button", {}, "Copy Text")));
        openMessageMenu(event, {}, view.ids, person(bob, 0));
        assert.deepEqual(await view.menu(), ["Copy Text", ...expected]);
    }
});

test("only who can do something gets the button in the popout, which closes before the dialog opens", async () => {
    for (const can of [all, none]) {
        const view = setup(can);
        const { MemberRoles } = view.ui.load("MemberRoles.tsx", "", view.host);
        view.ui.render(MemberRoles, { ids: view.ids, member: person(bob, 0), avatar: null, find() {}, from: { close: () => view.left.push(view.opened.length) } });
        await view.ui.settle();
        assert.deepEqual(view.labels(), can === all ? ["Moderate"] : []);
        if (can === none) continue;
        view.ui.button("Moderate").props.onClick(event);
        await view.menu();
        view.ui.button("Kick Member BBBBBBBB").props.onClick();
        assert.deepEqual([view.left, view.opened], [[0], [["kick", bob]]]);
    }
});

test("only who may ban is offered the Bans page", () => {
    const { settingsSections } = createRuntime().load("settingsSections.ts", "");
    const offered = can => settingsSections.filter(section => section.offered(server(can))).map(section => section.id);
    assert.ok(offered({ ...none, ban: true }).includes("bans"));
    assert.ok(!offered({ ...all, ban: false }).includes("bans"));
    assert.ok(!settingsSections.find(section => section.id === "bans").offered({ name: "Public" }));
});

test("Audit Log closes when the right is lost and requires a supporting host", async () => {
    const ui = createRuntime();
    const { SettingsScreen, createSettingsSource } = ui.load("SettingsScreen.tsx", "", { ScrollerAuto: "scroller" });
    const allowed = { ...server({ viewAuditLog: true }), auditLog: { version: 1 } };
    const calls = [];
    const source = createSettingsSource({ async auditLog(query) { calls.push(query); return { entries: [], next: null }; } }, allowed, () => {});
    ui.render(SettingsScreen, { modal: {}, source, onLeave() {} });
    await ui.settle();
    assert.equal(ui.all(({ type }) => type === "scroller").length, 1);
    assert.equal(calls.length, 1);
    source.update({ ...allowed, can: { viewAuditLog: false } });
    await ui.settle();
    assert.equal(ui.all(({ type }) => type === "scroller").length, 0);
    assert.doesNotMatch(ui.text(), /Audit Log/);
    source.update({ ...allowed, auditLog: undefined });
    await ui.settle();
    assert.doesNotMatch(ui.text(), /Audit Log/);
    assert.equal(calls.length, 1);
});

test("an open community offers moderation with its newest directory, until it closes", async () => {
    let name = "Retro Games";
    const notices = [], offers = [];
    const notice = () => new Promise(resolve => notices.push(resolve));
    const community = async () => ({
        ...server(all), id: "retro", origin: "https://intercord.test", name, domain: "intercord.test", memberId: me, catalogRevision: 1,
        channels: [{ id: "general", name: "general", category: "Text", topic: "", type: "text" }]
    });
    const ui = createRuntime();
    const { Session } = ui.load("Community.tsx", "Session", {
        api: { community, history: async () => [] }, directoryLive: { watchDirectory: notice, nextDirectoryUpdate: notice, unwatchDirectory() {} },
        Conversation: () => null,
        offerModeration(ids, source) {
            const offer = { ids, source, open: true };
            offers.push(offer);
            return () => { offer.open = false; };
        }
    });
    const session = {
        visit: "00000000-0000-4000-8000-000000000001", memberId: me, id: "retro", origin: "https://intercord.test", domain: "intercord.test",
        check() {}, disconnect: assert.fail, renamed() {}
    };
    ui.render(Session, { reads: new Map(), address: "intercord.test/retro", accountId: "101", session, sidebar: {} });
    await ui.settle();
    const [{ ids, source }] = offers;
    assert.deepEqual([offers.length, typeof ids.role, source.session === session, source.current().name], [1, "function", true, name]);
    name = "Arcade";
    notices.pop()("refresh");
    await ui.settle();
    assert.equal(source.current().name, "Arcade");
    ui.render(() => null, {});
    assert.deepEqual([offers.length, offers[0].open, source.ended()], [1, false, true]);
});

test("AutoMod requires both the host capability and Manage Guild", () => {
    const { settingsSections } = createRuntime().load("settingsSections.ts", "");
    const section = settingsSections.find(section => section.id === "automod");
    const supported = { autoModeration: { version: 1 } };
    assert.equal(section.offered({ ...server({ manageCommunity: true }), ...supported }), true);
    assert.equal(section.offered(server({ manageCommunity: true })), false);
    assert.equal(section.offered({ ...server({ viewAuditLog: true }), ...supported }), false);
    // A draft of many words stays to be copied.
    assert.equal(section.closeOnRevoke, undefined);
});
