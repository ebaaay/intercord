import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

const hash = "a".repeat(32), src = "data:image/png;base64,AAAA";
const role = (id, position, more) => ({ id, discordId: String(position + 20), name: id, position, color: null, hoist: false, ...more });
const member = (...roles) => ({ id: "m_" + "a".repeat(43), name: "Ann", role: "", color: "", roles });
const unicode = { getURL: emoji => "/assets/" + emoji + ".svg" };
const Icon = ({ src, name, className }) => ({ type: "img", props: { src, alt: name, className }, children: [] });

function pictures() {
    const used = [];
    let shown = { state: "waiting" };
    return { used, use: () => () => {}, read(name) {
        if (JSON.stringify(used.at(-1)) !== JSON.stringify(name)) used.push(name);
        return shown;
    }, come(next = { state: "ready", src }) { shown = next; } };
}

test("a name gets the icon of its highest role that has one, as a picture of this host or as an emoji", async () => {
    const ui = createRuntime(), ids = {}, kept = pictures();
    const { MemberIcon, offerRoleIcons, iconRole } = ui.load("RoleIcon.tsx", "", { findComponentByCodeLazy: () => Icon, findByPropsLazy: () => unicode });
    const top = role("top", 3), crest = role("crest", 2, { icon: hash }), star = role("star", 1, { emoji: "⭐" });
    assert.equal(iconRole(member(top, crest, star)).id, "crest");
    assert.equal(iconRole(member(top)), undefined);
    assert.equal(iconRole(undefined), undefined);

    const show = who => { ui.render(MemberIcon, { ids, member: who }); return ui.all(({ type }) => type === "img").map(({ props }) => [props.src, props.alt]); };
    assert.deepEqual(show(member(crest)), [], "without the community's pictures there is none");
    offerRoleIcons(ids, kept);
    assert.deepEqual(show(member(crest)), [], "the name does not wait for it");
    assert.deepEqual(kept.used.map(name => ({ ...name })), [{ role: "crest", hash }]);
    kept.come();
    assert.deepEqual(show(member(top, crest, star)), [[src, "crest"]]);
    const asked = kept.used.length;
    assert.deepEqual(show(member(star)), [["/assets/⭐.svg", "star"]]);
    assert.equal(kept.used.length, asked, "an emoji is asked from nobody");
    assert.deepEqual(show(member(top)), []);
});

// The real roles page with one role open.
async function open({ icon, change = true, answer = { state: "saved" }, capability = { change }, editable = true, problem } = {}) {
    const calls = [];
    let refreshed = 0;
    const ui = createRuntime({ commit(_tree, all) { for (const { props } of all(({ props }) => props.ref && !props.ref.current)) props.ref.current = { focus() {}, click() {} }; }, globals: { document: { activeElement: null } } });
    const { createSettingsSource, SettingsScreen } = ui.load("SettingsScreen.tsx", "", {
        FormSwitch: () => null, TextInput: "input", findComponentByCodeLazy: () => Icon, findByPropsLazy: () => unicode, discordText: (_hash, english) => english,
        smallPicture: async file => problem ? { problem } : { data: "small " + file.name },
        ReactionPicker: ({ choose, close }) => ui.element("button", { "aria-label": "shield", onClick: () => { choose("🛡️"); close(); } })
    });
    const row = { id: "mods", name: "Mods", position: 1, color: null, hoist: false, permissions: "0", editable }, kept = pictures();
    kept.come();
    const server = { name: "Retro", members: [], can: { editRoles: true }, memberRoles: { version: 1 }, roles: [role("mods", 1, icon)], expressions: { guildId: "9", roleIcons: capability } };
    const source = createSettingsSource({ roleSettings: async () => ({ own: "0", roles: [row, { ...row, id: "everyone", name: "@everyone", position: 0 }] }) }, server, () => { refreshed++; }, undefined,
        () => ({ view: () => ({ pictures: kept }), change: async action => { calls.push(structuredClone(action)); return answer; } }));
    ui.render(SettingsScreen, { modal: {}, source, section: "roles", onLeave() {} });
    await ui.settle();
    const run = async work => { work(); await ui.settle(); };
    const button = name => ui.find(name) ?? ui.button(name);
    await run(() => ui.button("Mods").props.onClick());
    return {
        ui, calls, run, button, refreshed: () => refreshed, press: name => run(() => button(name).props.onClick()),
        choose: name => run(() => ui.all(({ props }) => props.type === "file")[0].props.onChange({ currentTarget: { files: [{ name }], value: "x" } })),
        status: () => ui.text(ui.all(({ props }) => props.className === "ic-settings-status")[0]),
        update: next => run(() => source.update({ ...server, ...next }))
    };
}

test("a role's icon is set as a picture or an emoji and removed, each at once", async () => {
    const page = await open();
    assert.equal(page.button("Remove role icon"), undefined);
    await page.choose("crest.png");
    assert.equal(page.status(), "The role icon was changed.");
    await page.press("Choose emoji");
    await page.press("shield");
    await page.update({ roles: [role("mods", 1, { icon: hash })] });
    assert.equal(page.ui.all(({ type }) => type === "img")[0].props.src, src);
    await page.press("Remove role icon");
    assert.equal(page.status(), "The role icon was removed.");
    assert.deepEqual(page.calls, [{ data: "small crest.png" }, { emoji: "🛡️" }, null].map(icon => ({ action: "roleIcon", role: "21", icon })));
    assert.equal(page.refreshed(), 3, "the directory says what the icon is now");
});

test("a refusal says why, and an unclear answer reads the directory again", async () => {
    for (const [answer, said, reads] of [[{ state: "denied" }, /don’t have permission/, 0], [{ state: "unclear" }, /Couldn’t confirm the change/, 1], [{ state: "gone" }, /role was deleted/, 1]]) {
        const page = await open({ answer });
        await page.choose("crest.png");
        assert.match(page.status(), said);
        assert.equal(page.refreshed(), reads);
    }
    const moving = await open({ problem: "Animated pictures can’t be used here." });
    await moving.choose("party.gif");
    assert.deepEqual([moving.calls.length, moving.status()], [0, "Animated pictures can’t be used here."]);
});

test("nobody is offered what the host or the rank does not allow, nor while other changes are unsaved", async () => {
    assert.equal((await open({ capability: null })).ui.text().includes("Role icon"), false, "an older host");
    assert.equal((await open({ editable: false })).ui.text().includes("Role icon"), false);
    const waiting = await open({ change: false });
    assert.deepEqual(["Choose Image", "Choose emoji"].map(name => !!waiting.button(name).props.disabled), [true, false]);
    const page = await open();
    await page.run(() => page.ui.find("Role name").props.onChange("Divers"));
    assert.deepEqual(["Choose Image", "Choose emoji"].map(name => !!page.button(name).props.disabled), [true, true]);
});
