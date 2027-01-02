import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { address, alice as self, aliceVisit, bob as owner, fixture, id, native, origin } from "./desktopFixture.mjs";
import { directoryHost } from "./memberDirectoryHost.mjs";
import { createLoader } from "./pluginLoader.mjs";
// Its hooks would catch the imports of the fixture above.
const { alice, bob, message, page, thread, threads } = await import("./threadsFixture.mjs");
const { allowedDirectoryPath } = createLoader({ host: {} })("memberDirectory.ts");

const all = { canCreatePublicThreads: true, canCreatePrivateThreads: true, canSendInThreads: true, canManageThreads: true };
const none = Object.fromEntries(Object.keys(all).map(name => [name, false]));
const kind = "Only people you invite and moderators can see";

test("every request for the directory asks for the rights, or none does", async t => {
    const signedIn = async (rights, capability, more = {}) => {
        const directory = directoryHost(), asked = [];
        directory.members = [self, owner].map(id => ({ id, roleIds: [] }));
        const set = given => { directory.head = { ...directory.head, owner, channels: [{ ...more.channel ?? directory.head.channels[0], ...given }] }; };
        set(rights);
        const host = fixture(t, { historyPagination: true, threads: () => assert.fail("No thread is asked for"), directory: ({ path }) => {
            const { searchParams } = new URL(path, origin);
            asked.push(searchParams.get(more.question ?? "threadRights"));
            return [200, directory.answer(searchParams.get("known") ?? undefined)];
        } });
        if (capability) host.metadata.threadRights = capability;
        Object.assign(host.metadata, more.metadata);
        const event = { sender: new EventEmitter() };
        t.after(() => event.sender.emit("destroyed"));
        const wait = async wanted => {
            for (let i = 0; i < 40 && (await native.status(event, aliceVisit)).state !== wanted; i++) await setImmediate();
        };
        await native.observe(event, aliceVisit, "101", address);
        await native.signIn(event, aliceVisit, origin, id);
        await wait("inactive");
        await native.join(event, aliceVisit, origin, id);
        await wait("active");
        return { asked, set, channel: async () => (await native.community(event, address, aliceVisit)).channels[0], read: async () => {
            const { channels: [channel] } = await native.community(event, address, aliceVisit);
            return Object.fromEntries(Object.keys(all).flatMap(name => name in channel ? [[name, channel[name]]] : []));
        } };
    };
    const member = await signedIn({ ...none, canSendInThreads: true }, { version: 1 });
    assert.deepEqual(await member.read(), { ...none, canSendInThreads: true });
    member.set(all);
    assert.deepEqual(await member.read(), all);
    assert.ok(member.asked.length >= 2 && member.asked.every(value => value === "true"));
    for (const wrong of [{ ...all, canManageThreads: 1 }, { canSendInThreads: true }]) {
        member.set(wrong);
        await assert.rejects(member.read(), /Invalid member directory/);
    }
    t.mock.restoreAll();
    for (const capability of [undefined, { version: 2 }]) {
        const older = await signedIn({}, capability);
        assert.deepEqual(await older.read(), {});
        assert.ok(older.asked.every(value => value === null));
        t.mock.restoreAll();
    }

    // In the same way, where they may share a camera or screen.
    const voiceChat = { version: 1, transport: "sfu", encryption: "dtls-srtp", audioOnly: true }, question = "streamRights";
    const voiceChatV2 = { version: 2, transport: "sfu", encryption: "dtls-srtp", camera: true, screen: true };
    const channel = { id: "lounge", name: "lounge", type: "voice", categoryId: null, topic: null, slowmode: 0, canConnect: true, canSpeak: true };
    const sharer = await signedIn({ canStream: true }, undefined, { question, channel, metadata: { voiceChat, voiceChatV2 } });
    assert.equal((await sharer.channel()).canStream, true);
    sharer.set({ canStream: false });
    assert.equal((await sharer.channel()).canStream, false);
    assert.ok(sharer.asked.every(value => value === "true"));
    sharer.set({ canStream: 1 });
    await assert.rejects(sharer.channel(), /Invalid member directory/);
    t.mock.restoreAll();
    const older = await signedIn({}, undefined, { question, channel, metadata: { voiceChat } });
    assert.ok(!("canStream" in await older.channel()) && older.asked.every(value => value === null));
    t.mock.restoreAll();
});

// What the channel offers with these rights: the two ways to start a thread.
function offered(rights, type = "text") {
    let given;
    const view = threads({ channel: { type, ...rights }, server: { messageThreads: { version: 1 } },
        stubs: { Conversation: ({ threads, messageThreads }) => { given = messageThreads; return threads; } } });
    return view.press("Threads").then(() => [view.has("Create"), !!given.start]);
}

