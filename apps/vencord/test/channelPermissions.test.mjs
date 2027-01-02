import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Its resolver hooks find the plugin's files.
import "./desktopFixture.mjs";
const { createRuntime } = await import("./componentRuntime.mjs");
const { inherits, mergeRules, rulesAfterLost, validRuleChanges, withSetting, settingOf } = await import("../plugin/channelRules.ts");
const { channelPermissions, knownRoleBits } = await import("../plugin/roleCatalog.ts");

const VIEW = 1n << 10n, SEND = 1n << 11n, HISTORY = 1n << 16n, CONNECT = 1n << 20n, STRANGE = 1n | 1n << 53n | 1n << 63n;
const text = (...bits) => String(bits.reduce((all, bit) => all | bit, 0n));
const rule = (id, allow = [], deny = [], type = "role") => ({ type, id, allow: text(...allow), deny: text(...deny) });
const alice = "m_" + "a".repeat(43), bob = "m_" + "b".repeat(43);
const everything = String((1n << 64n) - 1n);

test("the Roles page offers exactly the permissions that the host lets a role editor change", async () => {
    const source = await readFile(new URL("../../../services/storage/src/roles.rs", import.meta.url), "utf8");
    const names = /const ROLE_EDITOR_BITS: u64 = ([^;]+);/.exec(source)[1].split("|").map(name => name.trim());
    const bits = names.map(name => BigInt(new RegExp(`const ${name}: u64 = 1 << ([0-9]+);`).exec(source)[1]));
    assert.equal(knownRoleBits, bits.reduce((mask, bit) => mask | 1n << bit, 0n));
});
const plain = value => JSON.parse(JSON.stringify(value));

test("each switch changes the permission that Discord gives that number", () => {
    assert.deepEqual(Object.fromEntries(channelPermissions.map(({ name, bit }) => [name, Number(bit)])), {
        "View Channels": 10, "Send Messages": 11, "Send Messages in Threads": 38, "Create Public Threads": 35, "Create Private Threads": 36, "Embed Links": 14, "Attach Files": 15, "Read Message History": 16, "Add Reactions": 6, "Mention @everyone and All Roles": 17, "Create Polls": 49, "Manage Messages": 13, "Manage Threads": 34, "Pin Messages": 51, "Manage Webhooks": 29, "Bypass Slowmode": 52, Connect: 20, Speak: 21, Video: 9, "Request to Speak": 32, "Mute Members": 22, "Create Events": 44, "Manage Events": 33
    });
});

test("what someone may do without a rule follows the host's order", () => {
    const roles = [{ id: "everyone", permissions: text(VIEW, SEND) }, { id: "vip", permissions: text(CONNECT) },
        { id: "low", permissions: "0" }, { id: "boss", permissions: "8" }];
    const ask = (rules, target, held, bit) => inherits({ rules, roles }, target, held, bit);
    const [everyone, vip, member] = [{ type: "role", id: "everyone" }, { type: "role", id: "vip" }, { type: "member", id: alice }];
    const hidden = [rule("everyone", [], [VIEW])];
    // The rule for @everyone here does not change what @everyone has without it.
    assert.equal(ask(hidden, everyone, [], 10n), true);
    assert.equal(ask(hidden, vip, [], 10n), false);
    assert.equal(ask(hidden, member, [], 10n), false);
    assert.deepEqual([ask([], everyone, [], 20n), ask([], vip, [], 20n), ask([], member, ["vip"], 20n), ask([], member, ["low"], 20n)],
        [false, true, true, false]);
    // Roles come after @everyone, and among them an allow wins over a deny.
    assert.equal(ask([...hidden, rule("vip", [VIEW])], member, ["vip"], 10n), true);
    assert.equal(ask([rule("vip", [], [VIEW])], member, ["vip"], 10n), false);
    for (const held of [["vip", "low"], ["low", "vip"]]) assert.equal(ask([rule("vip", [VIEW]), rule("low", [], [VIEW])], member, held, 10n), true);
    // A rule for a role or for this member does not count as inherited by itself.
    assert.equal(ask([rule("vip", [], [VIEW])], vip, [], 10n), true);
    assert.equal(ask([rule(alice, [], [VIEW], "member")], member, [], 10n), true);
    assert.equal(ask(hidden, member, ["boss"], 10n), true);
});

