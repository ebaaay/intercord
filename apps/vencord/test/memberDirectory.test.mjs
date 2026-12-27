import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { address, alice, aliceVisit, base, bob, fixture, id, native, origin } from "./desktopFixture.mjs";
import { alphabet, directoryHost, everyone, nothing, rights, text } from "./memberDirectoryHost.mjs";
import { createLoader } from "./pluginLoader.mjs";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { applyDirectory, projectDirectory, readMemberDirectory } = await import("../plugin/memberDirectory.ts");
const { createChat } = await import("../plugin/chat.ts");
hooks.deregister();

const person = (letter, more) => ({ id: "m_" + letter.repeat(43), roleIds: [], ...more });
const red = { id: "red", name: "Red", position: 1, color: "#ff0000", hoist: true };
const quiet = { id: "quiet", name: "Quiet", position: 3, color: null, hoist: false };
const blue = { id: "blue", name: "Blue", position: 2, color: "#0000ff", hoist: false };

function sample(options) {
    const host = directoryHost(options);
    host.members = [person("a"), person("b", { roleIds: ["quiet", "blue", "red"], discordId: "175928847299117063" })];
    host.head.owner = host.members[0].id;
    host.head.roles = [everyone, red, quiet, blue];
    host.latest = { general: "msg-7" };
    const calls = [];
    const read = held => readMemberDirectory(held, query => {
        calls.push(query);
        return host.answer(query ? query.slice("?known=".length) : undefined);
    });
    return { host, read, calls };
}

test("a member is grouped by the top hoisted role and coloured by the top role with a colour", async () => {
    const { read } = sample();
    const { directory } = await read();
    const [first, second] = directory.members;
    assert.deepEqual([first.role, first.roleId, first.color, first.roles], ["Members", "everyone", "", []]);
    assert.deepEqual([second.role, second.roleId, second.color], ["Red", "red", "#0000ff"]);
    assert.deepEqual(second.roles.map(role => role.id), ["quiet", "blue", "red"]);
    assert.equal(second.discordId, "175928847299117063");
    assert.equal(directory.ownerId, first.id);
    assert.equal(directory.channels[0].latestMessageId, "msg-7");
    // Nothing was sent, so nothing may look as if it had been.
    for (const key of ["permissions", "generation", "catalogRevision"]) assert.ok(!JSON.stringify(directory).includes(key));
});

test("only what changed is fetched, and an unchanged directory is kept as it is", async () => {
    const { host, read, calls } = sample();
    const { state } = await read();
    assert.deepEqual(calls, [""]);
    const same = await read(state);
    assert.equal(same.state, state);
    assert.equal(calls.length, 2);

    host.members = host.members.slice(0, 1);
    const left = await read(state);
    assert.deepEqual(left.directory.members.map(member => member.id[2]), ["a"]);
    assert.equal(left.state.head, state.head, "the head was not sent again");
    // The state from before is untouched, so a failed read can keep using it.
    assert.equal(projectDirectory(state).members.length, 2);

    host.head = { ...host.head, roles: [everyone, { ...red, color: "#00ff00" }] };
    const recoloured = await read(left.state);
    assert.equal(recoloured.directory.roles[0].color, "#00ff00");
    assert.equal(recoloured.state.members.get(26), left.state.members.get(26));
});

test("pages never show a mix of two versions, and a host that never finishes is given up", async () => {
    const { host } = sample({ pageSize: 1 });
    host.members = Array.from(alphabet.slice(0, 12), letter => person(letter));
    host.head.owner = host.members[0].id;
    let calls = 0;
    const { directory } = await readMemberDirectory(undefined, query => {
        // A role appears and is assigned between two pages.
        if (++calls === 4) {
            host.head = { ...host.head, roles: [everyone, red] };
            host.members[0] = { ...host.members[0], roleIds: ["red"] };
        }
        return host.answer(query ? query.slice(7) : undefined);
    });
    assert.equal(directory.members.length, 12);
    assert.equal(directory.members[0].role, "Red");
    assert.equal(calls, 13, "the changed page was fetched again");

    calls = 0;
    await assert.rejects(readMemberDirectory(undefined, query => {
        host.latest = { general: "msg-" + ++calls };
        host.members[11] = { ...host.members[11], generation: calls };
        host.members[10] = { ...host.members[10], generation: calls };
        return host.answer(query ? query.slice(7) : undefined);
    }), /never completes/);
    assert.equal(calls, 16);
});

