import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

const role = (id, position, editable, name = id) => ({ id, name, position, editable, color: null, hoist: false, permissions: "0" });
const roles = {
    own: String(1n << 28n | 1n << 10n),
    roles: [role("Admin", 9, false), role("Alpha", 3, true), role("Beta", 1, true), role("everyone", 0, true, "@everyone")]
};

async function open(save, capability = true) {
    const focuses = [], calls = [];
    const ui = createRuntime({
        commit(_tree, all) {
            for (const { props } of all(node => node.props.ref && !node.props.ref.current)) {
                props.ref.current = { focus: () => focuses.push(props.className) };
            }
        }
    });
    const { createSettingsSource, SettingsScreen } = ui.load("SettingsScreen.tsx", "", {
        FormSwitch: props => ({ type: "switch", props: { ...props, "aria-label": props.title } }),
        TextInput: "input"
    });
    let host = structuredClone(roles);
    const server = { name: "Retro", members: [], can: { editRoles: true }, ...capability && { memberRoles: { version: 1 } } };
    const source = createSettingsSource({
        async roleSettings(action, id) {
            if (!action) return host;
            calls.push(structuredClone({ action, id }));
            return save ? save(action, calls.length, next => { host = next; }) : { state: "saved" };
        }
    }, server, () => {});
    ui.render(SettingsScreen, { modal: {}, source, section: "roles", onLeave() {} });
    await ui.settle();
    const run = async fn => { fn(); await ui.settle(); };
    return {
        ui, calls, focuses,
        press: name => run(() => ui.button(name).props.onClick()),
        input: (label, value) => run(() => ui.find(label).props.onChange(value)),
        submit: () => run(() => ui.all(node => node.type === "form")[0].props.onSubmit({ preventDefault() {} })),
        revoke: () => run(() => source.update({ ...server, can: { editRoles: false } })),
        move: (name, key) => run(() => ui.button(name).props.onKeyDown({ key, altKey: true, preventDefault() {} }))
    };
}

test("editing sends only touched fields and retries the same operation after an unclear reply", async () => {
    const page = await open((_, count) => ({ state: count === 1 ? "indeterminate" : "saved" }));
    await page.press("Alpha");
    assert.equal(page.ui.find("Connect").props.disabled, true);
    await page.input("Role name", "Repair crew");
    await page.submit();
    assert.deepEqual(page.calls[0].action, { action: "update", id: "Alpha", from: { name: "Alpha" }, to: { name: "Repair crew" } });
    assert.equal(page.ui.find("Role name").props.readOnly, true);
    await page.submit();
    assert.deepEqual(page.calls[1], page.calls[0]);
    assert.ok(page.focuses.includes("ic-settings-status"));
});

test("a rate limit after an unclear reply keeps the same operation, so a role is not created twice", async () => {
    const page = await open((_, count) => [{ state: "indeterminate" }, { state: "limited", seconds: 3 }, { state: "saved" }][count - 1]);
    await page.press("Create role");
    for (let count = 0; count < 3; count++) await page.submit();
    assert.equal(page.calls.length, 3);
    assert.deepEqual(page.calls[1], page.calls[0]);
    assert.deepEqual(page.calls[2], page.calls[0]);
});

test("a conflict shows current values and keeps the edited field without overwriting another field", async () => {
    const page = await open((_, count, set) => {
        const current = structuredClone(roles);
        Object.assign(current.roles[1], { name: "Their name", hoist: true });
        set(current);
        return { state: count === 1 ? "conflict" : "saved" };
    });
    await page.press("Alpha");
    await page.input("Role name", "My name");
    await page.submit();
    assert.match(page.ui.text(), /Current server settings.*Their name/);
    assert.equal(page.ui.find("Role name").props.value, "My name");
    assert.equal(page.ui.find("Display role members separately").props.value, true);
    await page.submit();
    assert.deepEqual(page.calls[1].action, { action: "update", id: "Alpha", from: { name: "Their name" }, to: { name: "My name" } });
    assert.notEqual(page.calls[0].id, page.calls[1].id);
});

