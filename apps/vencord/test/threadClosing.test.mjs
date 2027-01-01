import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { address, alice as self, aliceVisit, bob as owner, fixture, id, native, origin } from "./desktopFixture.mjs";
import { directoryHost } from "./memberDirectoryHost.mjs";
// Its hooks would catch the imports of the fixture above.
const { bob, message, page, thread, threads, time } = await import("./threadsFixture.mjs");

const capability = { threadAutoArchive: { version: 1 } }, choices = ["1 Hour", "24 Hours", "3 Days", "1 Week"];
const label = "Hide After Inactivity", minute = 60_000;

async function signedIn(t, answer, metadata = capability) {
    const directory = directoryHost();
    directory.members = [self, owner].map(id => ({ id, roleIds: [] }));
    directory.head = { ...directory.head, owner };
    const host = fixture(t, { historyPagination: true, threads: answer, directory: ({ path }) =>
        [200, directory.answer(new URL(path, origin).searchParams.get("known") ?? undefined)] });
    Object.assign(host.metadata, metadata);
    const event = { sender: new EventEmitter() }, room = [address, origin, id, "general"];
    t.after(() => event.sender.emit("destroyed"));
    const wait = async wanted => {
        for (let i = 0; i < 40 && (await native.status(event, aliceVisit)).state !== wanted; i++) await setImmediate();
    };
    await native.observe(event, aliceVisit, "101", address);
    await native.signIn(event, aliceVisit, origin, id);
    await wait("inactive");
    await native.join(event, aliceVisit, origin, id);
    await wait("active");
    const community = await native.community(event, address, aliceVisit), before = host.requests.length;
    return {
        community, sent: () => host.requests.slice(before).map(({ method, path }) => method + " " + path.replace("/v1/communities/retro/", "")),
        list: () => native.forumList(event, ...room, aliceVisit, { visibility: "private" }),
        read: cursor => native.forumThread(event, ...room, "thread-1", aliceVisit, cursor),
        post: more => native.forumPost(event, ...room, { nonce: "n", title: "Repairs 1", tags: [], content: "Only for us", visibility: "private", ...more }, aliceVisit),
        reply: () => native.forumReply(event, ...room, "thread-1", { nonce: "n", content: "Text 2" }, aliceVisit),
        update: changes => native.forumUpdate(event, ...room, "thread-1", { nonce: "n", ...changes }, aliceVisit)
    };
}

test("every route asks for the duration, and an answer must have the one that was sent", async t => {
    let answer;
    const member = await signedIn(t, () => [200, answer]);
    assert.deepEqual(member.community.threadAutoArchive, { version: 1 });
    const mine = more => thread(1, { authorId: self, ...more }), starter = message(1, "Only for us", self), cursor = "ftc1." + "a".repeat(8);
    const routes = about => [[member.list, { threads: [{ thread: about, starter }], nextCursor: null }], [member.read, page(about)].map((part, i) => i ? { ...part, starter } : part),
        [() => member.post({ autoArchive: 60 }), { thread: about, starter }], [member.reply, { thread: about, message: message(2, "Text 2", self) }],
        [() => member.update({ autoArchive: 60 }), { thread: about }]];
    for (const [ask, reply] of routes(mine({ autoArchive: 60 }))) {
        answer = reply;
        const result = await ask();
        assert.equal((result.thread ?? result.threads[0].thread).autoArchive, 60);
    }
    assert.deepEqual(member.sent(), ["GET forums/general/threads?visibility=private&autoArchive=true", "GET threads/thread-1?limit=50&autoArchive=true",
        "POST forums/general/threads?autoArchive=true", "POST threads/thread-1/messages?autoArchive=true", "PATCH threads/thread-1?autoArchive=true"]);
    // A thread from before the host's upgrade has none. It can't be the answer to a choice.
    for (const [n, [ask, reply]] of routes(mine()).entries()) {
        answer = reply;
        if ([2, 4].includes(n)) await assert.rejects(ask());
        else await ask();
    }
    for (const wrong of [61, "60", null]) for (const [ask, reply] of routes(mine({ autoArchive: wrong }))) {
        answer = reply;
        await assert.rejects(ask());
    }
    const sent = member.sent().length;
    for (const wrong of [0, 61, "60", null]) {
        await assert.rejects(member.post({ autoArchive: wrong }));
        await assert.rejects(member.update({ autoArchive: wrong }));
    }
    await assert.rejects(member.read(cursor + "&autoArchive=true"));
    assert.equal(member.sent().length, sent);
});

test("a host without the capability is not asked, and one that answers all the same is refused", async t => {
    for (const metadata of [{}, { threadAutoArchive: { version: 2 } }]) {
        let about = thread(1, { authorId: self });
        const member = await signedIn(t, () => [200, { ...page(about), starter: message(1, "Only for us", self) }], metadata);
        await member.read();
        await assert.rejects(member.post({ autoArchive: 60 }));
        await assert.rejects(member.update({ autoArchive: 60 }));
        about = { ...about, autoArchive: 60 };
        await assert.rejects(member.read());
        assert.deepEqual(member.sent(), Array(2).fill("GET threads/thread-1?limit=50"));
        t.mock.restoreAll();
    }
});