test("rejects every malformed or repeated part", async () => {
    const { host, read } = sample();
    const good = host.answer();
    const { state } = await read();
    const none = { digests: Array(66).fill(nothing), latest: new Map(), members: new Map() };
    const [first, second] = good.buckets;
    const forum = {
        id: "help", name: "Help", type: "forum", categoryId: null, topic: null, slowmode: 0, canPost: true, canModerate: false,
        forum: { guidelines: "Be kind.", tags: [{ id: "bug", name: "Bug", required: false, restricted: false }] }
    };
    const head = change => ({ ...good, head: { ...good.head, ...change } });
    const channel = change => head({ channels: [{ ...text("general"), ...change }] });
    const member = change => ({ ...good, buckets: [{ ...first, members: [{ ...first.members[0], ...change }] }, second] });
    const { canSend: _canSend, ...silent } = text("general");
    const cases = {
        "not an object": null, "a list": [], "another version": { ...good, version: 2 },
        "nothing held": { version: 1, unchanged: true }, "a short digest list": { ...good, digests: good.digests.slice(1) },
        "no head": { ...good, head: undefined }, "a missing section": (({ latest: _latest, ...rest }) => rest)(good),
        "no progress": { ...good, digests: nothing.repeat(65) + "b".repeat(16), head: undefined },
        "a group twice": { ...good, buckets: [first, first] }, "an empty group": { ...good, buckets: [{ ...first, members: [] }] },
        "a group nobody announced": { ...good, buckets: [{ index: 0, members: [person("A")] }] },
        "a member in the wrong group": { ...good, buckets: [{ ...first, members: [person("c")] }] },
        "a member twice": { ...good, buckets: [{ ...first, members: [first.members[0], first.members[0]] }] },
        "a guest": member({ id: "guest" }), "a zero Discord ID": member({ discordId: "0" }), "a null Discord ID": member({ discordId: null }),
        "a role twice": member({ roleIds: ["red", "red"] }), "a generation of zero": member({ generation: 0 }),
        "no everyone role": head({ roles: [red] }), "two roles in one place": head({ roles: [everyone, red, { ...blue, position: 1 }] }),
        "a bad colour": head({ roles: [everyone, { ...red, color: "red" }] }),
        "text direction characters": head({ roles: [everyone, { ...red, name: "a\u202eb" }] }),
        "a role manager without permissions": head({ can: { ...rights, manageRoles: true }, revision: 3 }),
        "a manager without a revision": head({ can: { ...rights, manageChannels: true } }),
        "a missing right": head({ can: { manageRoles: false } }), "a missing category": channel({ categoryId: "hidden" }),
        "a missing right to send": head({ channels: [silent] }),
        "a right that is not a boolean": head({ can: { ...rights, kick: "yes" } }), "a repeated channel": head({ channels: [text("general"), text("general")] }),
        "a forum without settings": head({ channels: [{ ...forum, forum: undefined }] }),
        "a bad latest message": { ...good, latest: { general: "7" } }
    };
    for (const [label, value] of Object.entries(cases)) assert.throws(() => applyDirectory(none, value), Error, label);
    assert.throws(() => applyDirectory(state, good), /answer|sections|repeated/, "held sections must not come again");
    assert.equal(applyDirectory(none, head({ channels: [forum] })).complete, true);

    // These parts are valid alone. The directory as a whole is not.
    for (const change of [{ owner: person("z").id }, { roles: [everyone, red] }]) {
        assert.throws(() => projectDirectory(applyDirectory(none, head(change)).state), /owner|assignment/);
    }
    assert.throws(() => projectDirectory(applyDirectory(none, member({ discordId: second.members[0].discordId })).state), /duplicate/);
});