test("a merge keeps each single permission that was changed here, and everything else of theirs", () => {
    const before = [rule("vip", [VIEW], [SEND]), rule("low", [VIEW])];
    const mine = [rule("vip", [VIEW, SEND]), rule("low", [VIEW])];
    const theirs = [rule("vip", [], [SEND, VIEW, STRANGE]), rule("new", [VIEW])];
    const merged = mergeRules(mine, before, theirs);
    assert.deepEqual(merged.toSorted((a, b) => a.id < b.id ? -1 : 1), [rule("new", [VIEW]), rule("vip", [SEND], [VIEW, STRANGE])]);
    assert.deepEqual(mergeRules([], [rule("vip", [VIEW])], [rule("vip", [VIEW])]), []);

    const lost = [{ type: "role", id: "vip", from: { allow: "0", deny: "0" }, to: { allow: "0", deny: text(VIEW) } }];
    assert.deepEqual(rulesAfterLost([], lost, [rule("vip", [], [VIEW])]), [rule("vip", [], [VIEW])]);
    assert.deepEqual(rulesAfterLost([], lost, [rule("vip", [VIEW])]), []);
});

test("one permission has one setting, and others keep theirs", () => {
    // Too long for a normal number, which would lose the lowest bit.
    const start = { allow: text(VIEW, STRANGE), deny: text(SEND, 2n, 1n << 62n) };
    for (const setting of ["allow", "deny", "inherit"]) {
        const bits = withSetting(start, 10n, setting);
        assert.equal(settingOf(bits, 10n), setting);
        assert.deepEqual([11n, 1n, 62n, 0n, 53n, 63n].map(bit => settingOf(bits, bit)), ["deny", "deny", "deny", "allow", "allow", "allow"]);
    }
});

test("changes that the host refuses are not sent", () => {
    const good = { type: "role", id: "vip", from: { allow: "0", deny: "0" }, to: { allow: "1024", deny: "0" } };
    assert.ok(validRuleChanges([good, { ...good, type: "member", id: alice }]));
    for (const bad of [
        [], [good, good], Array.from({ length: 51 }, (_, n) => ({ ...good, id: "r" + n })), [{ ...good, id: "a b" }],
        [{ ...good, type: "member" }], [{ ...good, type: "user" }], [{ ...good, extra: 1 }], [{ ...good, from: null }],
        [{ ...good, to: { allow: "1", deny: "1" } }], [{ ...good, to: { allow: "8", deny: "0" } }], [{ ...good, to: { allow: "0", deny: "8" } }],
        [{ ...good, to: { allow: "16", deny: "0" } }], [{ ...good, to: { allow: "0", deny: String(1 << 28) } }],
        [{ ...good, to: { allow: "01", deny: "0" } }], [{ ...good, to: { allow: 1, deny: "0" } }], [{ ...good, to: { allow: "18446744073709551616", deny: "0" } }]
    ]) assert.equal(validRuleChanges(bad), false, JSON.stringify(bad));
    // A rule that already denies Administrator does not stop other changes.
    const old = { ...good, from: { allow: "0", deny: "8" } };
    for (const to of [{ allow: "1024", deny: "8" }, { allow: "0", deny: "0" }]) assert.ok(validRuleChanges([{ ...old, to }]));
});

