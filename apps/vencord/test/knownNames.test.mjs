import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

const key = letter => "m_" + letter.repeat(42) + "A";
const member = (letter, discordId) => ({ id: key(letter), name: "Member " + letter, role: "Members", color: "#C0C5CE", ...discordId && { discordId } });
const users = {
    1: { username: "ann.smith", globalName: " Ann Smith " }, 2: { username: "bob" }, 3: { username: "carol", globalName: "a\u202eb" },
    4: { username: "\u0000", globalName: null }, 5: { username: "dan", globalName: "x".repeat(101) }
};

// Stands in for Discord's store. Only getUser reads memory without a request,
// so everything else fails, also any other module that could look up a user.
function store() {
    const asked = [];
    const UserStore = new Proxy({}, {
        get(_, name) {
            assert.equal(name, "getUser", "this could ask Discord");
            return id => {
                asked.push(id);
                return users[id];
            };
        }
    });
    return { asked, UserStore };
}

function details() {
    let menu;
    const { asked, UserStore } = store(), copied = [];
    const ui = createRuntime();
    const host = {
        UserStore, findComponentByCodeLazy: () => () => null, Dialog: "dialog", Heading: "h3",
        Menu: { Menu: "menu", MenuItem: "item" }, copyWithToast: value => copied.push(value),
        ContextMenuApi: { openContextMenu: (_event, render) => { menu = render(); }, closeContextMenu() {} }
    };
    const { MemberRoles, openMemberMenu } = ui.load("MemberRoles.tsx", "", host);
    return {
        ui, host, asked, copied,
        show(person) {
            ui.render(MemberRoles, { ids: { guild: "1", role: id => id }, member: person, avatar: null, find() {} });
            return ui.text();
        },
        menu(person) {
            openMemberMenu({ preventDefault() {}, stopPropagation() {} }, person, () => {});
            return menu.props.children.filter(Boolean).map(({ props }) => props);
        }
    };
}

test("the details name the account that the community claims, and say that nobody checked it", () => {
    const { ui, show, asked } = details();
    const claim = (letter, account) => `Member ${letter}This community says this is the Discord account ${account}. Nobody has checked that.`;
    assert.equal(show(member("a", "1")), claim("a", "Ann Smith (ID 1)"));
    assert.equal(ui.all(({ type }) => type === "dialog")[0].props["aria-label"], "Member a", "a screen reader hears the neutral name first");
    // A display name first, then the user name. One that could disturb the text around it is not used.
    assert.equal(show(member("b", "2")), claim("b", "bob (ID 2)"));
    assert.equal(show(member("c", "3")), claim("c", "carol (ID 3)"));
    assert.equal(show(member("d", "4")), claim("d", "4"));
    assert.equal(show(member("e", "5")), claim("e", "dan (ID 5)"));
    assert.equal(show(member("f", "9")), claim("f", "9"), "an account that this Discord app does not know");
    assert.deepEqual([...new Set(asked)], ["1", "2", "3", "4", "5", "9"]);

    // No account, and one of the guest lab's invented ones.
    asked.length = 0;
    assert.equal(show(member("g")), "Member g");
    assert.equal(show({ ...member("h", "1"), id: "ann" }), "Member h");
    assert.deepEqual(asked, []);
});

test("the member menu copies the ID and keeps the neutral name", () => {
    const { menu, copied } = details();
    const items = menu(member("a", "1"));
    assert.deepEqual(items.map(item => item.label), ["Messages by Member a", "Copy name", "Copy Intercord ID", "Copy claimed User ID"]);
    for (const item of items.slice(1)) item.action();
    assert.deepEqual(copied, ["Member a", key("a"), "1"]);
    assert.equal(menu(member("b")).length, 3);
});

test("the member list shows the neutral name of a known account", () => {
    const { ui, host, asked } = details();
    let popout;
    const { MemberRow } = ui.load("MemberList.tsx", "MemberRow", {
        ...host, MemberAvatar: () => null, findByCodeLazy: () => () => ({}), findComponentByCodeLazy: () => ({ name, avatar }) => [avatar, name],
        Popout: ({ children, renderPopout }) => {
            popout = renderPopout;
            return children[0]({}, { isShown: false });
        }
    });
    ui.render(MemberRow, { ids: { guild: "1", role: id => id }, person: member("a", "1"), index: 0, find() {} });
    assert.equal(ui.text(), "Member a");
    assert.deepEqual(asked, [], "nothing is looked up before the details open");
    ui.render(() => popout(), {});
    assert.match(ui.text(), /Ann Smith.*Nobody has checked that/);
});

test("an open community keeps the host's labels and looks nobody up", async () => {
    const { asked, UserStore } = store(), rooms = [];
    const alice = key("a"), address = "https://intercord.test";
    const people = [member("a", "1"), member("b", "2")];
    const ui = createRuntime();
    const notice = () => new Promise(() => {});
    const { Session } = ui.load("Community.tsx", "Session", {
        UserStore, api: {
            community: async () => ({
                id: "retro", origin: address, name: "Retro Games", domain: "intercord.test", memberId: alice, ownerId: alice,
                membership: { version: 1, direct: true }, members: structuredClone(people),
                channels: [{ id: "general", name: "general", category: "Text", topic: "", type: "text" }]
            }),
            history: async () => []
        },
        directoryLive: { watchDirectory: notice, nextDirectoryUpdate: notice, unwatchDirectory() {} },
        Conversation: ({ room }) => {
            rooms.push(room.server);
            return null;
        }
    });
    ui.render(Session, { reads: new Map(), address, accountId: "101", sidebar: {}, session: {
        visit: "visit", memberId: alice, id: "retro", origin: address, domain: "intercord.test", check() {}, renamed() {}, disconnect: assert.fail
    } });
    await ui.settle();
    assert.deepEqual(rooms.at(-1).members, people);
    assert.deepEqual(asked, []);
});