test("black is no color, so the next colored role decides", async () => {
    const { host, read } = sample();
    host.head.roles = [everyone, red, quiet, { ...blue, color: "#000000" }];
    assert.equal((await read()).directory.members[1].color, "#ff0000");
    host.head.roles = [everyone, { ...red, color: "#000000" }, quiet, { ...blue, color: null }];
    assert.equal((await read()).directory.members[1].color, "", "the theme decides");
});

test("two forum tags that only the host tells apart do not hide the directory", async () => {
    const { host, read } = sample();
    const tag = (id, name) => ({ id, name, required: false, restricted: false });
    const forum = tags => ({
        id: "help", name: "Help", type: "forum", categoryId: null, topic: null, slowmode: 0, canPost: true, canModerate: false,
        forum: { guidelines: "Be kind.", tags }
    });
    host.head.channels = [text("general"), forum([tag("one", "Bug"), tag("two", "Bug\ufeff")])];
    assert.equal((await read()).directory.channels[1].forum.tags.length, 2);
    host.head = { ...host.head, channels: [forum([tag("one", "Bug"), tag("two", " bug ")])] };
    await assert.rejects(read(), /Duplicate forum tag/);
});

test("a read that runs out of time goes on where it stopped", async () => {
    const host = directoryHost({ pageSize: 1 });
    host.members = [alice, bob, ...Array.from("cdef", letter => "m_" + letter.repeat(43))].map(id => ({ id, roleIds: [] }));
    host.head = { ...host.head, owner: bob };
    const queries = [];
    let budget;
    const chat = createChat(domain => ({
        canSend: true,
        member: { domain, origin: "https://" + domain, id: "same", memberId: alice, trusts: () => true, current: () => true, invalidate: () => assert.fail("signed out") },
        async request(_hostname, path) {
            if (path === "/.well-known/communities") return { version: 1, origin: "https://" + domain, default: "main", communities: { main: "same" } };
            if (path === "/v1/communities/same") {
                return { id: "same", name: "Same", membership: { version: 1, direct: true }, historyPagination: { version: 1 }, memberDirectory: { version: 1 } };
            }
            if (budget-- === 0) throw new Error("too slow");
            const known = new URL(path, "https://" + domain).searchParams.get("known") ?? undefined;
            queries.push(known);
            return host.answer(known);
        }
    }));
    let tries = 0;
    const load = async () => {
        budget = 2;
        tries++;
        return chat.community("one.example");
    };
    await assert.rejects(load(), /too slow/);
    await assert.rejects(load(), /too slow/);
    const { members } = await load();
    assert.equal(members.length, 6);
    assert.equal(tries, 3);
    assert.equal(queries.filter(known => known === undefined).length, 1, "nothing is fetched twice");
    // Only a complete directory is shown, and the next read starts from it.
    budget = 1;
    assert.equal((await chat.community("one.example")).members.length, 6);
});