// The page in the real settings window, over one channel in memory. A test can
// answer an action itself, or let the host do it.
async function open({ answer, memberId = bob, own = everything, can = { manageChannels: true, managePermissions: true }, channel = {}, rules = [], edit = false } = {}) {
    const ui = createRuntime();
    const actions = [], closed = [];
    const host = {
        id: "help", name: "help", type: "text", parent: "top", synced: true, rules, own,
        roles: [{ id: "vip", permissions: "0" }, { id: "everyone", permissions: text(VIEW, SEND, HISTORY) }], ...channel
    };
    const category = [rule("everyone", [], [SEND])];
    const has = ({ type, id }) => host.rules.find(item => item.type === type && item.id === id);
    const bits = item => ({ allow: item?.allow ?? "0", deny: item?.deny ?? "0" });
    function perform(action) {
        if (action.action === "sync") {
            if (JSON.stringify(action.from) !== JSON.stringify(host.rules)) return { state: "conflict" };
            Object.assign(host, { synced: true, rules: category });
        } else {
            if (action.changes.some(({ from, ...target }) => JSON.stringify(bits(has(target))) !== JSON.stringify(from))) return { state: "conflict" };
            for (const { type, id, to } of action.changes) {
                host.rules = host.rules.filter(item => item !== has({ type, id }));
                if (to.allow !== "0" || to.deny !== "0") host.rules.push({ type, id, ...to });
            }
            host.synced = false;
        }
        return { state: "saved", channel: "help" };
    }
    let modal, reachable = true;
    const { openSettings, createSettingsSource } = ui.load("SettingsScreen.tsx", "", {
        FormSwitch: () => null, Modal: ({ children }) => children, openModal: (render, options) => { modal = { render, options }; }
    });
    const session = {
        memberId,
        readChannel: async () => ({ id: "help", name: host.name, type: host.type, parent: host.parent, topic: null, slowmode: 0, forum: null, synced: host.synced }),
        async readChannelPermissions() {
            if (reachable === undefined) return undefined;
            if (!reachable) throw new Error("offline");
            return structuredClone(host);
        },
        async changeChannel(action, requestId) {
            actions.push({ ...plain(action), requestId });
            return answer && await answer(actions.length, () => perform(actions.at(-1))) || perform(actions.at(-1));
        }
    };
    const source = createSettingsSource(session, {
        name: "Retro", can, ownerId: bob, categories: [{ id: "top", name: "Top" }], channels: [{ id: "help", name: "help", type: "text", categoryId: "top" }],
        roles: [{ id: "vip", name: "VIP" }, { id: "everyone", name: "@everyone" }],
        members: [{ id: alice, name: "Alice", roleIds: ["vip"] }, { id: bob, name: "Bob", roleIds: [] }]
    }, () => {});
    openSettings(source, "channels", { action: "edit", id: "help" });
    ui.render(() => modal.render({ onClose: () => closed.push(true) }), {});
    await ui.settle();
    const act = async run => { run(); await ui.settle(); };
    const box = name => ui.all(({ type }) => type === "fieldset").find(node => ui.text(node).startsWith(name));
    const radio = (name, label) => ui.all(({ type }) => type === "label", box(name)).find(node => ui.text(node).trim().startsWith(label));
    const input = node => ui.all(({ type }) => type === "input", node)[0];
    const page = {
        ui, host, actions, closed, act, box,
        text: () => ui.text(), status: () => ui.text(ui.all(({ props }) => props.role === "status")[0]),
        press: label => act(() => ui.button(label).props.onClick()),
        add: key => act(() => ui.find("Add a role or member").props.onChange({ currentTarget: { value: key } })),
        choose: (name, label) => act(() => input(radio(name, label)).props.onChange()),
        chosen: name => ui.text(ui.all(({ type }) => type === "label", box(name)).find(node => input(node).props.checked)).trim(),
        submit: () => act(() => ui.all(({ type }) => type === "form")[0].props.onSubmit({ preventDefault() {} })),
        escape: () => act(() => modal.options.onCloseRequest()),
        reach: value => { reachable = value; },
        rights: can => act(() => source.update({ ...source.current(), can }))
    };
    if (!edit && ui.button("Permissions")) await page.press("Permissions");
    return page;
}

