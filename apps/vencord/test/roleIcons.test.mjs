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
    const { useMemberIcon, offerRoleIcons, iconRole } = ui.load("RoleIcon.tsx", "", { findComponentByCodeLazy: () => Icon, findByPropsLazy: () => unicode });
    const top = role("top", 3), crest = role("crest", 2, { icon: hash }), star = role("star", 1, { emoji: "⭐" });
    assert.equal(iconRole(member(top, crest, star)).id, "crest");
    assert.equal(iconRole(member(top)), undefined);
    assert.equal(iconRole(undefined), undefined);

    const show = who => { let icon; ui.render(() => { icon = useMemberIcon(ids, who); return null; }, {}); return icon ? [[icon.src, icon.name]] : []; };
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

test("in the member list the icon stands at the heading of the role's group, and not beside names", () => {
    const ui = createRuntime(), ids = {}, lines = { Group: props => ui.element("h4", { icon: props.intercordIcon?.src, size: props.intercordIcon?.size }, props.title), Row: props => ui.element("p", {}, props.name, props.decorators) };
    const { MemberList, bindMemberList, groupIcon, groupIconPatch } = ui.load("MemberList.tsx", "", {
        findComponentByCodeLazy: code => code === "roleId:" ? lines.Group : code === "nameplate:" ? lines.Row : Icon, findByPropsLazy: () => unicode, MemberAvatar: () => null,
        findByCodeLazy: () => () => 0, Popout: ({ children }) => children[0]({}, { isShown: false })
    });
    bindMemberList(function () {
        return this.props.groups.flatMap((group, section) => [this.renderSection({ section }), ...group.users.map((_user, row) => this.renderRow({ section, row, rowIndex: row }))]);
    });
    const crest = role("crest", 2, { emoji: "⭐", hoist: true }), plain = role("plain", 1, { emoji: "🛡️" });
    const person = (letter, ...roles) => ({ ...member(...roles), id: letter, name: letter, roleId: roles.find(({ hoist }) => hoist)?.id ?? "everyone", role: roles.find(({ hoist }) => hoist)?.name ?? "Members" });
    ui.render(MemberList, { ids, people: [person("A", crest), person("B", plain)], channel: {}, find() {} });
    assert.deepEqual(ui.all(({ type }) => type === "h4").map(node => [ui.text(node), node.props.icon, node.props.size]), [["crest", "/assets/⭐.svg", 16], ["Members", undefined, undefined]]);
    assert.equal(ui.all(({ type }) => type === "img").length, 0);

    const expand = pattern => new RegExp(pattern.source.replaceAll("\\i", "[$\\w]+"));
    const source = 'm=(0,d.Xx)({roleId:t,guildId:I,size:16}),g=(0,a.bG)([u.default],()=>null==h?null:new Intl.NumberFormat(u.default.locale).format(h),[h])';
    assert.match(source, expand(groupIconPatch.find));
    assert.ok(source.replace(expand(groupIconPatch.replacement.match), groupIconPatch.replacement.replace).startsWith("m=$self.groupIcon(arguments[0],(0,d.Xx)({roleId:t,guildId:I,size:16})),g="));
    assert.deepEqual([groupIcon({}, "own"), groupIcon({ intercordIcon: "ours" }, undefined), groupIcon({ intercordIcon: "ours" }, "own")], ["own", "ours", "ours"]);
});

// The real roles page with one role open.
async function open({ icon, change = true, answer = { state: "saved" }, answers = [answer], saved = () => ({ state: "saved" }), capability = { change }, editable = true, problem } = {}) {
    const calls = [], order = [];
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
    async function roleSettings(action) {
        if (!action) return { own: "0", roles: [{ ...row }, { ...row, id: "everyone", name: "@everyone", position: 0 }] };
        order.push(structuredClone(action.to));
        const result = saved();
        if (result.state === "saved") Object.assign(row, action.to);
        return result;
    }
    const source = createSettingsSource({ roleSettings }, server, () => { refreshed++; }, undefined,
        () => ({ view: () => ({ pictures: kept }), change: async action => { calls.push(structuredClone(action)); order.push("icon"); return answers.length > 1 ? answers.shift() : answers[0]; } }));
    ui.render(SettingsScreen, { modal: {}, source, section: "roles", onLeave() {} });
    await ui.settle();
    const run = async work => { work(); await ui.settle(); };
    const button = name => ui.find(name) ?? ui.button(name);
    await run(() => ui.button("Mods").props.onClick());
    return {
        ui, calls, order, run, button, bar: () => !!ui.find("Unsaved changes"), shown: () => ui.all(({ type }) => type === "img").map(({ props }) => props.src),
        rename: name => run(() => ui.find("Role name").props.onChange(name)), name: () => ui.find("Role name")?.props.value,
        save: () => run(() => ui.all(({ type }) => type === "form")[0].props.onSubmit({ preventDefault() {} })),
        reopen: () => run(() => ui.button(row.name).props.onClick()), refreshed: () => refreshed, press: name => run(() => button(name).props.onClick()),
        choose: name => run(() => ui.all(({ props }) => props.type === "file")[0].props.onChange({ currentTarget: { files: [{ name }], value: "x" } })),
        status: () => ui.text(ui.all(({ props }) => props.className === "ic-settings-status")[0]),
        update: next => run(() => source.update({ ...server, ...next }))
    };
}

