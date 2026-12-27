import assert from "node:assert/strict";
import test from "node:test";

import * as accountDirectory from "../plugin/accountDirectory.ts";
import { address, first, id, origin } from "./desktopFixture.mjs";
const { createRuntime } = await import("./componentRuntime.mjs");

const account = "101";
const host = name => ({ origin, id, name });

// The real sidebar with an open community. Vencord's settings are a plain object.
function open(pins, menus = [], manage = undefined) {
    const data = { pins, joinedCommunities: {} };
    const ui = createRuntime();
    let workspace;
    const { Rail } = ui.load("index.tsx", "Rail", {
        ...accountDirectory, __esModule: true, OptionType: {}, definePluginSettings: () => ({ store: data, plain: data, use: () => data }),
        UserStore: { getCurrentUser: () => ({ id: account }) }, SelectedGuildStore: { getGuildId: () => null },
        SelectedChannelStore: { getChannelId: () => null }, useStateFromStores: (_stores, read) => read(),
        useCallback: run => run, Tooltip: ({ text, children }) => ({ type: "span", props: { title: text, children: [children].flat()[0]({}) } }),
        openGuildMenu: (_event, props) => menus.push(props), settingsFor: key => key === address ? manage : undefined,
        Workspace: props => { workspace = props; return null; }
    });
    const render = () => ui.render(Rail, { entries: [] });
    render();
    const icon = ui.all(node => node.props["aria-label"]?.includes(address))[0];
    icon.props.onClick();
    render();
    return { ui, data, render, joined: name => { workspace.onJoined(host(name)); render(); } };
}

test("the sidebar shows a community's new name after the next sign-in and while it is open", () => {
    const { ui, data, joined } = open([{ name: first.name, address, after: 1 }]);
    joined(first.name);
    assert.equal(data.pins[0].name, first.name);
    for (const name of ["Arcade", "Arcade 2"]) {
        joined(name);
        assert.equal(data.pins[0].name, name);
        assert.equal(data.joinedCommunities[account][0].name, name);
        assert.equal(ui.all(node => node.props.title?.startsWith(name + " ·")).length, 1);
    }
});

test("a name that the person chose stays", () => {
    const { data, joined } = open([{ name: "My games", address, after: 1 }]);
    joined(first.name);
    joined("Arcade");
    assert.equal(data.pins[0].name, "My games");
    assert.equal(data.joinedCommunities[account][0].name, "Arcade");
});

test("the menu of a community offers its settings while the open view does", () => {
    const manage = () => {}, menus = [];
    const pins = [{ name: first.name, address, after: 1 }, { name: "Other", address: "other.example", after: 2 }];
    const { ui } = open(pins, menus, manage);
    for (const { address: pinned } of pins) ui.all(node => node.props["aria-label"]?.includes(pinned))[0].props.onContextMenu({});
    assert.deepEqual(menus.map(({ settings }) => settings), [manage, undefined]);
});