test("a dirty channel editor keeps its text and blocks saving when channel management is lost", async () => {
    const page = await open({ edit: true });
    await page.act(() => page.ui.find("Name").props.onChange("Unsaved channel"));
    await page.rights({});
    assert.equal(page.ui.button("Save changes").props.disabled, true);
    assert.match(page.text(), /You no longer have permission to save these changes/);
    assert.equal(page.ui.find("Name").props.value, "Unsaved channel");
    assert.equal(page.ui.find("Name").props.readOnly, true);
    await page.submit();
    assert.deepEqual(page.actions, []);
});

test("a dirty permissions page blocks saving when only the permission to manage overwrites is lost", async () => {
    const page = await open();
    await page.choose("Send Messages", "Deny");
    await page.rights({ manageChannels: true });
    assert.equal(page.ui.button("Save changes").props.disabled, true);
    assert.match(page.text(), /You no longer have permission to save these changes/);
    assert.equal(page.chosen("Send Messages"), "Deny");
    assert.equal(page.box("Send Messages").props.disabled, true);
    await page.submit();
    assert.deepEqual(page.actions, []);
});

test("rules for roles and members are added, changed and removed in one save", async () => {
    const page = await open({ rules: [rule("everyone", [], [SEND])] });
    assert.match(page.text(), /These are the permissions of the category Top/);
    assert.deepEqual(["View Channels", "Send Messages"].map(page.chosen), ["Default (allowed)", "Deny"]);
    for (const name of ["Connect", "Speak", "Video", "Kick Members", "Administrator"]) assert.equal(page.box(name), undefined, name);

    await page.add("role:vip");
    assert.equal(page.chosen("Send Messages"), "Default (not allowed)");
    await page.choose("Send Messages", "Allow");
    await page.add("member:" + alice);
    // Alice has the role, so its new rule counts for her already.
    assert.equal(page.chosen("Send Messages"), "Default (allowed)");
    await page.choose("View Channels", "Deny");
    await page.press("@everyone");
    await page.choose("Send Messages", "Default");
    await page.submit();
    const none = { allow: "0", deny: "0" };
    assert.equal(page.actions.length, 1);
    assert.deepEqual(page.actions[0].changes, [
        { type: "role", id: "everyone", from: { allow: "0", deny: "2048" }, to: none },
        { type: "role", id: "vip", from: none, to: { allow: "2048", deny: "0" } },
        { type: "member", id: alice, from: none, to: { allow: "0", deny: "1024" } }
    ]);
    assert.equal(page.status(), "Saved.");
    assert.match(page.text(), /its own permissions, apart from its category Top/);
    await page.escape();
    assert.equal(page.closed.length, 1);
    // The owner may do everything, whatever the rules say.
    const owner = await open({ rules: [rule("everyone", [], [SEND])] });
    await owner.add("member:" + bob);
    assert.equal(owner.chosen("Send Messages"), "Default (allowed)");
});

test("a permission that the member lacks cannot be changed, and stored bits without a name stay", async () => {
    const page = await open({ own: text(VIEW, SEND), rules: [rule("everyone", [STRANGE], [])] });
    assert.equal(page.box("View Channels").props.disabled, false);
    assert.equal(page.box("Read Message History").props.disabled, true);
    assert.match(page.ui.text(page.box("Read Message History")), /you don’t have it here yourself/);
    assert.match(page.text(), /More is set here for @everyone/);
    await page.choose("Send Messages", "Deny");
    await page.submit();
    assert.deepEqual(page.actions[0].changes[0].to, { allow: String(STRANGE), deny: "2048" });

    const denied = await open({ answer: () => ({ state: "denied" }) });
    await denied.choose("Send Messages", "Deny");
    await denied.submit();
    assert.match(denied.status(), /a permission that you don’t have here yourself/);
    assert.equal(denied.chosen("Send Messages"), "Deny");
});