test("the form offers Discord's four choices with one day first, and another choice is another thread", async () => {
    let choice;
    const view = threads({ server: capability, answers: { post: () => { throw new Error("Community request timed out"); } },
        stubs: { TextInput: () => null, Choice: props => { choice = props; return null; } } });
    await view.press("Threads");
    await view.press("Create");
    assert.deepEqual([choice.label, choice.value, choice.options.map(({ value, label }) => [value, label])],
        [label, 1440, [[60, "1 Hour"], [1440, "24 Hours"], [4320, "3 Days"], [10080, "1 Week"]]]);
    choice.change(60);
    await view.ui.settle();
    assert.equal(choice.value, 60);
});

test("what is chosen goes with the start, and nothing without the capability", async () => {
    for (const [server, expected] of [[capability, [1440, 4320, 4320]], [{}, [undefined, undefined, undefined]]]) {
        let choice, fields;
        const view = threads({ server, answers: { post: () => { throw new Error("Community request timed out"); } },
            stubs: { TextInput: props => { fields = props; return null; }, Choice: props => { choice = props; return null; } } });
        await view.press("Threads");
        await view.press("Create");
        fields.onChange("Repairs 1");
        await view.ui.settle();
        await view.write('"Repairs 1"', "Who can help?");
        await view.press("send");
        choice?.change(4320);
        await view.ui.settle();
        await view.press("send");
        await view.press("send");
        const posts = view.calls.filter(([name]) => name === "post").map(([, body]) => body);
        assert.deepEqual(posts.map(({ autoArchive }) => autoArchive), expected);
        assert.deepEqual([posts[0].nonce === posts[1].nonce, posts[1].nonce === posts[2].nonce], [!choice, true]);
    }
});

test("the menu of a thread changes the time for whoever may close it, and a repeated change keeps its nonce", async () => {
    const offered = async (about, server = capability) => {
        const view = threads({ server, answers: { read: page(about) } });
        view.lists.private = [about];
        await view.open(about);
        if (view.has("Thread Actions")) await view.press("Thread Actions");
        return [view, choices.filter(choice => view.ui.button(choice)?.props["aria-checked"])];
    };
    const [view, checked] = await offered(thread(1, { autoArchive: 1440 }));
    assert.ok(view.ui.find(label));
    assert.deepEqual(checked, ["24 Hours"]);
    for (const [about, server] of [[thread(1, { authorId: bob })], [thread(1, { locked: true })], [thread(1), {}]]) assert.equal((await offered(about, server))[0].ui.button("1 Hour"), undefined);
    await view.press("24 Hours");
    view.answers.update = () => { throw new Error("Community request timed out"); };
    await view.press("1 Week");
    view.answers.update = { thread: thread(1, { autoArchive: 10080 }) };
    view.answers.read = page(thread(1, { autoArchive: 10080 }));
    await view.press("1 Week");
    const updates = view.calls.filter(([name]) => name === "update").map(([, , body]) => body);
    assert.equal(updates.length, 2, "The choice that is there already changes nothing");
    assert.deepEqual(updates[0], updates[1]);
    assert.equal(updates[0].autoArchive, 10080);
    assert.equal(view.ui.button("1 Week").props["aria-checked"], true);
});

test("an open list and an open thread are read again once the next one closes", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(time) + 10 * minute });
    const soon = thread(1, { autoArchive: 60 }), later = thread(2, { autoArchive: 1440 }), never = thread(3);
    const view = threads({ server: capability, answers: { read: page(soon) } });
    view.lists.private = [later, soon, never, thread(4, { autoArchive: 60, archived: true })];
    await view.press("Threads");
    const wait = 50 * minute + 2000, reads = name => view.calls.filter(([called]) => called === name).length;
    assert.deepEqual(view.waits(), [wait]);
    const before = reads("list");
    t.mock.timers.setTime(Date.parse(time) + 60 * minute + 2000);
    view.lists.private = [later, never];
    await view.due(wait);
    assert.equal(reads("list"), before + 1, "Only the list whose thread closes is read again");
    assert.ok(!view.ui.text().includes("Repairs 1"));
    assert.deepEqual(view.waits(), [1380 * minute], "Then it waits for the next one");
    // Something else than a message started the time of this one again, so it is still open.
    view.lists.private = [soon];
    await view.refresh();
    assert.deepEqual(view.waits(), []);

    t.mock.timers.setTime(Date.parse(time));
    const open = threads({ server: capability, answers: { read: page(soon) } });
    open.lists.private = [soon];
    await open.open(soon);
    t.mock.timers.setTime(Date.parse(time) + 60 * minute + 2000);
    open.answers.read = page({ ...soon, archived: true });
    await open.due(60 * minute + 2000);
    assert.match(open.ui.text(), /This thread is archived/);
    assert.deepEqual(open.waits(), []);
});

test("a redraw just after the closing time does not lose the read", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(time) });
    const soon = thread(1, { autoArchive: 60 }), wait = 60 * minute + 2000;
    const view = threads({ server: capability, answers: { read: page(soon) } });
    view.lists.private = [soon];
    await view.open(soon);
    assert.deepEqual(view.waits(), [wait]);
    t.mock.timers.setTime(Date.parse(time) + wait - 1000);
    view.render({});
    await view.ui.settle();
    assert.deepEqual(view.waits(), [wait], "The wait for the closing time must go on");
    t.mock.timers.setTime(Date.parse(time) + wait);
    view.answers.read = page({ ...soon, archived: true });
    await view.due(wait);
    assert.match(view.ui.text(), /This thread is archived/);
});

test("a thread that is closed already waits for nothing", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(time) });
    const closed = thread(1, { autoArchive: 60, archived: true });
    const view = threads({ server: capability, answers: { read: page(closed) } });
    view.lists.private = [closed];
    await view.open(closed);
    assert.deepEqual(view.waits(), []);
});