test("keyboard and buttons respect rank, and a lost right closes an unsaved page", async () => {
    const page = await open();
    await page.move("Alpha", "ArrowUp");
    assert.equal(page.ui.find("Unsaved changes"), undefined);
    await page.move("Alpha", "ArrowDown");
    assert.match(page.ui.text(page.ui.find("Roles, highest first")), /Admin.*Beta.*Alpha.*@everyone/);
    await page.submit();
    assert.deepEqual(page.calls[0].action, { action: "move", from: ["Admin", "Alpha", "Beta"], to: ["Admin", "Beta", "Alpha"] });
    await page.press("Create role");
    await page.revoke();
    assert.equal(page.ui.find("Role name"), undefined);
    assert.equal(page.ui.button("Create role"), undefined);
    assert.equal((await open(undefined, false)).ui.button("Create role"), undefined);
});

test("deletion requires confirmation", async () => {
    const page = await open();
    await page.press("Beta");
    await page.press("Delete role");
    assert.match(page.ui.text(), /Delete Beta\?/);
    assert.deepEqual(page.calls, []);
    await page.submit();
    assert.equal(page.calls[0].action.action, "delete");
});

test("a padded or blank-looking legacy name survives edits to another field", async () => {
    const ui = createRuntime();
    const { rolePatch } = ui.load("membershipRoles.ts", "");
    for (const name of ["  Legacy  ", "\u3164"]) {
        const before = role("legacy", 1, true, name);
        assert.deepEqual(structuredClone(rolePatch(before, { ...before, hoist: true })),
            { from: { hoist: false }, to: { hoist: true } });
    }
});

test("a conflicting order already on the host clears the draft and restores move controls", async () => {
    const page = await open((_, __, set) => {
        const latest = structuredClone(roles);
        [latest.roles[1], latest.roles[2]] = [latest.roles[2], latest.roles[1]];
        set(latest);
        return { state: "conflict" };
    });
    await page.move("Alpha", "ArrowDown");
    await page.submit();
    assert.equal(page.ui.find("Unsaved changes"), undefined);
    assert.equal(page.ui.find("Move Alpha up").props["aria-disabled"], false);
    assert.match(page.ui.text(), /already has this order/);
});

test("a refused create keeps the draft and reports the refusal", async () => {
    const page = await open(() => ({ state: "denied" }));
    await page.press("Create role");
    await page.input("Role name", "New draft");
    await page.submit();
    assert.equal(page.ui.find("Role name").props.value, "New draft");
    assert.match(page.ui.text(), /server refused/i);
});

test("permission conflict preserves concurrent grants and merges the edited bit", async () => {
    const view = 1n << 10n, send = 1n << 11n, unknown = 1n << 60n;
    const page = await open((_, count, set) => {
        const latest = structuredClone(roles);
        latest.roles[1].permissions = String(send | unknown);
        set(latest);
        return { state: count === 1 ? "conflict" : "saved" };
    });
    await page.press("Alpha");
    await page.input("View Channels", true);
    await page.submit();
    assert.match(page.ui.text(), /Permissions Send Messages and other stored permissions/);
    await page.submit();
    assert.equal(page.calls.length, 2);
    assert.deepEqual(page.calls[1].action, { action: "update", id: "Alpha",
        from: { permissions: String(send | unknown) }, to: { permissions: String(send | unknown | view) } });
});

test("the role editor refuses a forced save on a locked role and @everyone has no delete or display controls", async () => {
    const page = await open();
    await page.press("Admin");
    assert.match(page.ui.text(), /below your highest role/);
    await page.input("Role name", "Must never save");
    await page.submit();
    assert.deepEqual(page.calls, []);
    await page.press("Reset");
    await page.press("@everyone");
    assert.equal(page.ui.button("Delete role"), undefined);
    assert.equal(page.ui.find("Role color"), undefined);
    assert.equal(page.ui.find("Display role members separately"), undefined);
});

test("Reset clears an unclear attempt and a double submit sends only once", async () => {
    const page = await open(() => ({ state: "indeterminate" }));
    await page.press("Create role");
    await Promise.all([page.submit(), page.submit()]);
    assert.equal(page.calls.length, 1);
    await page.press("Reset");
    await page.press("Create role");
    await page.submit();
    assert.equal(page.calls.length, 2);
    assert.notEqual(page.calls[1].id, page.calls[0].id);
});

test("the conflict review identifies a role deleted by another editor", async () => {
    const page = await open((_, __, set) => {
        set({ ...roles, roles: roles.roles.filter(role => role.id !== "Alpha") });
        return { state: "conflict" };
    });
    await page.press("Alpha");
    await page.input("Role name", "My draft");
    await page.submit();
    assert.match(page.ui.text(), /This role was deleted/);
    assert.equal(page.ui.find("Role name").props.value, "My draft");
    assert.equal(page.ui.button("Save changes").props.disabled, true);
});