test("nothing held or unfinished is used after the community's identity changed", async () => {
    const host = directoryHost({ pageSize: 1 });
    host.members = [alice, bob, "m_" + "c".repeat(43)].map(id => ({ id, roleIds: [] }));
    host.head = { ...host.head, owner: bob };
    const queries = [];
    let budget = Infinity, metadata;
    const described = more => ({
        id: "same", name: "Same", membership: { version: 1, direct: true }, historyPagination: { version: 1 }, memberDirectory: { version: 1 }, ...more
    });
    const chat = createChat(domain => ({
        canSend: true,
        member: { domain, origin: "https://" + domain, id: "same", memberId: alice, trusts: () => true, current: () => true, invalidate: () => assert.fail("signed out") },
        async request(_hostname, path) {
            if (path === "/.well-known/communities") return { version: 1, origin: "https://" + domain, default: "main", communities: { main: "same" } };
            if (path === "/v1/communities/same") return metadata();
            const known = new URL(path, "https://" + domain).searchParams.get("known");
            queries.push(known);
            if (budget-- === 0) throw new Error("too slow");
            return host.answer(known ?? undefined);
        }
    }));
    const load = () => chat.community("one.example");
    const attachments = { messageAttachments: { version: 1 } };

    // Some pages arrived, then the host changed.
    metadata = () => described();
    budget = 1;
    await assert.rejects(load(), /too slow/);
    assert.deepEqual(queries.splice(0).map(known => known === null), [true, false]);
    metadata = () => described(attachments);
    budget = Infinity;
    assert.equal((await load()).members.length, 3);
    assert.equal(queries.splice(0)[0], null, "the pages from before are not used");

    // A read that began before the change learns of it only after a newer read.
    const late = Promise.withResolvers();
    metadata = () => late.promise;
    const older = load();
    await setImmediate();
    metadata = () => described(attachments);
    await load();
    assert.notEqual(queries.splice(0)[0], null, "the same community is not read again");
    late.resolve(described());
    // Its own answer describes the older community, so it is not shown.
    await assert.rejects(older, /Unverified member directory/);
    assert.equal(queries[0], null, "what the newer read holds is not used either");
});

test("a guest never asks for the member directory", async () => {
    const paths = [];
    const chat = createChat(domain => ({
        canSend: false,
        async request(_hostname, path) {
            paths.push(path);
            if (path === "/.well-known/communities") return { version: 1, origin: "https://" + domain, default: "main", communities: { main: "same" } };
            return { id: "same", name: "Same", membership: { version: 1, direct: true }, historyPagination: { version: 1 }, memberDirectory: { version: 1 } };
        }
    }));
    await assert.rejects(chat.community("one.example"), /Membership required/);
    assert.deepEqual(paths, ["/.well-known/communities", "/v1/communities/same"]);
});

test("a finished read leaves nothing unfinished, and a member keeps the generation", async () => {
    const host = directoryHost({ pageSize: 1 });
    host.members = [person("a", { generation: 4 }), person("b")];
    host.head = { ...host.head, owner: host.members[0].id };
    const kept = [];
    const { directory } = await readMemberDirectory(undefined, query => host.answer(query ? query.slice(7) : undefined), state => kept.push(state));
    assert.deepEqual(kept.map(state => state !== undefined), [true, false]);
    assert.deepEqual(directory.members.map(member => member.generation), [4, undefined]);
});

test("spaces around a name do not count towards its limit", async () => {
    const { host, read } = sample();
    const pad = " ".repeat(9000), longest = "\u{1F7E9}".repeat(100);
    host.head.roles = [everyone, { ...red, name: longest + pad }, quiet, blue];
    host.head.channels = [{ ...text("general"), name: pad + longest, topic: pad + "x".repeat(1024) }];
    const { directory } = await read();
    assert.deepEqual([directory.members[1].role, directory.channels[0].name, directory.channels[0].topic.length], [longest, longest, 1024]);
    host.head = { ...host.head, channels: [{ ...text("general"), name: longest + "x" }] };
    await assert.rejects(read(), /text/);
});

