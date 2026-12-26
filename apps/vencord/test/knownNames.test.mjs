import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { withKnownNames } = await import("../plugin/knownNames.ts");
hooks.deregister();
const { createLoader } = await import("./pluginLoader.mjs");

const member = (id, discordId) => ({ id, name: "Member " + id, role: "Members", color: "#C0C5CE", ...discordId && { discordId } });
const users = {
    1: { username: "ann.smith", globalName: " Ann " }, 2: { username: "bob" }, 3: { username: "carol", globalName: "a\u202eb" },
    4: { username: "\u0000", globalName: null }, 5: { username: "dan", globalName: "x".repeat(101) }
};

test("a member gets the name that this Discord app has, and the ID stays", () => {
    const server = { id: "retro", members: ["1", "2", "3", "4", "5", "9", undefined].map((id, n) => member("m" + n, id)) };
    const before = structuredClone(server), asked = [];
    const shown = withKnownNames(server, id => { asked.push(id); return users[id]; });
    // A display name first, then the user name. One that could disturb the text around it is not used.
    assert.deepEqual(shown.members.map(item => item.name), ["Ann", "bob", "carol", "Member m3", "dan", "Member m5", "Member m6"]);
    assert.deepEqual(shown.members.map(item => item.hostName), ["Member m0", "Member m1", "Member m2", undefined, "Member m4", undefined, undefined]);
    assert.deepEqual(shown.members.map(item => item.account), ["1", "2", "3", "4", "5", "9", undefined]);
    assert.deepEqual(asked, ["1", "2", "3", "4", "5", "9"], "each account once, and nothing for a member without one");
    assert.deepEqual(server, before, "the host's directory is not changed");
    assert.equal(shown.id, "retro");
});

const React = { createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: "fragment" };
function text(node) {
    if (Array.isArray(node)) return node.map(text).join("");
    if (node && typeof node === "object") return text(typeof node.type === "function" ? node.type(node.props) : node.props.children);
    return typeof node === "boolean" || node == null ? "" : String(node);
}

test("the details say where a name comes from and show the account ID", () => {
    let menu;
    const copied = [];
    const host = {
        default: "boundary", React, useMemo: make => make(), findComponentByCodeLazy: () => "roles", Dialog: "dialog", Heading: "h3", Paragraph: "p",
        Menu: { Menu: "menu", MenuItem: "item" }, copyWithToast: value => copied.push(value),
        ContextMenuApi: { openContextMenu: (_event, render) => { menu = render(); }, closeContextMenu() {} }
    };
    const { MemberRoles, openMemberMenu } = createLoader({ host, globals: { React } })("MemberRoles.tsx", "");
    const details = item => text(MemberRoles({ ids: { guild: "1", role: id => id }, member: item, avatar: null, find() {} }));
    const { members: [known, unknown, plain] } = withKnownNames({ members: [member("m0", "1"), member("m1", "9"), member("m2")] }, id => users[id]);
    assert.match(details(known), /^Ann.*comes from your Discord app.*calls them Member m0\. User ID: 1$/);
    assert.match(details(unknown), /^Member m1User ID: 9$/);
    assert.equal(details(plain), "Member m2");

    const labels = item => {
        openMemberMenu({ preventDefault() {}, stopPropagation() {} }, item, () => {});
        return menu.props.children.filter(Boolean);
    };
    const entry = labels(known).find(({ props }) => props.label === "Copy User ID");
    entry.props.action();
    assert.deepEqual(copied, ["1"]);
    assert.ok(!labels(plain).some(({ props }) => props.label === "Copy User ID"));
});
