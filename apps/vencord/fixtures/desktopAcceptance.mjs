// Node-only acceptance adapter. It exercises the actual Vencord native IPC
// handlers, not Electron UI or Discord. Never bundle this fixture in a plugin.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

const address = "intercord.test/retro", origin = "https://intercord.test";
const id = "0194ad36-298f-7b7a-aee5-a860e50fef23", channel = "general";
export const acceptanceTarget = { address, origin, id, channel };
const actors = ["alice", "bob"];
const mounting = new Map();

// Consume the private test route exactly once during module resolution.
// A normal plugin build imports the disabled identityLab.ts instead.
export function takeTestRoute(key) {
    const route = mounting.get(key);
    mounting.delete(key);
    if (!route) throw new Error("No such test client");
    return route;
}

export async function loadDesktop(route) {
    const key = randomUUID();
    const directory = new URL("../plugin/", import.meta.url).href;
    const entry = directory + "native.ts?" + key;
    const lab = new URL("../lab/", import.meta.url).href;
    const config = 'import { takeTestRoute } from ' + JSON.stringify(import.meta.url) +
        '; import { createLab } from ' + JSON.stringify(lab + "labRoute.ts") +
        '; export const identityLab = createLab(takeTestRoute(' + JSON.stringify(key) + '));';
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (context.parentURL === entry && specifier === "./identityLab") {
                return next("data:text/javascript," + encodeURIComponent(config), context);
            }
            const plugin = context.parentURL?.startsWith(directory) && /^\.\/\w+$/.test(specifier) ||
                context.parentURL?.startsWith(lab) && specifier.startsWith("../plugin/");
            return next(plugin ? specifier + ".ts" : specifier, context);
        }
    });
    mounting.set(key, route);
    try {
        return await import(entry);
    } finally {
        mounting.delete(key);
        hooks.deregister();
    }
}

export async function client(native, slot, expectedMember, name = "Retro Games", direct = true, inactive = false, pictures = false, picture = null) {
    const event = { sender: new EventEmitter() };
    const visit = randomUUID();
    const accountId = String(slot + 1);
    const close = () => event.sender.emit("destroyed");
    async function settle() {
        const signal = AbortSignal.timeout(30_000);
        while (true) {
            const result = await native.status(event, visit);
            if (result.state !== "pending") return result;
            await delay(20, undefined, { signal });
        }
    }
    const directory = () => native.community(event, address, visit);
    try {
        const { invites, communityIcon, voice, pictures: shared, stages, ...result } = await native.observe(event, visit, accountId, address);
        for (const offered of [invites, voice, shared, stages]) assert.ok(offered === undefined || offered === true);
        if (communityIcon !== undefined) assert.deepEqual(communityIcon, { version: 1, hash: picture, change: pictures });
        assert.deepEqual(result, { state: "ready", domain: "intercord.test", origin, id, name, direct, aliases: [address, "intercord.test"] });
        assert.equal((await native.signIn(event, visit, origin, id)).state, "pending");
        let session = await settle();
        if (inactive) {
            assert.equal(session.state, "inactive", "Signing in without membership must not start a member session");
            return { memberId: session.memberId, close };
        }
        if (!expectedMember) {
            assert.equal(session.state, "inactive");
            const offered = session.memberId;
            assert.equal((await native.join(event, visit, origin, id)).state, "pending");
            session = await settle();
            assert.equal(session.memberId, offered);
        } else {
            // There is deliberately no Join branch after backend replacement.
            assert.equal(session.memberId, expectedMember);
        }
        assert.equal(session.state, "active");
        const { memberId } = session;
        const server = await directory();
        assert.equal(server.memberId, memberId);
        assert.equal(server.canSend, true);
        assert.ok(server.channels.some(entry => entry.id === channel));
        return {
            memberId, directory, close, native, event, visit,
            // The live socket says only that something changed. Read again until it has arrived.
            // An open socket stays silent for 20 seconds, so within 10 only an event can wake this.
            async watch(arrived) {
                const key = randomUUID();
                const deadline = Date.now() + 10_000;
                let notice = await native.watchDirectory(event, key, visit, origin, id);
                try {
                    while (true) {
                        assert.ok(notice !== "closed" && notice !== "revoked" && Date.now() < deadline, "Live directory " + notice);
                        const seen = await directory();
                        if (arrived(seen)) return seen;
                        notice = await native.nextDirectoryUpdate(event, key);
                    }
                } finally {
                    native.unwatchDirectory(event, key);
                }
            },
            async history() {
                const page = await native.history(event, address, origin, id, channel, visit);
                assert.equal(page.nextCursor, null);
                return page.messages;
            },
            send: (content, nonce) => native.send(event, address, origin, id, channel, content, nonce, undefined, undefined, visit),
            keepsReads: !!server.readState,
            reads: async () => (await native.readState(event, visit)).positions,
            markRead: async (message, unread = false) => {
                const { revision } = await native.readState(event, visit);
                return (await native.markRead(event, visit, revision, [{ channel, message, unread }])).positions;
            },
            status: () => native.status(event, visit),
            settings: () => native.readSettings(event, visit),
            save: (...change) => native.saveSettings(event, visit, ...change),
            channel: name => native.readChannel(event, visit, name),
            permissions: name => native.readChannelPermissions(event, visit, name),
            change: (action, request = randomUUID()) => native.changeChannel(event, visit, action, request),
            moderate: (action, requestId) => native.moderate(event, visit, action, requestId),
            timeouts: () => native.timeouts(event, visit),
            bans: () => native.bans(event, visit),
            signOut: () => native.signOut(event, visit)
        };
    } catch {
        close();
        throw new Error("Desktop sign-in or membership check failed for " + actors[slot]);
    }
}

