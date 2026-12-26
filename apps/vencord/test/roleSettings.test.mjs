import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { hasPermission, mergeRoles, parseRoleCatalog, rolePermissions, sameRoles, serializeRoles, withPermission } = await import("../plugin/roleCatalog.ts");
const { createRoles } = await import("../plugin/membershipRoles.ts");
const { ForbiddenResponse, InvalidResponse, NonceConflict, UnauthorizedResponse } = await import("../plugin/chat.ts");
const { RateLimitedResponse } = await import("../plugin/rateLimit.ts");
hooks.deregister();
const { createRuntime } = await import("./componentRuntime.mjs");

const owner = "m_" + "A".repeat(43), bob = "m_" + "B".repeat(42) + "A", carol = "m_" + "C".repeat(42) + "A";
const role = (id, position, more) => ({ id, name: id, position, color: null, hoist: false, permissions: "0", ...more });
const everyone = role("everyone", 0, { name: "@everyone", permissions: "68608" });
const deny = id => ({ type: "role", id, generation: null, allow: "0", deny: "1024" });
const personal = { type: "member", id: bob, generation: 3, allow: "2048", deny: "0" };
const host = () => ({
    revision: 7, effectivePermissions: [],
    // A stored bit without a switch here, and one above JavaScript's safe integers.
    roles: [everyone, role("mods", 2, { color: "#ff0000", hoist: true, permissions: String((1n << 63n) | (1n << 40n)) }), role("news", 1)],
    assignments: [{ member: owner, generation: 1, roleIds: ["mods"] }, { member: bob, generation: 3, roleIds: ["mods", "news"] }],
    channels: [
        { id: "general", name: "general", overwrites: [deny("everyone")] },
        { id: "staff", name: "staff", overwrites: [deny("news"), personal] },
        { id: "quiet", name: "quiet", overwrites: [] }
    ]
});

test("roles run from the highest to everyone, and unknown permission bits survive an edit", () => {
    const { snapshot } = parseRoleCatalog(host());
    assert.deepEqual(snapshot.roles.map(item => item.id), ["mods", "news", "everyone"]);
    const { permissions } = snapshot.roles[0];
    assert.ok(hasPermission(permissions, 40n) && !hasPermission(permissions, 1n));
    const kicks = withPermission(permissions, 1n, true);
    assert.equal(BigInt(kicks), (1n << 63n) | (1n << 40n) | 2n);
    assert.equal(withPermission(kicks, 1n, false), permissions);
    assert.equal(withPermission(permissions, 1n, false), permissions);
    // Discord's numbers. A wrong one would grant something else.
    assert.deepEqual(Object.fromEntries(rolePermissions.map(({ name, bit }) => [name, Number(bit)])), {
        "View Channels": 10, "Send Messages": 11, "Read Message History": 16, "Bypass Slowmode": 52, Connect: 20, Speak: 21,
        "Time Out Members": 40, "Kick Members": 1, Administrator: 3
    });
    // The host refuses Administrator in an override, and the other two act on people.
    assert.deepEqual(rolePermissions.filter(item => !item.channel).map(item => item.name), ["Time Out Members", "Kick Members", "Administrator"]);
});

test("the order of the list becomes the rank, and a deleted role leaves no override behind", () => {
    const catalog = parseRoleCatalog(host());
    const [mods, , all] = catalog.snapshot.roles;
    const helper = { ...mods, id: "helper", name: " Helper ", permissions: "0" };
    const body = serializeRoles(catalog, {
        roles: [helper, mods, all],
        assignments: [{ member: bob, generation: 3, roleIds: ["helper"] }, { member: carol, generation: 5, roleIds: [] }]
    }, owner);
    assert.equal(body.revision, 7);
    assert.deepEqual(body.roles.map(({ id, name, position }) => [id, name, position]), [["helper", "Helper", 2], ["mods", "mods", 1], ["everyone", "@everyone", 0]]);
    // The owner's entry stays, because the host refuses to drop it. Carol needs none.
    assert.deepEqual(body.assignments, [{ member: bob, generation: 3, roleIds: ["helper"] }, { member: owner, generation: 1, roleIds: [] }]);
    // Only the channel that named the deleted role changes, and it keeps the rest.
    assert.deepEqual(body.channels, [{ id: "staff", overwrites: [personal] }]);

    // Without a deletion the request must still name one channel, unchanged.
    assert.deepEqual(serializeRoles(catalog, catalog.snapshot, owner).channels, [{ id: "general", overwrites: [deny("everyone")] }]);
});