test("what a newer host adds is ignored and never shown, granted or stored", async () => {
    const { host, read } = sample();
    const forum = {
        id: "help", name: "Help", type: "forum", categoryId: null, topic: null, slowmode: 0, canPost: true, canModerate: false,
        forum: { guidelines: "Be kind.", tags: [{ id: "bug", name: "Bug", required: false, restricted: false }] }
    };
    host.head.channels = [{ id: "games", name: "Games", type: "category" }, text("general", "games"), forum];
    const plain = (await read()).directory;
    const extra = { future: "leak" };
    const add = value => Array.isArray(value) ? value.map(add) : value && typeof value === "object"
        ? { ...Object.fromEntries(Object.entries(value).map(([key, item]) => [key, add(item)])), ...extra } : value;
    host.head = add(host.head);
    // These fields are known, but this member has no right that comes with them.
    host.head.revision = 9;
    host.head.roles[0].permissions = "8";
    host.head.channels.push({ id: "stage", name: "Stage", type: "stage", categoryId: "games", ...extra });
    host.members = add(host.members);
    const { directory, state } = await readMemberDirectory(undefined, query => ({ ...host.answer(query ? query.slice(7) : undefined), ...extra }));
    assert.deepEqual(directory, plain);
    assert.ok(!JSON.stringify([directory, state.head, [...state.members]]).includes("leak"));
    assert.equal((await readMemberDirectory(state, () => ({ version: 1, unchanged: true, ...extra }))).state, state);
});

test("a channel in a group of an unknown kind is shown without a group", async () => {
    const { host, read } = sample();
    host.head.channels = [text("general"), { id: "stages", type: "stage-group", name: 7 }, text("lounge", "stages")];
    const { directory } = await read();
    assert.deepEqual(directory.channels.map(({ id: channel, category, categoryId }) => [channel, category, categoryId]),
        [["general", "Text channels", undefined], ["lounge", "Text channels", undefined]]);
    assert.deepEqual(directory.categories, []);
    // A group that is not there at all, or is a channel, is still a mistake.
    for (const group of ["gone", "general"]) {
        host.head = { ...host.head, channels: [text("general"), text("lounge", group)] };
        await assert.rejects(read(), /category/);
    }
});

test("a full community can swap members between two pages, and one member too many is refused", async () => {
    const { host, read } = sample({ pageSize: 4 });
    const crowd = (letter, count) => Array.from({ length: count }, (_, n) => person("a", { id: "m_" + letter + String(n).padStart(42, "0") }));
    const sizes = Array.from(alphabet, letter => [letter, 78]);
    const fill = () => { host.members = sizes.flatMap(([letter, count]) => crowd(letter, count)); };
    fill();
    host.head.owner = host.members[0].id;
    const { state, directory } = await read();
    assert.equal(directory.members.length, 4992);
    // The first group grows and arrives long before the last one shrinks.
    sizes[0][1] += 40;
    for (const size of sizes.slice(1, 60)) size[1] += 1;
    sizes[63][1] = 0;
    sizes[62][1] -= 21;
    fill();
    const { directory: next } = await read(state);
    assert.equal(next.members.length, 4992);
    sizes[62][1] += 9;
    fill();
    await assert.rejects(read(state), /too many members/);
});

test("a role whose name looks empty shows its ID instead of hiding the community", async () => {
    const { host, read } = sample();
    host.head.roles = [everyone, { ...red, name: "\ufeff" }, quiet, blue];
    assert.equal((await read()).directory.members[1].role, "red");
});

async function enter(t, options, prepare) {
    options.historyPagination = true;
    const state = fixture(t, options);
    prepare(state);
    const event = { sender: new EventEmitter() };
    t.after(() => event.sender.emit("destroyed"));
    async function settle(expected) {
        for (let i = 0; i < 40; i++) {
            await setImmediate();
            const current = await native.status(event, aliceVisit);
            if (current.state !== "pending") return assert.equal(current.state, expected);
        }
        assert.fail("Still waiting for membership");
    }
    await native.observe(event, aliceVisit, "101", address);
    await native.signIn(event, aliceVisit, origin, id);
    await settle("inactive");
    await native.join(event, aliceVisit, origin, id);
    await settle("active");
    return { ...state, event, directory: () => native.community(event, address, aliceVisit), status: () => native.status(event, aliceVisit) };
}

function serving(host) {
    return ({ path }) => [200, host.answer(new URL(path, origin).searchParams.get("known") ?? undefined)];
}

