import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

const role = (id, position) => ({ id, position, name: id, color: "#ab6209" });
const [everyone, low, equal, high] = [role("everyone", 0), role("low", 1), role("equal", 2), role("high", 3)];
const person = (letter, roles, generation = 1) =>
    ({ id: "m_" + letter.repeat(43), generation, name: "Same", roleIds: roles.map(role => role.id), roles });
const actor = person("a", [equal]), peer = person("b", [high]), other = person("c", []);
const directory = {
    members: [actor, peer, other], roles: [high, equal, low, everyone], memberRoles: { version: 1 }, can: { editRoles: true }
};

function setup(answer, server = directory) {
    const calls = [], focus = [];
    let refreshed = 0;
    const ui = createRuntime({
        commit(_, all) {
            for (const heading of all(node => node.type === "h3" && node.props.ref)) {
                heading.props.ref.current = { focus: () => focus.push("Members") };
            }
        }
    });
    const menus = { MenuCheckboxItem: "menu-checkbox", MenuItem: "menu-item" };
    const { createSettingsSource } = ui.load("SettingsScreen.tsx");
    const { RoleMembers, useRoleItems } = ui.load("RoleMembers.tsx", "", { Menu: menus, showToast() {} });
    const source = createSettingsSource({
        memberId: actor.id,
        async roleSettings(action, id) {
            calls.push(JSON.parse(JSON.stringify({ action, id })));
            return answer(calls.length);
        }
    }, server, () => refreshed++);
    const select = member => ui.all(node => node.type === "select")[0].props.onChange({
        currentTarget: { value: JSON.stringify([member.id, member.generation]) }
    });
    return { ui, source, calls, focus, select, refreshed: () => refreshed,
        page: (role = low.id) => ui.render(RoleMembers, { key: role, source, role }),
        menu: (member = peer) => ui.render(() => useRoleItems(source, member.id)) };
}

test("the Members panel focuses its heading, distinguishes duplicate names and retries the selected generation", async () => {
    const view = setup(count => [{ state: "indeterminate" }, { state: "limited", seconds: 3 }, { state: "conflict" }][count - 1] ?? { state: "saved" });
    const { ui, calls, source } = view;
    view.page();
    assert.deepEqual(view.focus, ["Members"]);
    const options = ui.all(node => node.type === "option").slice(1);
    assert.equal(new Set(options.map(ui.text)).size, 3);
    view.select(peer);
    await ui.settle();
    assert.equal(calls.length, 0);
    const addOldGeneration = ui.button("Add member").props.onClick;
    addOldGeneration();
    addOldGeneration();
    await ui.settle();
    assert.equal(calls.length, 1);
    assert.equal(ui.all(node => node.type === "select")[0].props.value, "");
    for (let i = 0; i < 2; i++) {
        ui.button("Retry role change").props.onClick();
        await ui.settle();
    }
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0].action, { action: "member", member: peer.id, generation: 1, role: low.id, give: true });
    assert.ok(calls[0].id);
    assert.deepEqual(calls, Array(3).fill(calls[0]));
    assert.equal(view.refreshed(), 1);
    assert.deepEqual(view.focus, Array(5).fill("Members"));
    source.update({ ...directory, members: [actor, person("b", [high], 2), { ...other, roleIds: [low.id] }] });
    await ui.settle();
    assert.equal(ui.button("Add member").props.disabled, true);
    assert.ok(ui.find("Remove Same (" + other.id + ")"));
    assert.match(ui.text(), /Membership changed/);
    addOldGeneration();
    await ui.settle();
    assert.equal(calls.length, 3);
    view.page(equal.id);
    assert.equal(ui.text(ui.all(node => node.props.role === "status")[0]), "");
});

test("the member menu locks higher held roles, allows lower roles on a higher-ranked target and rechecks rights on click", async () => {
    const { ui, source, calls, menu } = setup(() => ({ state: "saved" }));
    menu();
    const item = name => ui.all(node => node.type === "menu-checkbox" && node.props.label === name)[0];
    assert.equal(item("high").props.disabled, true);
    assert.equal(item("high").props.checked, true);
    assert.equal(item("equal").props.disabled, true);
    assert.equal(item("equal").props.checked, false);
    assert.equal(item("everyone"), undefined);
    assert.equal(item("low").props.disabled, false);
    const previouslyOffered = item("low").props.action;
    source.update({ ...directory, can: { editRoles: false } });
    previouslyOffered();
    await ui.settle();
    assert.equal(item("low"), undefined);
    assert.deepEqual(calls, []);
});

test("old hosts have no member role controls", () => {
    const { ui, page, menu } = setup(() => assert.fail("Unexpected write"), { ...directory, memberRoles: undefined });
    page();
    assert.equal(ui.button("Add member"), undefined);
    menu();
    assert.equal(ui.all(node => node.type === "menu-checkbox").length, 0);
});

const checkbox = (ui, label) => ui.all(node => node.type === "menu-checkbox" && node.props.label === label)[0];

for (const state of ["denied", "conflict", "limited"]) test(`an unchanged directory leaves assignments usable after ${state}`, async () => {
    const { ui, menu, calls } = setup(() => ({ state, seconds: 3 }));
    menu();
    checkbox(ui, "low").props.action();
    await ui.settle();
    menu(other);
    assert.equal(checkbox(ui, "low").props.disabled, false);
    assert.equal(ui.all(node => node.type === "menu-item").length, 0);
    checkbox(ui, "low").props.action();
    await ui.settle();
    assert.equal(calls.length, 2);
    assert.notEqual(calls[0].id, calls[1].id);
});

test("another member's menu can retry the original assignment", async () => {
    const { ui, menu, calls } = setup(count => ({ state: count === 1 ? "indeterminate" : "saved" }));
    menu();
    checkbox(ui, "low").props.action();
    await ui.settle();
    menu(other);
    assert.equal(checkbox(ui, "low").props.disabled, true);
    const retry = ui.all(node => node.type === "menu-item" && node.props.label === "Retry previous role change")[0];
    assert.ok(retry, "Retry must be available in the other member's menu");
    retry.props.action();
    await ui.settle();
    assert.deepEqual(calls[1], calls[0]);
});

test("the owner can remove a role above their rank from either surface", async () => {
    const { ui, menu, calls } = setup(() => ({ state: "saved" }), { ...directory, ownerId: actor.id });
    menu();
    const highRole = checkbox(ui, "high");
    assert.equal(highRole.props.disabled, false);
    assert.equal(highRole.props.checked, true);
    highRole.props.action();
    await ui.settle();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].action, { action: "member", member: peer.id, generation: 1, role: high.id, give: false });

    const holder = { ...other, roleIds: [low.id] };
    const view = setup(() => ({ state: "saved" }), { ...directory, members: [actor, peer, holder] });
    view.page();
    view.ui.find("Remove Same (" + holder.id + ")").props.onClick();
    await view.ui.settle();
    assert.equal(view.calls.length, 1);
    assert.deepEqual(view.calls[0].action, { action: "member", member: holder.id, generation: 1, role: low.id, give: false });
});