test("a malformed catalog or edit is refused", () => {
    const change = (key, value) => ({ ...host(), [key]: value });
    for (const [label, doc] of Object.entries({
        "nothing": null, "a negative revision": change("revision", -1), "no everyone role": change("roles", [role("mods", 1)]),
        "two roles in one place": change("roles", [everyone, role("a", 1), role("b", 1)]),
        "the same role twice": change("roles", [everyone, role("a", 1), role("a", 2)]),
        "a number as permissions": change("roles", [{ ...everyone, permissions: 8 }]),
        "65 bits": change("roles", [{ ...everyone, permissions: String(1n << 64n) }]),
        "an unknown role": change("assignments", [{ member: bob, generation: 3, roleIds: ["gone"] }]),
        "everyone as an assignment": change("assignments", [{ member: bob, generation: 3, roleIds: ["everyone"] }]),
        "no generation": change("assignments", [{ member: bob, roleIds: [] }]), "no channels": change("channels", []),
        "a member override without a generation": change("channels", [{ id: "x", overwrites: [{ ...personal, generation: null }] }])
    })) assert.throws(() => parseRoleCatalog(doc), Error, label);

    const catalog = parseRoleCatalog(host());
    const { roles, assignments } = catalog.snapshot;
    for (const [label, edits] of Object.entries({
        "nothing": undefined, "everyone not last": { roles: roles.toReversed(), assignments }, "no name": { roles: [{ ...roles[0], name: " " }, ...roles.slice(1)], assignments },
        "a long name": { roles: [{ ...roles[0], name: "x".repeat(101) }, ...roles.slice(1)], assignments },
        "a hidden direction change": { roles: [{ ...roles[0], name: "a\u202eb" }, ...roles.slice(1)], assignments },
        "a deleted role still assigned": { roles: roles.slice(1), assignments }, "a repeated member": { roles, assignments: [assignments[1], assignments[1]] },
        "too many roles": { roles: [...Array.from({ length: 250 }, (_, n) => ({ ...roles[0], id: "r" + n })), roles[2]], assignments: [] }
    })) assert.throws(() => serializeRoles(catalog, edits, owner), Error, label);
});

function session(reply) {
    const requests = [], stops = [];
    const roles = createRoles({
        id: "retro", origin: "https://intercord.test", base: "/v1/communities/retro",
        status: () => ({ state: stops.length ? "disconnected" : "active" }), stop: reason => stops.push(reason),
        currentMember: member => member === owner,
        send: async request => {
            requests.push(request);
            return reply(request);
        }
    });
    return { ...roles, requests, stops };
}
const fail = error => () => { throw error; };

test("a save is checked against the current roles, and every answer has one meaning", async () => {
    const { snapshot } = parseRoleCatalog(host());
    const edits = { roles: snapshot.roles, assignments: snapshot.assignments };
    const good = session(({ method }) => method === "GET" ? host() : { revision: 8 });
    assert.deepEqual(await good.ownerRoles(owner), snapshot);
    assert.deepEqual(await good.replaceRoles(owner, 7, edits), { state: "saved", revision: 8 });
    assert.deepEqual(good.requests.map(item => [item.method, item.path]),
        [["GET", "/v1/communities/retro/roles"], ["GET", "/v1/communities/retro/roles"], ["PUT", "/v1/communities/retro/roles"]]);
    assert.deepEqual(Object.keys(good.requests[2].body), ["revision", "roles", "assignments", "channels"]);

    // None of these reach the host as a change.
    assert.deepEqual(await good.replaceRoles(owner, 6, edits), { state: "conflict" });
    assert.deepEqual(await good.replaceRoles(owner, 7, { ...edits, roles: [] }), { state: "invalid" });
    assert.deepEqual(await good.replaceRoles(bob, 7, edits), { state: "unauthorized" });
    const first = good.replaceRoles(owner, 7, edits);
    assert.deepEqual(await good.replaceRoles(owner, 7, edits), { state: "indeterminate" });
    assert.equal((await first).state, "saved");
    assert.equal(good.requests.filter(item => item.method === "PUT").length, 2);

    for (const [answer, before, after, ended] of [
        [fail(new ForbiddenResponse()), "denied", "denied", 0], [fail(new NonceConflict()), "conflict", "conflict", 0],
        [fail(new InvalidResponse()), "invalid", "invalid", 0], [fail(new Error("offline")), "unavailable", "indeterminate", 0],
        [fail(new RateLimitedResponse({ retryAfterMs: 1000, reason: "burst" })), "unavailable", "unavailable", 0],
        [() => ({ revision: 9 }), "unavailable", "indeterminate", 0], [fail(new UnauthorizedResponse()), "unauthorized", "unauthorized", 1]
    ]) {
        const reading = session(answer);
        assert.deepEqual(await reading.replaceRoles(owner, 7, edits), { state: before });
        assert.equal(reading.requests.length, 1);
        assert.equal(reading.stops.length, ended);
        const writing = session(request => request.method === "GET" ? host() : answer());
        assert.deepEqual(await writing.replaceRoles(owner, 7, edits), { state: after });
        assert.equal(writing.stops.length, ended);
    }
    assert.equal(await session(fail(new ForbiddenResponse())).ownerRoles(owner), undefined);
});