test("an icon is chosen as a picture or an emoji or removed, and only Save sends it", async () => {
    const page = await open({ icon: { icon: hash } });
    assert.deepEqual([page.shown(), page.bar()], [[src], false]);
    for (const [pick, icon, shown] of [
        [() => page.choose("crest.png"), { data: "small crest.png" }, ["data:image/png;base64,small crest.png"]],
        [async () => { await page.press("Choose emoji"); await page.press("shield"); }, { emoji: "🛡️" }, ["/assets/🛡️.svg"]],
        [() => page.press("Remove role icon"), null, []]
    ]) {
        const before = page.calls.length;
        await pick();
        assert.deepEqual([page.shown(), page.bar(), page.calls.length], [shown, true, before]);
        await page.save();
        assert.deepEqual([page.calls.at(-1), page.status(), page.bar()], [{ action: "roleIcon", role: "21", icon }, "Saved.", false]);
        await page.reopen();
    }
    assert.equal(page.refreshed(), 3, "the directory says what the icon is now");
});

test("Reset takes the icon back, and a new one that is removed again leaves nothing to save", async () => {
    const page = await open({ icon: { icon: hash } });
    await page.choose("crest.png");
    await page.rename("Divers");
    await page.press("Reset");
    await page.reopen();
    assert.deepEqual([page.shown(), page.name(), page.bar(), page.order.length], [[src], "Mods", false, 0]);
    const bare = await open();
    await bare.choose("crest.png");
    await bare.press("Remove role icon");
    assert.deepEqual([bare.bar(), bare.shown(), bare.calls.length], [false, [], 0]);
});

test("Save sends the other changes first, and then the icon", async () => {
    const page = await open();
    await page.choose("crest.png");
    await page.rename("Divers");
    await page.save();
    assert.deepEqual([page.order, page.status(), page.bar()], [[{ name: "Divers" }, "icon"], "Saved.", false]);
});

test("if only the other changes are saved, the page says so and the icon stays unsaved", async () => {
    for (const [answer, said] of [[{ state: "denied" }, /refused the role icon/], [{ state: "limited", seconds: 7 }, /in 7 seconds/], [{ state: "invalid" }, /Choose another one/], [{ state: "unclear" }, /Couldn’t confirm whether the role icon was saved/]]) {
        const page = await open({ answers: [answer, { state: "saved" }] });
        await page.choose("crest.png");
        await page.rename("Divers");
        await page.save();
        assert.match(page.status(), /^The other changes were saved\. /);
        assert.match(page.status(), said);
        assert.deepEqual([page.name(), page.bar(), page.shown().length], ["Divers", true, 1]);
        await page.save();
        assert.deepEqual([page.order, page.status(), page.bar()], [[{ name: "Divers" }, "icon", "icon"], "Saved.", false], "the rest is not sent again");
    }
    const alone = await open({ answer: { state: "denied" } });
    await alone.choose("crest.png");
    await alone.save();
    assert.deepEqual([alone.status(), alone.bar()], ["The server refused the role icon.", true]);
});

test("if the other changes are not saved, the icon is not sent and both stay unsaved", async () => {
    for (const state of ["denied", "conflict", "invalid", "indeterminate"]) {
        const results = [{ state }, { state: "saved" }], page = await open({ saved: () => results.shift() });
        await page.choose("crest.png");
        await page.rename("Divers");
        await page.save();
        assert.deepEqual([page.calls.length, page.bar(), page.name(), page.shown().length], [0, true, "Divers", 1], state);
        await page.save();
        assert.deepEqual([page.calls.length, page.status(), page.bar()], [1, "Saved.", false], state + ", then saved");
    }
});

test("a moving picture is refused at once, and nobody is offered what the host or the rank does not allow", async () => {
    const moving = await open({ problem: "Animated pictures can’t be used here." });
    await moving.choose("party.gif");
    assert.deepEqual([moving.bar(), moving.status()], [false, "Animated pictures can’t be used here."]);
    assert.equal((await open({ capability: null })).ui.text().includes("Role icon"), false, "an older host");
    assert.equal((await open({ editable: false })).ui.text().includes("Role icon"), false);
    const waiting = await open({ change: false });
    assert.deepEqual(["Choose Image", "Choose emoji"].map(name => !!waiting.button(name).props.disabled), [true, false]);
});