test("hiding a channel from everyone, or from oneself, asks first", async () => {
    const page = await open();
    await page.choose("View Channels", "Deny");
    await page.submit();
    assert.deepEqual(page.actions, []);
    assert.match(page.status(), /Members will no longer see this channel\. Only the owner/);
    // The question replaces the save button, so a double click answers nothing.
    await page.submit();
    assert.deepEqual(page.actions, []);
    await page.press("Keep editing");
    assert.equal(page.ui.button("Hide it anyway"), undefined);
    await page.submit();
    // Another edit is another question.
    await page.choose("Send Messages", "Deny");
    assert.equal(page.ui.button("Hide it anyway"), undefined);
    await page.submit();
    await page.press("Hide it anyway");
    assert.equal(page.actions.length, 1);
    assert.equal(page.status(), "Saved.");
    // It is hidden already, so there is nothing more to ask.
    await page.choose("Read Message History", "Deny");
    await page.submit();
    assert.equal(page.actions.length, 2);

    // Alice manages the channel, but does not own the community.
    const alone = await open({ memberId: alice });
    await alone.choose("View Channels", "Deny");
    await alone.submit();
    assert.match(alone.status(), /You will no longer see this channel, and you can’t undo that yourself/);
    // With a rule for herself or for her role she keeps it.
    for (const own of ["member:" + alice, "role:vip"]) {
        const kept = await open({ memberId: alice });
        await kept.choose("View Channels", "Deny");
        await kept.add(own);
        await kept.choose("View Channels", "Allow");
        await kept.submit();
        assert.match(kept.status(), /Members will no longer see this channel/);
    }
    const role = await open({ memberId: alice });
    await role.add("role:vip");
    await role.choose("View Channels", "Deny");
    await role.submit();
    assert.match(role.status(), /You will no longer see this channel/);
    const admin = await open({ memberId: alice, channel: { roles: [{ id: "vip", permissions: "8" }, { id: "everyone", permissions: text(VIEW) }] } });
    await admin.add("member:" + alice);
    await admin.choose("View Channels", "Deny");
    await admin.submit();
    assert.equal(admin.status(), "Saved.");
    const category = await open({ channel: { type: "category", parent: null, synced: false } });
    await category.choose("View Channels", "Deny");
    await category.submit();
    assert.match(category.status(), /this category and the channels that follow it/);
});

test("a role or member that is gone is taken out of the changes, so that the rest can be saved", async () => {
    const page = await open({ answer: count => count === 1 ? { state: "conflict" } : undefined });
    await page.choose("Send Messages", "Deny");
    await page.add("role:vip");
    await page.choose("Send Messages", "Allow");
    page.host.roles = page.host.roles.filter(({ id }) => id !== "vip");
    await page.submit();
    assert.match(page.status(), /Nothing was saved, because VIP is no longer here\. What you set for it was removed/);
    await page.submit();
    assert.equal(page.status(), "Saved.");
    assert.deepEqual(page.actions[1].changes.map(({ id }) => id), ["everyone"]);

    // The directory may not know yet that somebody left.
    const member = await open({ answer: count => count === 1 ? { state: "conflict" } : undefined });
    await member.add("member:" + alice);
    await member.choose("Send Messages", "Deny");
    await member.submit();
    assert.match(member.status(), /because Alice is no longer here/);
    await member.escape();
    assert.equal(member.closed.length, 1);
});

test("an announcement channel names the right that posting needs", async () => {
    const page = await open({ channel: { type: "announcement" } });
    assert.match(page.ui.text(page.box("Send Messages")), /also needs Manage Messages/);
    assert.equal(page.chosen("Manage Messages"), "Default (not allowed)");
    const plain = await open();
    assert.doesNotMatch(plain.ui.text(plain.box("Send Messages")), /Manage Messages/);
});