test("edits are put on top of what someone else saved, without undoing it", () => {
    const { snapshot: before } = parseRoleCatalog(host());
    const [mods, news, all] = before.roles;
    const alter = (list, id, change) => list.map(item => item.id === id ? { ...item, ...change } : item);
    const helper = { ...news, id: "helper", name: "Helper" };

    // I rename Mods, let them kick, add Helper and give it to Bob. Meanwhile
    // someone else recolors Mods, lets them speak and takes News from Bob.
    const mine = {
        roles: [{ ...mods, name: "Guards", permissions: withPermission(mods.permissions, 1n, true) }, helper, news, all],
        assignments: [before.assignments[0], { member: bob, generation: 3, roleIds: ["mods", "news", "helper"] }]
    };
    const theirs = {
        roles: alter(before.roles, "mods", { color: "#123456", permissions: withPermission(mods.permissions, 21n, true) }),
        assignments: [before.assignments[0], { member: bob, generation: 3, roleIds: ["mods"] }, { member: carol, generation: 5, roleIds: ["news"] }]
    };
    const merged = mergeRoles(before, mine, theirs);
    assert.deepEqual(merged.roles.map(item => item.id), ["mods", "helper", "news", "everyone"]);
    assert.deepEqual([merged.roles[0].name, merged.roles[0].color], ["Guards", "#123456"]);
    for (const bit of [1n, 21n, 40n, 63n]) assert.ok(hasPermission(merged.roles[0].permissions, bit), "bit " + bit);
    assert.deepEqual(merged.assignments.find(item => item.member === bob).roleIds, ["mods", "helper"]);
    assert.deepEqual(merged.assignments.find(item => item.member === carol).roleIds, ["news"]);

    // Nothing of mine is left if the lost save did arrive after all.
    assert.ok(sameRoles(mergeRoles(before, mine, mine), mine));
    assert.ok(sameRoles(mergeRoles(before, before, theirs), theirs));

    // A role that someone else deleted stays deleted, also for its members. One
    // that I deleted stays deleted, although someone else changed it.
    assert.deepEqual(mergeRoles(before, mine, { roles: [news, all], assignments: [] }).roles.map(item => item.id), ["news", "helper", "everyone"]);
    const without = { roles: [news, all], assignments: [{ member: bob, generation: 3, roleIds: ["news"] }] };
    const gone = mergeRoles(before, without, theirs);
    assert.deepEqual(gone.roles.map(item => item.id), ["news", "everyone"]);
    assert.ok(!JSON.stringify(gone.assignments).includes("mods"));

    // Someone else's new order wins over mine. Mine holds if the order is unchanged.
    const swapped = { ...before, roles: [news, mods, all] };
    assert.deepEqual(mergeRoles(before, swapped, theirs).roles.map(item => item.id), ["news", "mods", "everyone"]);
    assert.deepEqual(mergeRoles(before, mine, { ...theirs, roles: [helper, ...swapped.roles].map(item => item === helper ? { ...helper, id: "other" } : item) })
        .roles.map(item => item.id), ["other", "news", "mods", "helper", "everyone"]);

    // Bob left and joined again. What I gave him belonged to his old membership.
    const rejoined = { ...before, assignments: [before.assignments[0], { member: bob, generation: 5, roleIds: ["news"] }] };
    assert.deepEqual(mergeRoles(before, mine, rejoined).assignments.find(item => item.member === bob), { member: bob, generation: 5, roleIds: ["news"] });
});

const people = [
    { id: owner, name: "Owner", generation: 1 }, { id: bob, name: "Bob", generation: 3 },
    { id: carol, name: "Carol", generation: 5 }, { id: "m_old", name: "Unknown" }
];