test("only the exact questions about the directory may leave", () => {
    const path = "/v1/communities/retro/directory", known = "known=" + "A".repeat(1056);
    for (const query of ["", "?threadRights=true", "?roleIds=true&threadRights=true", `?${known}`, `?${known}&threadRights=true`, `?${known}&roleIds=true&threadRights=true`, "?streamRights=true", "?threadRights=true&streamRights=true", `?${known}&roleIds=true&threadRights=true&streamRights=true`])
        assert.equal(allowedDirectoryPath("retro", path + query), true, query);
    for (const query of ["?", "?threadRights=false", "?threadRights=true&", "?roleIds=true&", `?${known}&`, `?threadRights=true&${known}`, "?threadRights=true&roleIds=true", "?threadRights=true&threadRights=true", "?roleIds=truethreadRights=true", "?streamRights=true&threadRights=true", "?streamRights=true&", "?streamRights=false", "?threadRights=truestreamRights=true"])
        assert.equal(allowedDirectoryPath("retro", path + query), false, query);
});

test("starting a thread is offered with the right to its kind, and as before without the host's word", async () => {
    const only = name => ({ ...none, canSendInThreads: true, [name]: true });
    for (const [rights, expected] of [[{}, [true, true]], [all, [true, true]], [none, [false, false]],
        [only("canCreatePublicThreads"), [true, true]], [only("canCreatePrivateThreads"), [true, false]]]) assert.deepEqual(await offered(rights), expected);
    assert.deepEqual(await offered(all, "announcement"), [false, true]);
    assert.deepEqual(await offered(only("canCreatePrivateThreads"), "announcement"), [false, false]);
});

test("the form has only the kinds that the member may start, and a private text never becomes public", async () => {
    let fields, composer;
    const view = threads({ channel: { ...all, canCreatePrivateThreads: false }, answers: { post: { thread: thread(1), starter: message(1) }, read: page(thread(1)) }, stubs: ({ element }) => ({
        TextInput: props => { fields = props; return null; },
        findComponentByCodeLazy: () => ({ label, checked, disabled }) => element("button", { "aria-checked": checked, disabled }, label),
        Composer: props => { composer = props; return null; }
    }) });
    const change = rights => view.render({ channel: { ...view.room.channel, ...all, ...rights } });
    const box = () => { const node = view.ui.button(kind); return node && [node.props["aria-checked"], !!node.props.disabled]; };
    await view.press("Threads");
    await view.press("Create");
    assert.deepEqual([box(), composer.room.channel.canSend], [undefined, true]);
    change({});
    assert.deepEqual(box(), [false, false]);
    // Only private ones are left, so it is one from now on, whatever comes after.
    change({ canCreatePublicThreads: false });
    await view.ui.settle();
    assert.deepEqual(box(), [true, true]);
    change({});
    assert.deepEqual(box(), [true, false]);
    change({ canCreatePrivateThreads: false });
    assert.deepEqual([box(), composer.room.channel.canSend], [[true, false], false]);
    fields.onChange("Repairs 1");
    await view.ui.settle();
    await composer.send({ text: "Only for us" }, "n");
    assert.equal(view.calls.find(([name]) => name === "post")[1].visibility, "private");
});

test("a message box that still has the send from before the box was ticked starts a private thread", async () => {
    let fields, composer;
    const view = threads({ channel: all, answers: { post: { thread: thread(1), starter: message(1) }, read: page(thread(1)) },
        stubs: { TextInput: props => { fields = props; return null; }, Composer: props => { composer = props; return null; } } });
    await view.press("Threads");
    await view.press("Create");
    fields.onChange("Repairs 1");
    await view.ui.settle();
    const { send } = composer;
    await view.press(kind);
    await send({ text: "Only for us" }, "n");
    assert.equal(view.calls.find(([name]) => name === "post")[1].visibility, "private");
});

test("answering, closing and locking follow the host's word, before any guess from roles", async () => {
    const shown = async (rights, about, server) => {
        let composer;
        const view = threads({ channel: rights, server, answers: { read: page(about), members: { members: [], canAdd: false, canRemove: true } },
            stubs: { Composer: props => { composer = props; return null; } } });
        view.lists.public = [about];
        await view.open(about);
        if (view.has("Thread Actions")) await view.press("Thread Actions");
        return [composer?.room.channel.canSend, ...["Close Thread", "Lock Thread"].filter(view.has)];
    };
    const theirs = thread(1, { visibility: "public", authorId: bob }), own = thread(1, { visibility: "public" });
    assert.deepEqual(await shown(all, theirs), [true, "Close Thread", "Lock Thread"]);
    assert.deepEqual(await shown(none, theirs, { ownerId: alice }), [false]);
    assert.deepEqual(await shown(none, own), [false, "Close Thread"]);
    assert.deepEqual(await shown(all, own, { timedOutUntil: 1 }), [false]);
    assert.deepEqual(await shown({}, theirs, { ownerId: alice }), [true, "Close Thread", "Lock Thread"]);
    assert.deepEqual(await shown({}, theirs), [true]);
});