// How far someone gets who may not come in. The sign-in itself is genuine.
async function turnedAway(native, slot, name) {
    const event = { sender: new EventEmitter() }, visit = randomUUID();
    try {
        assert.equal((await native.observe(event, visit, String(slot + 1), address)).name, name);
        await native.signIn(event, visit, origin, id);
        const signal = AbortSignal.timeout(30_000);
        while (true) {
            const status = await native.status(event, visit);
            if (status.state !== "pending") return status;
            await delay(20, undefined, { signal });
        }
    } finally {
        event.sender.emit("destroyed");
    }
}

export async function createDesktopAcceptance({ gatewayCA, gatewayPort, network, issuer }) {
    if (!gatewayCA || !issuer?.ca || !issuer?.pair || (network !== undefined && network !== "isolated-compose") ||
        (network === "isolated-compose" && gatewayPort !== 443)) throw new Error("Invalid desktop test route");
    const gateway = { ca: gatewayCA, port: gatewayPort, network };
    const clients = [];
    const messages = [];
    const members = [];
    const bridges = [];
    for (const actor of actors) {
        // The issuer fixture signs in at Discord's stand-in with a separate
        // browser. The desktop side gives it only a pairing handle.
        bridges.push(await loadDesktop({
            gateway, issuer: { ca: issuer.ca, port: issuer.port },
            pair: handle => issuer.pair(handle, actor)
        }));
    }

    function close() {
        for (const c of clients.splice(0)) c.close();
    }

    async function checkHistories() {
        for (const c of clients) assert.deepEqual(await c.history(), messages);
    }

    // A fresh sign-in reads the same positions, and another member sees none.
    async function checkReads() {
        const [alice, bob] = clients;
        assert.equal(alice.keepsReads, true, "The MongoDB desktop fixture advertises read state");
        assert.deepEqual(await alice.reads(), [{ channel, message: messages[0].id }]);
        assert.deepEqual(await bob.reads(), []);
    }

    return {
        async beforeRestart() {
            assert.equal(clients.length, 0);
            const nonce = randomUUID();
            let joined;
            for (const [slot, native] of bridges.entries()) {
                const c = await client(native, slot);
                clients.push(c);
                if (slot === 0) {
                    // Alice stays connected while Bob joins.
                    assert.equal((await c.directory()).members.length, 1);
                    joined = c.watch(({ members: people }) => people.length === 2);
                    joined.catch(() => {});
                }
                members.push(c.memberId);
                const content = "Synthetic desktop message " + (slot + 1);
                const sent = await c.send(content, nonce);
                assert.equal(sent.content, content);
                assert.equal(sent.authorId, c.memberId);
                assert.deepEqual(await c.send(content, nonce), sent);
                await assert.rejects(c.send(content + " changed", nonce), { message: "Unexpected HTTP status 409" });
                messages.push(sent);
            }
            assert.equal(new Set(members).size, 2);
            const [seen, other] = [await joined, await clients[1].directory()];
            for (const { members: people, ownerId, roles, categories } of [seen, other]) {
                assert.deepEqual(people.map(person => person.id), [...members].sort());
                // Each ID is the account that signed in at Discord's stand-in.
                assert.equal(new Set(people.map(person => person.discordId)).size, 2);
                assert.ok(people.every(person => /^[1-9][0-9]{0,19}$/.test(person.discordId)));
                assert.equal(ownerId, members[0]);
                assert.deepEqual([roles.map(role => role.id), categories], [["everyone"], []]);
            }
            // Only the owner may change roles, so only the owner receives what they permit.
            assert.deepEqual([seen, other].map(({ can, roles }) => [can.manageRoles, "permissions" in roles[0]]), [[true, true], [false, false]]);
            assert.notEqual(messages[0].id, messages[1].id);
            await checkHistories();
            assert.equal(clients[0].keepsReads, true, "The MongoDB desktop fixture advertises read state");
            const [first, last] = messages.map(message => ({ channel, message: message.id }));
            assert.deepEqual(await clients[0].markRead(last.message), [last]);
            assert.deepEqual(await clients[0].markRead(first.message), [last]);
            assert.deepEqual(await clients[0].markRead(last.message, true), [first]);
            await checkReads();
            return { users: 2, messages: 2, joined: 2, retried: true, conflict: 409 };
        },
        async afterRestart({ gatewayCA: renewed, checkSessions }) {
            assert.ok(renewed);
            assert.equal(clients.length, 2);
            gateway.ca = renewed;
            // Everything was replaced but the clients. Nobody has to sign in again.
            for (const [slot, c] of clients.entries()) {
                await c.directory();
                assert.deepEqual(await c.status(), { state: "active", memberId: members[slot] });
            }
            await checkHistories();
            await checkReads();

            // Alice joined first, so she owns the community. Both members are
            // connected when she renames it. They hear of it and stay signed in.
            const [owner, member] = clients;
            assert.equal((await owner.directory()).can.manageCommunity, true);
            assert.equal((await member.directory()).can.manageCommunity, false);
            const before = await owner.settings();
            const { revision, ...settings } = before;
            const change = [before, { ...settings, name: "Arcade \u{1f3ae}" }, randomUUID()];
            assert.equal(await member.settings(), undefined);
            assert.deepEqual(await member.save(...change), { state: "denied" });
            // Rename only once both have an open socket and have seen the old name.
            const opened = clients.map(() => Promise.withResolvers());
            const watches = clients.map((c, slot) => c.watch(({ name }) => {
                opened[slot].resolve(name);
                return name === "Arcade \u{1f3ae}";
            }));
            assert.deepEqual(await Promise.all(opened.map(({ promise }) => promise)), ["Retro Games", "Retro Games"]);
            const saved = { state: "saved", revision: revision + 1 };
            assert.deepEqual(await owner.save(...change), saved);
            assert.deepEqual(await owner.save(...change), saved);
            assert.deepEqual(await owner.save(before, change[1], randomUUID()), { state: "conflict" });
            await Promise.all(watches);
            for (const [slot, c] of clients.entries()) {
                assert.deepEqual(await c.status(), { state: "active", memberId: members[slot] });
            }

            // The owner makes, changes and deletes a channel. The other member
            // sees each step over the live socket, and may do none of it.
            const create = { action: "create", channel: { name: "news", type: "text", parent: null } };
            assert.deepEqual(await member.change(create), { state: "denied" });
            const listed = name => ({ channels }) => channels.some(entry => entry.name === name);
            const news = member.watch(listed("news"));
            const made = await owner.change(create);
            assert.equal(made.state, "saved");
            await news;
            assert.equal(await member.channel(made.channel), undefined);
            const rename = { action: "update", id: made.channel, changes: { name: { from: "news", to: "updates" } } };
            const renamed = member.watch(listed("updates"));
            assert.equal((await owner.change(rename)).state, "saved");
            await renamed;
            assert.deepEqual(await owner.change({ ...rename, changes: { name: { from: "news", to: "late" } } }), { state: "conflict" });
            // Hidden from everyone, then shown to Bob again.
            const [none, view] = [{ allow: "0", deny: "0" }, "1024"];
            const permit = (type, id, to) => owner.change({ action: "permissions", id: made.channel, changes: [{ type, id, from: none, to }] });
            assert.equal(await member.permissions(made.channel), undefined);
            const hidden = member.watch(seen => !listed("updates")(seen));
            assert.equal((await permit("role", "everyone", { allow: "0", deny: view })).state, "saved");
            await hidden;
            const shown = member.watch(listed("updates"));
            assert.equal((await permit("member", members[1], { allow: view, deny: "0" })).state, "saved");
            await shown;
            const { rules, synced } = await owner.permissions(made.channel);
            assert.deepEqual([synced, rules], [false, [{ type: "member", id: members[1], allow: view, deny: "0" }, { type: "role", id: "everyone", allow: "0", deny: view }]]);
            const gone = member.watch(seen => !listed("updates")(seen));
            assert.equal((await owner.change({ action: "delete", id: made.channel, name: "updates" })).state, "saved");
            await gone;
            await checkHistories();
            assert.equal(await clients[0].signOut(), true);
            await checkSessions();
            assert.deepEqual(await clients[1].history(), messages);
            const content = "Synthetic desktop message after Alice signs out";
            const sent = await clients[1].send(content, randomUUID());
            assert.equal(sent.content, content);
            assert.equal(sent.authorId, members[1]);
            assert.ok(typeof sent.id === "string" && sent.id.length > 0);
            assert.ok(messages.every(message => message.id !== sent.id));
            assert.deepEqual(await clients[1].history(), [...messages, sent]);
            assert.equal(await clients[1].signOut(), true);
            return { users: 2, messages: 2, rejoined: 0, stale: 401, preserved: true };
        },
        // Alice owns the community and acts on Bob, on a new worker.
        async moderation() {
            const name = "Arcade \u{1f3ae}", [alice, bob] = members, [first, second] = bridges;
            close();
            const owner = await client(first, 0, alice, name);
            clients.push(owner);
            const enter = async expected => {
                const c = await client(second, 1, expected, name);
                clients.push(c);
                return c;
            };
            const person = async () => (await owner.directory()).members.find(member => member.id === bob);
            const revoked = async (c, reason) => {
                await assert.rejects(c.directory(), { message: "Member access revoked" });
                assert.deepEqual(await c.status(), { state: "disconnected", ...reason && { reason } });
            };

            let member = await enter(bob);
            const { generation, discordId } = await person();
            assert.equal(generation, 1);
            assert.deepEqual([(await owner.directory()).can.ban, (await member.directory()).can.ban], [true, false]);
            assert.equal(await member.bans(), undefined);
            assert.deepEqual(await member.moderate({ kind: "ban", target: alice }, randomUUID()), { state: "denied" });

            const timeout = [{ kind: "timeout", target: bob, generation, seconds: 600, reason: "Spam" }, randomUUID()];
            const applied = await owner.moderate(...timeout);
            assert.equal(applied.state, "done");
            assert.deepEqual(await owner.moderate(...timeout), applied);
            assert.deepEqual((await owner.timeouts()).timeouts, [{ member: bob, generation, until: applied.until, revision: 0 }]);
            // Bob stays, sees until when, and still reads what arrives. He can't write, also after a new sign-in.
            const muted = await member.watch(server => server.timedOutUntil === applied.until);
            assert.ok(muted.channels.some(entry => entry.id === channel) && muted.channels.every(entry => !entry.canSend && !entry.canPost));
            for (const again of [false, true]) {
                if (again) member = await enter(bob);
                const text = "Read this, " + (again ? "again" : "Bob");
                const { id: sent } = await owner.send(text, randomUUID());
                assert.equal((await member.history()).find(message => message.id === sent)?.content, text);
                await assert.rejects(member.send("Let me in", randomUUID()));
                assert.equal((await member.status()).state, "active");
            }
            assert.equal((await owner.directory()).timedOutUntil, undefined);
            // Lifted: the same session writes as soon as it hears of it.
            assert.deepEqual(await owner.moderate({ kind: "endTimeout", target: bob, generation }, randomUUID()), { state: "done" });
            await member.watch(server => server.timedOutUntil === undefined);
            const { id: back } = await member.send("Thanks", randomUUID());
            assert.ok((await owner.history()).some(message => message.id === back));

            const kick = [{ kind: "kick", target: bob, generation, reason: "Off topic" }, randomUUID()];
            assert.deepEqual(await owner.moderate(...kick), { state: "done" });
            await revoked(member, "kicked");
            assert.equal(await person(), undefined);
            // Bob joins again as a new member. What was meant for the old one does not reach him.
            member = await enter();
            assert.equal(member.memberId, bob);
            assert.equal((await person()).generation, 3);
            assert.deepEqual(await owner.moderate(...kick), { state: "done" });
            assert.deepEqual(await owner.moderate(kick[0], randomUUID()), { state: "conflict" });
            assert.equal((await member.directory()).can.kick, false);

            assert.deepEqual(await owner.moderate({ kind: "ban", target: bob, reason: "Sold fake keys" }, randomUUID()), { state: "done" });
            await revoked(member, "banned");
            assert.equal(await person(), undefined);
            const { bans: [{ at, ...ban }], more } = await owner.bans();
            assert.ok(Math.abs(Date.now() - at) < 60_000);
            assert.deepEqual([ban, more], [{ member: bob, discordId, by: alice, reason: "Sold fake keys" }, false]);
            // The sign-in itself is genuine, so he is told.
            assert.deepEqual(await turnedAway(second, 1, name), { state: "failed", reason: "banned" });

            assert.deepEqual(await owner.moderate({ kind: "unban", target: bob }, randomUUID()), { state: "done" });
            assert.deepEqual(await owner.bans(), { bans: [], more: false });
            // Bob has to join again, and then he is a new member.
            assert.equal((await enter()).memberId, bob);
            assert.equal((await person()).generation, 5);
        },
        close
    };
}