// `results.answers` are the saves in turn, `results.catalog` the roles that are read.
function open(results) {
    const ui = createRuntime(), saves = [], reports = [];
    const guard = { held: 0, ended: false, report: (dirty, busy) => reports.push([dirty, busy]), release: () => {} };
    const { RoleSettings } = ui.load("RoleSettings.tsx", "RoleSettings", { FormSwitch: "switch", TextInput: "input" });
    results.catalog ??= () => parseRoleCatalog(host()).snapshot;
    ui.render(RoleSettings, {
        server: { members: people }, guard, onSaved: () => saves.push("refresh"),
        session: {
            ownerRoles: async () => results.catalog(),
            async replaceRoles(revision, edits) {
                saves.push([revision, structuredClone(edits)]);
                await results.during?.();
                const state = results.answers.shift();
                return { state, ...state === "saved" && { revision: revision + 1 } };
            }
        }
    });
    const press = async label => {
        const button = ui.button(label);
        assert.ok(button && !button.props.disabled, "cannot press " + label);
        assert.equal(button.props.type, "button", label + " must not submit the form");
        button.props.onClick();
        await ui.settle();
    };
    const save = async () => {
        assert.ok(!ui.button("Save changes").props.disabled);
        ui.all(({ type }) => type === "form")[0].props.onSubmit({ preventDefault() {} });
        await ui.settle();
    };
    const toggle = title => ui.all(({ type, props }) => type === "switch" && props.title === title)[0];
    const member = name => ui.all(({ type }) => type === "label").filter(item => ui.text(item).trim() === name)
        .flatMap(item => ui.all(({ type }) => type === "input", item))[0];
    return { ui, saves, press, save, toggle, member, dirty: () => reports.at(-1)[0], results };
}

test("the owner creates, orders, colors and assigns a role, and saves once", async () => {
    const { ui, saves, press, save, toggle, member, dirty } = open({ answers: ["saved"] });
    await ui.settle();
    assert.equal(dirty(), false);
    assert.equal(ui.button("Save changes"), undefined, "nothing to save yet");
    await press("Create role");
    assert.equal(dirty(), true, "the window must hold on to this");
    assert.ok(ui.button("Move down").props.disabled, "nothing goes below @everyone");
    const name = async value => {
        ui.find("Role name").props.onChange(value);
        await ui.settle();
    };
    for (const bad of ["  ", "a\u202eb", "x".repeat(101)]) {
        await name(bad);
        assert.ok(ui.button("Save changes").props.disabled, JSON.stringify(bad));
    }
    await name("Helpers");
    const paint = async value => {
        ui.all(({ type, props }) => type === "input" && props.type === "color")[0].props.onChange({ currentTarget: { value } });
        await ui.settle();
    };
    await paint("#000000");
    assert.ok(ui.button("No color").props.disabled, "black means no color, as in Discord");
    await paint("#00ff00");
    toggle("Kick Members").props.onChange(true);
    toggle("Show members separately").props.onChange(true);
    member("Carol").props.onChange({ currentTarget: { checked: true } });
    await ui.settle();
    assert.equal(member("Unknown").props.disabled, true, "nothing proves which membership this is");
    await press("Move up");
    await save();
    const [[revision, edits], refresh, more] = saves;
    assert.deepEqual([revision, refresh, more], [7, "refresh", undefined]);
    assert.deepEqual(edits.roles.map(item => item.name), ["mods", "Helpers", "news", "@everyone"]);
    const [, created] = edits.roles;
    assert.match(created.id, /^role-[0-9a-f-]{36}$/);
    assert.deepEqual([created.color, created.hoist, created.permissions], ["#00ff00", true, "2"]);
    assert.deepEqual(edits.assignments.at(-1), { member: carol, generation: 5, roleIds: [created.id] });
    assert.match(ui.text(), /Saved\./);
    assert.equal(dirty(), false);
});

test("deleting a role takes it from its members, and @everyone cannot be deleted or renamed", async () => {
    const { ui, saves, press, save, dirty } = open({ answers: ["saved"] });
    await ui.settle();
    await press("Delete role");
    assert.match(ui.text(), /mods is deleted when you save/);
    assert.equal(ui.button("Delete role"), undefined);
    assert.equal(ui.find("Role name"), undefined);
    await press("Reset");
    assert.equal(dirty(), false);
    ui.button("mods").props.onClick();
    await ui.settle();
    await press("Delete role");
    await save();
    assert.deepEqual(saves[0][1].assignments, [{ member: owner, generation: 1, roleIds: [] }, { member: bob, generation: 3, roleIds: ["news"] }]);
});

