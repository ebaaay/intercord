// Node-only acceptance run for replies, edits, deletions and live messages. Two
// members use the real native client and the real history hook of the channel
// view against a real host. Never bundle this fixture in a plugin.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { createLoader } from "../test/pluginLoader.mjs";
import { acceptanceTarget, client, loadDesktop } from "./desktopAcceptance.mjs";
import { createHookRuntime } from "./hookRuntime.mjs";

const { address, origin, id, channel } = acceptanceTarget;
const VIEW_CHANNEL = String(1 << 10), MANAGE_MESSAGES = String(1 << 13);
// The gateway spreads and combines notices, and a client polls every four
// seconds without them. So a change that arrives sooner than that came live.
const LIVE_MS = 3000, POLL_MS = 4000;

async function until(what, check, limit = 20_000) {
    const end = Date.now() + limit;
    while (!await check()) {
        if (Date.now() > end) throw new Error("Never happened: " + what);
        await delay(20);
    }
}

export function memberMessages({ native, event, visit }, channelId = channel) {
    return {
        history: () => native.history(event, address, origin, id, channelId, visit),
        post: content => native.send(event, address, origin, id, channelId, content, randomUUID(), undefined, undefined, visit),
        edit: (message, content) => native.edit(event, address, origin, id, channelId, message, content, undefined, visit, randomUUID()),
        remove: message => native.remove(event, address, origin, id, channelId, message, undefined, visit, randomUUID()),
        pin: (message, pinned) => native.pin(event, address, origin, id, channelId, visit, message, pinned),
        poll: asked => native.pollCreate(event, address, origin, id, channelId, visit, asked, randomUUID()),
        vote: (message, answers) => native.pollVote(event, address, origin, id, channelId, visit, message, answers),
        react: (message, emoji, reacted) => native.react(event, address, origin, id, channelId, message, emoji, reacted, visit)
    };
}

// The open channel of one member: the hook, and the directory's live loop as
// Community.tsx runs it.
function openChannel(member) {
    const runtime = createHookRuntime(), timers = new Set(), stub = () => {};
    const call = name => (...args) => member.native[name](member.event, ...args);
    const names = ["history", "send", "edit", "remove", "watchMessages", "nextMessages", "unwatchMessages"];
    const api = Object.fromEntries(names.map(name => [name, async (...args) => call(name)(...args)]));
    const reads = [], key = randomUUID();
    let revoked = false, stopped = false, announced = false;
    const noted = name => async (...args) => {
        const notice = await api[name](...args);
        if (notice !== "idle") announced = notice === "refresh";
        return notice;
    };
    const host = {
        ...runtime.react,
        messageLive: { ...api, watchMessages: noted("watchMessages"), nextMessages: noted("nextMessages") },
        api: { ...api, history(...args) {
            reads.push(args[6]);
            return api.history(...args);
        } }
    };
    const { useHistory } = createLoader({ host, globals: {
        document: { hidden: false, addEventListener: stub, removeEventListener: stub }, crypto, performance,
        setTimeout(run, ms) {
            const timer = setTimeout(() => {
                timers.delete(timer);
                run();
            }, ms);
            // Others repeat a read for a notice, or look once a minute.
            if (ms === POLL_MS) timers.add(timer);
            return timer;
        },
        clearTimeout(timer) {
            timers.delete(timer);
            clearTimeout(timer);
        }
    } })("history.ts", "useHistory");
    const room = {
        address, liveKey: key, messageRefresh: { current: stub }, refreshDirectory: { current: stub },
        session: { visit: member.visit, memberId: member.memberId, check: stub, disconnect: stub },
        server: { origin, id, members: [], memberMessageActions: { version: 1 } },
        channel: { id: channel, type: "text" }, revoked: () => { revoked = true; }, beginDelete: () => stub
    };
    async function directory() {
        let notice = await member.native.watchDirectory(member.event, key, member.visit, origin, id);
        while (!stopped && notice !== "closed" && notice !== "revoked") {
            if (notice !== "idle") room.messageRefresh.current();
            notice = await member.native.nextDirectoryUpdate(member.event, key);
        }
    }
    directory().catch(stub);
    runtime.mount(() => useHistory(room));
    const view = () => runtime.view;
    const find = message => view().messages?.find(item => item.id === message);
    return {
        // Each view has its own arrays, so copy the rows to compare two views.
        history: () => Array.from(view().messages, ({ id: message, content }) => [message, content]),
        view, find, reads,
        // The host announces changes, and nothing polls without them.
        live: () => until("live messages", () => view().messages && announced && timers.size === 0),
        polling: () => timers.size > 0,
        // A client that still polls reads at least every four seconds.
        async stopsReading() {
            let seen = reads.length, since = Date.now();
            await until("an end to polling", () => {
                if (reads.length !== seen) since = Date.now();
                seen = reads.length;
                return Date.now() - since > POLL_MS + 1000;
            });
        },
        // The host refused the channel, and the hook told the community view.
        revoked: () => revoked,
        text: content => view().messages?.find(item => item.content === content),
        async sees(what, check) {
            const start = Date.now();
            await until(what, check);
            return Date.now() - start;
        },
        async say(content, reply) {
            await view().send({ text: content, reply }, randomUUID());
        },
        close() {
            stopped = true;
            runtime.unmount();
            try {
                member.native.unwatchDirectory(member.event, key);
            } catch {
                // A kicked member's watch has already ended.
            }
        }
    };
}