test("a signed-in member reads, updates and loses the directory over the native bridge", async t => {
    const host = directoryHost();
    host.members = [{ id: alice, roleIds: [] }, { id: bob, roleIds: ["red"] }];
    host.head = { ...host.head, owner: bob, roles: [everyone, red] };
    const options = { directory: serving(host) };
    const { directory, status, requests } = await enter(t, options, ({ metadata }) => { metadata.memberDirectory = { version: 1 }; });
    const seen = await directory();
    assert.equal(seen.memberId, alice);
    assert.deepEqual(seen.members.map(member => member.role).sort(), ["Members", "Red"]);
    assert.ok(!requests.some(request => request.path === base + "/channels"), "the older directory is not read as well");
    assert.ok(requests.filter(request => request.path.startsWith(base + "/directory")).every(request => request.auth));

    host.members = host.members.slice(0, 1).concat({ id: bob, roleIds: [] });
    assert.deepEqual((await directory()).members.map(member => member.role), ["Members", "Members"]);
    assert.match(requests.at(-1).path, /\/directory\?known=[A-Za-z0-9_-]{1056}$/);

    // A malformed answer keeps the session and the last good directory.
    options.directory = () => [200, { version: 1 }];
    await assert.rejects(directory(), /Invalid member directory/);
    assert.equal((await status()).state, "active");
    // It must not make the client try the older route either.
    options.directory = () => [503, {}];
    await assert.rejects(directory(), /Member request failed/);
    assert.ok(!requests.some(request => request.path === base + "/channels"));
    options.directory = serving(host);
    assert.equal((await directory()).members.length, 2);

    // A directory without the viewer means that the membership is gone.
    host.members = [{ id: bob, roleIds: [] }];
    await assert.rejects(directory(), /Invalid member directory/);
    assert.equal((await status()).state, "disconnected");
});

for (const [label, metadata] of [
    ["an older host", {}], ["a newer version", { memberDirectory: { version: 2 } }],
    ["an unknown form", { memberDirectory: { version: 1, extra: true } }]
]) {
    test(label + " serves the older directory, and the session stays", async t => {
        const { directory, status, requests } = await enter(t, { directory: () => assert.fail("not advertised") },
            state => Object.assign(state.metadata, metadata));
        const seen = await directory();
        assert.deepEqual(seen.members.map(member => member.role), ["Members"]);
        assert.ok(!("categories" in seen));
        assert.equal((await status()).state, "active");
        assert.ok(requests.some(request => request.path === base + "/channels"));
    });
}

test("two hosts with the same IDs keep separate directories", async () => {
    const hosts = Object.fromEntries(["one.example", "two.example"].map(domain => {
        const host = directoryHost({ scope: domain });
        host.members = [{ id: alice, roleIds: ["red"] }, { id: bob, roleIds: [] }];
        host.head = { ...host.head, owner: bob, roles: [everyone, { ...red, color: domain === "one.example" ? "#111111" : "#222222" }] };
        return [domain, host];
    }));
    const queries = [];
    const chat = createChat(domain => ({
        canSend: true,
        member: { domain, origin: "https://" + domain, id: "same", memberId: alice, trusts: () => true, current: () => true, invalidate: () => assert.fail("signed out") },
        async request(hostname, path) {
            assert.equal(hostname, domain);
            if (path === "/.well-known/communities") {
                return { version: 1, origin: "https://" + domain, default: "main", communities: { main: "same" } };
            }
            if (path === "/v1/communities/same") {
                return {
                    id: "same", name: "Same", membership: { version: 1, direct: true }, historyPagination: { version: 1 },
                    memberDirectory: { version: 1 }
                };
            }
            const { pathname, searchParams } = new URL(path, "https://" + domain);
            assert.equal(pathname, "/v1/communities/same/directory");
            queries.push([domain, searchParams.get("known")]);
            return hosts[domain].answer(searchParams.get("known") ?? undefined);
        }
    }));
    const colour = async domain => (await chat.community(domain)).members.find(member => member.id === alice).color;
    assert.deepEqual([await colour("one.example"), await colour("two.example")], ["#111111", "#222222"]);
    hosts["one.example"].members = [{ id: alice, roleIds: [] }, { id: bob, roleIds: [] }];
    assert.deepEqual([await colour("one.example"), await colour("two.example")], ["", "#222222"]);
    // Each host only ever received digests that it sent itself.
    assert.deepEqual(queries.map(([domain, known]) => [domain, known === null]),
        [["one.example", true], ["two.example", true], ["one.example", false], ["two.example", false]]);
    assert.notEqual(queries[2][1], queries[3][1]);
});