test("a refused or uncertain save keeps the edits and says what to do", async () => {
    for (const [state, text] of [["invalid", /community refused/], ["unavailable", /Nothing was saved/], ["indeterminate", /Save again to check/]]) {
        const { ui, saves, press, save, dirty } = open({ answers: [state, "saved"] });
        await ui.settle();
        await press("Create role");
        await save();
        assert.match(ui.text(), text, state);
        assert.ok(dirty() && !saves.includes("refresh"), state);
        await save();
        assert.deepEqual(saves[1], saves[0], "the same save again");
        assert.match(ui.text(), /Saved\./);
    }
    for (const [state, text] of [["denied", /no longer manage roles/], ["unauthorized", /session has ended/]]) {
        const { ui, press, save, dirty } = open({ answers: [state] });
        await ui.settle();
        await press("Create role");
        await save();
        assert.match(ui.text(), text);
        assert.equal(dirty(), false, "nothing holds the window open");
        assert.equal(ui.find("Role name").props.value, "new role", "it can still be copied");
        assert.ok(ui.find("Role name").props.disabled && ui.button("Create role").props.disabled);
    }
    const lost = open({ answers: [], catalog: () => { throw new Error("offline"); } });
    await lost.ui.settle();
    assert.match(lost.ui.text(), /Couldn’t load the roles/);
    lost.results.catalog = () => parseRoleCatalog(host()).snapshot;
    await lost.press("Try again");
    assert.ok(lost.ui.button("mods"));
});

test("an edit made while a save runs survives it", async () => {
    for (const answer of ["saved", "conflict"]) {
        const { ui, saves, press, save, dirty, results } = open({ answers: [answer, "saved"] });
        await ui.settle();
        await press("Create role");
        const release = Promise.withResolvers();
        results.during = () => release.promise;
        await save();
        ui.find("Role name").props.onChange("Late name");
        await ui.settle();
        results.during = undefined;
        const newer = host();
        newer.revision = 9;
        if (answer === "conflict") results.catalog = () => parseRoleCatalog(newer).snapshot;
        release.resolve();
        await ui.settle();
        assert.ok(dirty(), answer);
        await save();
        assert.equal(saves.at(-2)[0], answer === "saved" ? 8 : 9);
        assert.deepEqual(saves.at(-2)[1].roles.map(item => item.name), ["mods", "news", "Late name", "@everyone"]);
    }
});

test("after a lost answer, my own save is never taken for someone else's", async () => {
    // It did arrive, and I edited on.
    const arrived = open({ answers: ["indeterminate", "saved"] });
    await arrived.ui.settle();
    await arrived.press("Create role");
    await arrived.save();
    arrived.results.catalog = () => ({ ...structuredClone(arrived.saves[0][1]), revision: 8 });
    arrived.ui.find("Role name").props.onChange("Helpers");
    await arrived.ui.settle();
    await arrived.save();
    assert.equal(arrived.saves[1][0], 8);
    assert.match(arrived.ui.text(), /Saved\./);
    assert.ok(!/Someone else/.test(arrived.ui.text()));

    // Reset asks the host first, so it cannot show roles that are gone.
    const reset = open({ answers: ["indeterminate"] });
    await reset.ui.settle();
    await reset.press("Create role");
    await reset.save();
    reset.results.catalog = () => { throw new Error("offline"); };
    await reset.press("Reset");
    assert.match(reset.ui.text(), /changes are still here/);
    assert.ok(reset.dirty());
    reset.results.catalog = () => ({ ...structuredClone(reset.saves[0][1]), revision: 8 });
    await reset.press("Reset");
    assert.match(reset.ui.text(), /roles that the community has now/);
    assert.ok(reset.ui.button("new role") && !reset.dirty());
});

test("after a conflict the edits stay, on top of the newer roles", async () => {
    const { ui, saves, press, save, dirty, results } = open({ answers: ["conflict", "saved"] });
    await ui.settle();
    await press("Create role");
    const newer = host();
    newer.revision = 9;
    newer.roles[2].name = "Headlines";
    results.catalog = () => parseRoleCatalog(newer).snapshot;
    await save();
    assert.match(ui.text(), /Someone else changed roles or channels first/);
    assert.ok(dirty());
    await save();
    assert.equal(saves.at(-2)[0], 9);
    assert.deepEqual(saves.at(-2)[1].roles.map(item => item.name), ["mods", "Headlines", "new role", "@everyone"]);
});

test("a conflict with my own save that did arrive counts as saved", async () => {
    const { ui, saves, press, save, dirty, results } = open({ answers: ["indeterminate", "conflict"] });
    await ui.settle();
    await press("Create role");
    await save();
    results.catalog = () => ({ ...structuredClone(saves[0][1]), revision: 8 });
    await save();
    assert.match(ui.text(), /Saved\./);
    assert.equal(dirty(), false);
});