export async function createMessageAcceptance({ gatewayCA, gatewayPort, issuer, network, seed }) {
    const gateway = { ca: gatewayCA, port: gatewayPort };
    const natives = [];
    for (const actor of ["alice", "bob"]) {
        natives.push(await loadDesktop({
            gateway, issuer: { ca: issuer.ca, port: issuer.port }, pair: handle => issuer.pair(handle, actor)
        }));
    }
    const open = [], members = [];
    let kept;

    // The desktop client has no role settings yet, so the owner uses the route.
    async function setRoles(owner, revision, moderator, overwrites = []) {
        const role = (name, position, permissions) => ({ id: name, name: name === "everyone" ? "@everyone" : name, position, color: null, hoist: false, permissions });
        const status = await network.request(owner, "PUT", "/v1/communities/" + id + "/roles", {
            revision, roles: [role("everyone", 0, "68608"), role("mod", 1, MANAGE_MESSAGES)],
            assignments: moderator ? [{ member: moderator, generation: 1, roleIds: ["mod"] }] : [],
            channels: [{ id: channel, overwrites }]
        });
        assert.equal(status, 200);
    }

    async function enter(slot, expected) {
        const known = new Set(network.credentials);
        const member = await client(natives[slot], slot, expected);
        const [credential] = [...network.credentials].filter(value => !known.has(value));
        assert.ok(credential);
        members[slot] = { ...member, credential };
        return members[slot];
    }

    function show(member) {
        const view = openChannel(member);
        open.push(view);
        return view;
    }

    function close() {
        for (const view of open.splice(0)) view.close();
        for (const member of members.splice(0)) member?.close();
    }

    return {
        async beforeRestart() {
            const alice = await enter(0), bob = await enter(1);
            await seed();
            const a = show(alice);
            let b = show(bob);
            await Promise.all([a.live(), b.live()]);
            await Promise.all([a.stopsReading(), b.stopsReading()]);

            // Bob scrolls back to the beginning. Seventy messages are older.
            b.view().loadOlder(() => {});
            await until("older messages", () => b.view().messages.length === 70);

            // A post, a reply and an edit reach the other member live.
            await a.say("question");
            assert.ok(await b.sees("a new message", () => b.text("question")) < LIVE_MS);
            const question = b.text("question");
            await b.say("answer", question);
            assert.ok(await a.sees("a reply", () => a.text("answer")) < LIVE_MS);
            assert.equal(a.text("answer").replyTo, question.id);
            await a.view().edit(a.find(question.id), "better question");
            assert.ok(await b.sees("an edit", () => b.find(question.id)?.content === "better question") < LIVE_MS);
            assert.ok(b.find(question.id).editedAt);
            assert.equal(b.polling(), false);

            // A refusal seen by Bob could also be a saved change with a bad answer,
            // so look at what the host has now.
            async function unchanged(message, content) {
                const page = await memberMessages(alice).history();
                assert.equal(page.messages.find(item => item.id === message)?.content, content);
            }

            // Bob may change only what Bob wrote, and a refusal keeps the visit.
            assert.equal(b.view().canManage, false);
            await assert.rejects(b.view().edit(b.find(question.id), "forged"));
            await assert.rejects(b.view().remove(b.find(question.id)));
            assert.equal((await bob.status()).state, "active");
            await unchanged(question.id, "better question");

            // Alice makes Bob a moderator. Bob's controls follow without a new
            // message, and Bob removes a message of Alice's.
            await a.say("remove me");
            await b.sees("the next message", () => b.text("remove me"));
            await setRoles(alice, 0, bob.memberId);
            await until("the moderator's controls", () => b.view().canManage);
            const removed = b.text("remove me");
            await assert.rejects(b.view().edit(removed, "forged"));
            await unchanged(removed.id, "remove me");
            await b.view().remove(removed);
            assert.ok(await a.sees("a deletion", () => !a.find(removed.id)) < LIVE_MS);

            // Only Bob's live socket breaks, so Bob hears of a post by polling.
            network.block(bob.credential, true);
            await until("polling without a socket", () => b.polling());
            await a.say("without a notice");
            await b.sees("a post that nobody announced", () => b.text("without a notice"));

            // Bob's connection drops altogether. Alice deletes a message that Bob scrolled
            // back to, corrects another, and deletes the answered question.
            network.block(bob.credential);
            await until("a failed read", () => b.view().offline);
            a.view().loadOlder(() => {});
            await until("Alice's older messages", () => a.find("msg-5"));
            await a.view().remove(a.find("msg-5"));
            await a.view().edit(a.find("msg-6"), "corrected");
            await a.view().remove(a.find(question.id));
            await a.say("while away");
            await delay(1000);
            assert.ok(b.find("msg-5") && b.find(question.id));
            assert.equal(b.find("msg-6").content, "seeded 6");
            const reads = b.reads.length;
            network.unblock(bob.credential);
            await b.sees("the missed changes", () => b.text("while away") && !b.find("msg-5"));
            assert.equal(b.find("msg-6").content, "corrected");
            assert.equal(b.find(question.id), undefined);
            assert.equal(b.text("answer").parentDeleted, true);
            assert.ok(b.find("msg-1"), "the older page must stay");
            assert.ok(b.reads.slice(reads).some(since => since && since !== "0"));
            await b.live();
            await b.stopsReading();

            // Alice takes the role back while Bob has the message open.
            const target = b.text("while away");
            await setRoles(alice, 1);
            await assert.rejects(b.view().remove(target));
            await until("the controls to go", () => !b.view().canManage);
            assert.equal((await bob.status()).state, "active");
            assert.ok(a.find(target.id));

            // Then the channel is hidden from everyone but the owner. Bob's view of
            // it closes and shows nothing, and the visit goes on.
            await setRoles(alice, 2, undefined, [{ type: "role", id: "everyone", generation: null, allow: "0", deny: VIEW_CHANNEL }]);
            assert.ok(await b.sees("the closed channel", () => b.revoked()) < LIVE_MS);
            await until("an empty view", () => b.view().messages === undefined);
            assert.equal(await bob.native.history(bob.event, address, origin, id, channel, bob.visit), "revoked");
            assert.equal((await bob.status()).state, "active");
            b.close();

            // Bob gets the channel back and opens it again.
            await setRoles(alice, 3);
            await bob.directory();
            b = show(bob);
            await b.live();

            // Alice removes Bob while Bob edits. Whichever came first, both
            // Alice and the database agree, and Bob is out.
            const answer = b.text("answer");
            const [late] = await Promise.allSettled([
                b.view().edit(answer, "last words"),
                alice.moderate({ kind: "kick", target: bob.memberId, generation: 1 }, randomUUID())
            ]);
            await until("Bob's session to end", async () => (await bob.status()).state === "disconnected");
            await assert.rejects(memberMessages(bob).remove(answer.id));
            a.view().refresh();
            await until("Alice's view of the answer", () =>
                a.find(answer.id).content === (late.status === "fulfilled" ? "last words" : "answer"));

            // Alice is the owner and removes what Bob left.
            await a.view().remove(a.find(answer.id));
            await a.sees("the last deletion", () => !a.find(answer.id));
            kept = a.history();
            assert.equal(kept.length, 71);
            members[0].id = alice.memberId;
        },
        async afterRestart({ gatewayCA: renewed }) {
            gateway.ca = renewed;
            const { id: owner } = members[0];
            close();
            const a = show(await enter(0, owner));
            await a.live();
            a.view().loadOlder(() => {});
            await until("older messages", () => a.view().messages.length === kept.length);
            assert.deepEqual(a.history(), kept);
            // A number is never used again, also after everything restarted.
            await a.say("after the restart");
            await a.sees("the new message", () => a.text("after the restart"));
            assert.equal(a.text("after the restart").id, "msg-76");
        },
        close
    };
}