const stub = () => {};
const React = { createElement: (type, props, ...children) => ({ type, ...props, children }) };
const host = {
    default: stub, React, classes: () => "", findComponentByCodeLazy: key => key, findByCodeLazy: () => () => ({}),
    findCssClassesLazy: () => ({}), findExportedComponentLazy: name => name, useMemo: make => make(), useCallback: run => run,
    useRef: () => ({}), useState: value => [value, stub], useLayoutEffect: stub, useStateFromStores: () => false,
    useRowNavigator: () => ({ containerProps: { ref: {} } }), useKeptFocus: stub
};

test("the channel list shows empty categories in order, after channels without one", () => {
    const { GuildChannels, bindList } = createLoader({ host, globals: { React } })("GuildChannels.tsx", "");
    let list;
    bindList(function () {
        list = this;
        return {};
    });
    const category = section => list.renderSection({ section });
    const read = { hideMuted: false, muted: new Set(), pinned: new Set(), unread: new Set() };
    const ids = { guild: "1", category: key => "id:" + key };
    const entry = (id, categoryId, name) => ({ id, name: id, type: "text", category: name, ...categoryId && { categoryId } });
    const channels = [entry("chess", "games", "Same"), entry("general", undefined, "Text channels")];
    const categories = [{ id: "archive", name: "Same" }, { id: "games", name: "Same" }];
    GuildChannels({ ids, read, channels, categories, selected: "general" });
    assert.deepEqual(Array.from(list.props.guildChannels.getSections()), [1, 1, 1]);
    assert.deepEqual([0, 1, 2].map(n => [category(n).id, category(n).name]),
        [["id:Text channels", "Text channels"], ["id:archive", "Same"], ["id:games", "Same"]]);
    assert.equal(list.renderRow({ section: 1, row: 0 }), null);
    assert.equal(list.getRowHeight(1), 0);
    assert.equal(list.renderRow({ section: 2, row: 0 }).text, "chess");

    // Without categories, as in the guest lab, the channels decide as before.
    GuildChannels({ ids, read, channels, selected: "general" });
    assert.deepEqual([0, 1].map(n => category(n).id), ["id:games", "id:Text channels"]);
});

test("the member list has one section for each hoisted role, highest first", async () => {
    const load = createLoader({ host, globals: { React, requestAnimationFrame: stub } });
    const { MemberList, bindMemberList } = load("MemberList.tsx", "");
    const { host: server, read } = sample();
    server.head.roles = [everyone, red, quiet, { ...blue, hoist: true }];
    server.members.push(person("c", { roleIds: ["red"] }), person("d", { roleIds: ["quiet"] }));
    const { directory } = await read();
    let view;
    bindMemberList(function () {
        view = this;
        return {};
    });
    MemberList({ people: directory.members, ids: {}, channel: {}, find: stub });
    const groups = Array.from(view.props.groups, (group, section) => {
        // The heading may be inside a list item.
        const heading = view.renderSection({ section });
        const { title, count } = heading.title ? heading : [heading.children].flat()[0];
        return [title, count, Array.from(group.users, user => user.color)];
    });
    assert.deepEqual(groups, [["Blue", 1, ["#0000ff"]], ["Red", 1, ["#ff0000"]], ["Members", 2, ["", ""]]]);
});