test("names that this member may not know stay hidden", async () => {
    const page = await open({
        channel: { parent: "secret-category", synced: false },
        rules: [rule("secret-role", [VIEW]), rule("m_" + "z".repeat(43), [VIEW], [], "member")]
    });
    assert.match(page.text(), /apart from its category its category|category its category/);
    assert.ok(page.ui.button("a role") && page.ui.button("a member"));
    assert.doesNotMatch(page.text(), /secret|zzz/);
});

test("more than 50 changes wait for a smaller save", async () => {
    const roles = Array.from({ length: 51 }, (_, n) => ({ id: "r" + n, permissions: "0" }));
    const page = await open({ rules: roles.map(({ id }) => rule(id, [VIEW])), channel: { roles: [...roles, { id: "everyone", permissions: "0" }] } });
    const each = page.ui.all(node => node.props["aria-pressed"] !== undefined).filter(node => page.ui.text(node) === "a role");
    assert.equal(each.length, 51);
    for (const node of each) {
        await page.act(node.props.onClick);
        await page.choose("View Channels", "Default");
    }
    assert.match(page.text(), /Save at most 50 roles and members at once/);
    await page.submit();
    assert.deepEqual(page.actions, []);
});

test("two people keep each other's permissions, and hear of a change to the same role", async () => {
    const page = await open();
    await page.choose("Send Messages", "Deny");
    page.host.rules.push(rule("vip", [VIEW]));
    await page.submit();
    assert.equal(page.status(), "Saved.");
    assert.deepEqual(page.host.rules, [rule("vip", [VIEW]), rule("everyone", [], [SEND])]);

    const both = await open();
    await both.choose("Send Messages", "Deny");
    both.host.rules = [rule("everyone", [], [VIEW])];
    await both.submit();
    assert.match(both.status(), /Someone else changed the permissions of @everyone first\. Your changes were not saved and are still here/);
    assert.deepEqual(["View Channels", "Send Messages"].map(both.chosen), ["Deny", "Deny"]);
    await both.submit();
    assert.deepEqual(both.host.rules, [rule("everyone", [], [VIEW, SEND])]);

    const same = await open();
    await same.choose("Send Messages", "Deny");
    same.host.rules = [rule("everyone", [], [SEND, VIEW])];
    await same.submit();
    assert.match(same.status(), /Nothing of yours is left to save/);
    await same.escape();
    assert.equal(same.closed.length, 1);
});

for (const arrived of [true, false]) {
    test("a lost answer to a save that " + (arrived ? "arrived" : "never arrived") + " hides no change, whoever made it", async () => {
        const lost = (count, perform) => {
            if (count > 1) return;
            if (arrived) perform();
            return { state: "indeterminate" };
        };
        const start = async () => {
            const page = await open({ answer: lost });
            await page.choose("Send Messages", "Deny");
            await page.submit();
            assert.match(page.status(), /Couldn’t confirm/);
            return page;
        };
        const again = await start();
        await again.submit();
        assert.equal(again.actions[0].requestId, again.actions[1].requestId);

        // Back to the old value: still unsaved, because the host may have the other one.
        const back = await start();
        await back.choose("Send Messages", "Default");
        await back.escape();
        assert.deepEqual(back.closed, []);
        await back.submit();
        assert.deepEqual(back.host.rules, []);
        assert.equal(back.actions.length, arrived ? 2 : 1);

        const more = await start();
        more.host.rules.push(rule("vip", [VIEW]));
        await more.choose("View Channels", "Deny");
        await more.submit();
        assert.equal(more.status(), "Saved.");
        assert.deepEqual(more.host.rules, [rule("vip", [VIEW]), rule("everyone", [], [VIEW, SEND])]);
        assert.ok(more.ui.button("VIP"));
        await more.escape();
        assert.equal(more.closed.length, 1);

        const reset = await start();
        await reset.press("Reset");
        assert.equal(reset.chosen("Send Messages"), arrived ? "Deny" : "Default (allowed)");
        assert.match(reset.status(), arrived ? /what the community has now/ : /were undone/);
    });
}

test("going back to the category names what gets lost, asks, and never drops an unseen rule", async () => {
    const page = await open({ channel: { synced: false }, rules: [rule("vip", [VIEW])] });
    await page.choose("Send Messages", "Deny");
    // Unsaved changes come first.
    await page.press("Use those of the category");
    assert.equal(page.ui.button("Use the category’s permissions"), undefined);
    await page.press("Reset");
    await page.press("Use those of the category");
    assert.match(page.text(), /The permissions set here for VIP will be lost\. Those of Top will apply\./);
    await page.press("Cancel");
    assert.deepEqual(page.actions, []);
    await page.press("Use those of the category");
    page.host.rules.push(rule(alice, [SEND], [], "member"));
    await page.press("Use the category’s permissions");
    assert.match(page.status(), /Someone else changed the permissions here first, so nothing was done/);
    await page.press("Use those of the category");
    assert.match(page.text(), /set here for VIP and Alice will be lost/);
    await page.press("Use the category’s permissions");
    assert.match(page.status(), /those of the category again/);
    assert.equal(page.chosen("Send Messages"), "Deny");
    assert.match(page.text(), /These are the permissions of the category Top/);
});

test("only members with both rights find the page, and a lost right keeps what was chosen", async () => {
    const without = await open({ can: { manageChannels: true, managePermissions: false } });
    assert.equal(without.ui.button("Permissions"), undefined);
    assert.match(without.text(), /Text channel help/);

    const page = await open({ answer: () => ({ state: "missing" }) });
    await page.choose("Send Messages", "Deny");
    await page.submit();
    assert.match(page.status(), /It is gone, or you can no longer see it/);
    assert.equal(page.chosen("Send Messages"), "Deny");
    assert.equal(page.box("Send Messages").props.disabled, true);
    await page.escape();
    assert.equal(page.closed.length, 1);
});

test("a voice channel and a category offer what they can use", async () => {
    const names = page => page.ui.all(({ type }) => type === "legend").map(node => page.ui.text(node));
    assert.deepEqual(names(await open({ channel: { type: "voice" } })), ["View Channels", "Connect", "Speak", "Video", "Create Events", "Manage Events"]);
    assert.deepEqual(names(await open({ channel: { type: "stage" } })), ["View Channels", "Connect", "Request to Speak", "Mute Members"]);
    assert.deepEqual(names(await open({ channel: { type: "category", parent: null, synced: false } })),
        ["View Channels", "Send Messages", "Send Messages in Threads", "Create Public Threads", "Create Private Threads", "Embed Links", "Attach Files", "Read Message History", "Add Reactions", "Mention @everyone and All Roles", "Create Polls", "Manage Messages", "Manage Threads", "Pin Messages", "Manage Webhooks", "Bypass Slowmode", "Connect", "Speak", "Video", "Request to Speak", "Mute Members", "Create Events", "Manage Events"]);
    // Forums have no messages that this permission lets somebody delete.
    assert.deepEqual(names(await open({ channel: { type: "forum" } })),
        ["View Channels", "Send Messages", "Read Message History", "Bypass Slowmode"]);
    // Announcement channels have public threads only.
    const announcement = names(await open({ channel: { type: "announcement" } }));
    assert.equal(announcement.includes("Create Public Threads"), true);
    assert.equal(announcement.includes("Create Private Threads"), false);
});

test("Manage Messages says everything it allows, wherever it counts", async () => {
    for (const channel of [{ type: "text" }, { type: "announcement" }, { type: "category", parent: null, synced: false }]) {
        const page = await open({ channel });
        assert.match(page.ui.text(page.box("Manage Messages")), /Delete messages by other members.*announcement channels/);
    }
    // A rule that lets a role delete messages is not something unknown.
    const page = await open({ rules: [rule("vip", [1n << 13n])] });
    await page.press("VIP");
    assert.equal(page.chosen("Manage Messages"), "Allow");
    assert.doesNotMatch(page.text(), /does not use yet/);
});
