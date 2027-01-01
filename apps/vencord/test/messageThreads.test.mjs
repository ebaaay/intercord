import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { address, alice as self, aliceVisit, bob as owner, fixture, id, native, origin } from "./desktopFixture.mjs";
import { directoryHost } from "./memberDirectoryHost.mjs";

// Its hooks would catch the imports of the fixture above.
const { alice, bob, message, page, refused, thread, threads, time } = await import("./threadsFixture.mjs");

const starter = { id: "fmsg-1", authorId: alice, content: "Only for us", createdAt: time };
const open = more => thread(1, { visibility: "public", ...more });
const source = (number = 7, more) => ({ id: "msg-" + number, authorId: bob, content: "Who can\nrepair <@12> this?", createdAt: time, ...more });
const history = (row, more) => ({ messages: [row], authors: [row.authorId], nextCursor: null, canManage: false, change: "0", updated: [], deleted: [], reset: false, ...more });

async function signedIn(t, { answer, metadata = () => {}, kind = "text" }) {
    const directory = directoryHost();
    directory.members = [self, owner].map(id => ({ id, roleIds: [] }));
    directory.head = { ...directory.head, owner, channels: directory.head.channels.map(channel => channel.id === "general" ? { ...channel, type: kind } : channel) };
    const host = fixture(t, { historyPagination: true, threads: answer, memberMessages: answer, directory: ({ path }) =>
        [200, directory.answer(new URL(path, origin).searchParams.get("known") ?? undefined)] });
    host.metadata.messageThreads = { version: 1 };
    metadata(host.metadata);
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
        community, sent: () => host.requests.slice(before).map(({ method, path, body }) => [method, path.replace("/v1/communities/retro/", ""), body]),
        history: () => native.history(event, ...room, aliceVisit),
        list: visibility => native.forumList(event, ...room, aliceVisit, { visibility }),
        post: input => native.forumPost(event, ...room, input, aliceVisit)
    };
}
const start = more => ({ nonce: "n", title: "Repairs 1", tags: [], content: "Only for us", visibility: "public", ...more });

// The wire has the members of the signed-in client.
const mine = more => open({ authorId: self, ...more }), secret = more => thread(1, { authorId: self, ...more }), said = { ...starter, authorId: self };

test("a page is asked for the threads of its messages, and only a public one of the same message and channel gets through", async t => {
    let answer;
    const member = await signedIn(t, { answer: () => [200, answer] });
    assert.deepEqual(member.community.messageThreads, { version: 1 });
    for (const more of [{}, { autoArchive: 1440 }]) {
        answer = history(source(7, { thread: mine({ sourceId: "msg-7", ...more }) }));
        assert.deepEqual((await member.history()).messages[0].thread, mine({ sourceId: "msg-7", ...more }));
    }
    answer = history(source());
    assert.equal("thread" in (await member.history()).messages[0], false);
    assert.deepEqual(member.sent()[0], ["GET", "channels/general/messages?with=threads", undefined]);
    const from = { sourceId: "msg-7" };
    for (const wrong of [null, mine(), mine({ sourceId: "msg-8" }), mine({ sourceId: 7 }), secret(from), { ...mine(from), visibility: "private" }, { ...mine(from), invitable: true },
        mine({ ...from, channelId: "other" }), mine({ ...from, tags: ["bug"] }), mine({ ...from, autoArchive: 61 }), mine({ ...from, extra: 1 })]) {
        answer = history(source(7, { thread: wrong }));
        await assert.rejects(member.history(), undefined, JSON.stringify(wrong));
    }
});

test("a start names its message, and its refusals are told apart", async t => {
    const answers = [];
    const member = await signedIn(t, { answer: () => answers.shift() });
    answers.push([200, { thread: mine(), starter: said }], [409, {}], [404, {}], [429, { error: "Too Many Requests" }], [403, {}]);
    assert.equal((await member.post(start({ source: "msg-7" }))).thread.id, "thread-1");
    assert.deepEqual([await member.post(start({ source: "msg-7" })), await member.post(start({ source: "msg-7" })), await member.post(start({ source: "msg-7" }))],
        ["taken", "missing", "full"]);
    await assert.rejects(member.post(start({ source: "msg-7" })), /HTTP status 403/);
    assert.deepEqual(member.sent()[0], ["POST", "forums/general/threads", start({ source: "msg-7" })]);
    const sent = member.sent().length;
    for (const wrong of [{ source: "msg-07" }, { source: 7 }, { source: undefined }, { source: "msg-7", visibility: "private" }]) await assert.rejects(member.post(start(wrong)));
    assert.equal(member.sent().length, sent);
});

test("an announcement channel has public threads, each from a message, and only with the capability", async t => {
    let answer = [200, { thread: mine(), starter: said }];
    const member = await signedIn(t, { kind: "announcement", answer: () => answer });
    await member.post(start({ source: "msg-7" }));
    await assert.rejects(member.post(start()), /Invalid thread source/);
    answer = [200, { threads: [{ thread: mine(), starter: said }], nextCursor: null }];
    assert.equal((await member.list("public")).threads.length, 1);
    answer = [200, { threads: [{ thread: secret(), starter: said }], nextCursor: null }];
    await assert.rejects(member.list("private"));
    t.mock.restoreAll();
    for (const metadata of [data => { delete data.messageThreads; }, data => { data.messageThreads = { version: 2 }; }, data => { delete data.privateThreads; }]) {
        for (const kind of ["text", "announcement"]) {
            const older = await signedIn(t, { kind, metadata, answer: ({ path }) => path.includes("threads") ? assert.fail("The host must not be asked") : [200, history(source())] });
            assert.equal(older.community.messageThreads, undefined);
            await assert.rejects(older.post(start({ source: "msg-7" })));
            await older.history();
            assert.deepEqual(older.sent(), [["GET", "channels/general/messages", undefined]]);
            t.mock.restoreAll();
        }
    }
});

// The channel's messages are one button for each thing that can be done with a message.
function channel(options = {}) {
    let fields;
    const messages = options.messages ?? [source()], given = [];
    const view = threads({ ...options, server: { messageThreads: { version: 1 }, ...options.server }, stubs: ({ element }) => ({
        TextInput: props => { fields = props; return null; },
        Conversation: ({ threads, messageThreads }) => {
            given.push(messageThreads);
            return ["The channel", threads, messages.map(row => element("button", { onClick: () => messageThreads.start(row) }, "start " + row.id))];
        }
    }) });
    return Object.assign(view, { given: () => given.at(-1), fields: () => fields, posts: () => view.calls.filter(([name]) => name === "post").map(([, body]) => body) });
}

test("the form for a message shows it, takes its name from it and has nothing private", async () => {
    const view = channel({ server: { members: [{ id: alice, name: "Alice" }, { id: bob, name: "Bob", discordId: "12" }], memberMentions: { version: 1 } },
        answers: { post: () => { throw new Error("Community request timed out"); }, read: page(open()) } });
    await view.press("start msg-7");
    assert.match(view.ui.text(), /Bob.*Who can\nrepair @Bob this\?/);
    assert.deepEqual([view.fields().label, view.fields().placeholder, view.has("Only people you invite and moderators can see")], ["Thread Name (Optional)", "Who can repair @Bob this?", false]);
    await view.write('"Who can repair @Bob this?"', "I can");
    await view.press("send");
    view.answers.post = { thread: open(), starter };
    await view.press("send");
    const body = { title: "Who can repair @Bob this?", tags: [], content: "I can", visibility: "public", source: "msg-7" }, [first, second] = view.posts();
    assert.deepEqual([first, { ...second, nonce: undefined }], [second, { ...body, nonce: undefined }], "A retry must be the same thread");
    assert.equal(view.text("messages"), "Only for us");
});

test("the name from a message is short and has no characters that a name can't have", () => {
    const { threadName } = threads().ui.load("MessageThread.tsx", "threadName");
    const names = [["a".repeat(41), "a".repeat(39) + "…"], ["😀".repeat(40), "😀".repeat(40)], ["\u202eabc\u2028def\t", "abc def"], ["", "New Thread"]];
    for (const [content, expected] of names) assert.equal(threadName(source(1, { content })), expected);
    assert.equal(threadName(source(1, { content: "", poll: {} })), "New Thread");
});

test("each message keeps its own text, and what was written for a private thread stays out of them", async () => {
    const view = channel({ messages: [source(7), source(8)], answers: { post: "taken" } });
    await view.press("Threads");
    await view.press("Create");
    await view.press("Only people you invite and moderators can see");
    view.fields().onChange("Secret");
    await view.write('"New Thread"', "Only for us");
    await view.press("Back to #general");
    await view.press("start msg-7");
    assert.ok(!/Secret|Only for us/.test(view.ui.text()) && !view.fields().value, "A private text must not come back in a public form");
    view.fields().onChange("Seven");
    await view.ui.settle();
    await view.write('"Seven"', "For seven");
    await view.press("Back to #general");
    await view.press("start msg-8");
    assert.equal(view.fields().value, "");
    await view.press("Back to #general");
    await view.press("start msg-7");
    assert.deepEqual([view.fields().value, view.ui.find('"Seven"').props.value], ["Seven", "For seven"]);
    for (const [answer, text] of [["taken", /already has a thread/], ["missing", /Original message was deleted/], ["full", /maximum number of active threads/], [() => { throw refused; }, /permission to create public/]]) {
        view.answers.post = answer;
        await view.press("send");
        assert.match(view.ui.text(), text);
        assert.equal(view.ui.find('"Seven"').props.value, "For seven");
    }
});

test("a started thread empties its own form only, and a late answer leaves the member where they went", async () => {
    const answer = Promise.withResolvers();
    const view = channel({ messages: [source(7), source(8)], answers: { post: () => answer.promise, read: page(open()) } });
    await view.press("start msg-7");
    view.fields().onChange("Seven");
    await view.ui.settle();
    await view.write('"Seven"', "For seven");
    await view.press("send");
    await view.press("Back to #general");
    await view.press("start msg-8");
    view.fields().onChange("Eight");
    await view.ui.settle();
    answer.resolve({ thread: open({ title: "Seven" }), starter });
    await view.ui.settle();
    assert.equal(view.fields().value, "Eight");
    assert.equal(view.text("messages"), undefined, "The started thread must not open over another form");
    await view.press("Back to #general");
    await view.press("start msg-7");
    assert.equal(view.fields().value, "");
    assert.ok(!view.ui.text().includes("For seven"));
});

test("who may start and see threads at messages depends on the host, the channel and a timeout", async () => {
    const offered = options => { const view = channel(options); const given = view.given(); return [!!given?.start, !!given, view.has("Threads")]; };
    assert.deepEqual(offered(), [true, true, true]);
    assert.deepEqual(offered({ server: { timedOutUntil: 1 } }), [false, true, true]);
    assert.deepEqual(offered({ server: { messageThreads: undefined } }), [false, false, true]);
    assert.deepEqual(offered({ channel: { type: "announcement" } }), [true, true, true]);
    assert.deepEqual(offered({ channel: { type: "announcement" }, server: { messageThreads: undefined } }), [false, false, false]);
    const view = channel({ channel: { type: "announcement" } });
    await view.press("Threads");
    await view.press("Older Threads");
    assert.equal(view.has("Create"), false, "There a thread needs a message");
    assert.deepEqual(new Set(view.calls.map(([, , { visibility }]) => visibility)), new Set(["public"]));
    assert.match(view.ui.text(), /There are no threads/);
});

test("the card below a message opens its thread", async () => {
    const view = threads({ answers: { read: page(open(), [message(2)]) }, server: { messageThreads: { version: 1 } },
        stubs: ui => {
            const { ThreadCard } = ui.load("MessageThread.tsx", "ThreadCard", { ThreadIcon: () => null });
            return { Conversation: ({ messageThreads }) => ui.element(ThreadCard, { thread: open({ sourceId: "msg-7" }), open: messageThreads.open }) };
        } });
    await view.press("Repairs 1See Thread ›");
    assert.equal(view.text("messages"), "Only for us|Text 2");
});

test("toolbar and menu offer one of starting and viewing the thread of a message", () => {
    const shown = (row, actions) => {
        let handlers;
        const ui = threads().ui, { DiscordMessage } = ui.load("DiscordMessage.tsx", "DiscordMessage", {
            ChatMessage: ({ intercord }) => intercord.buttons, getUserSettingLazy: () => ({ useSetting: () => false }), findByPropsLazy: () => ({}),
            findByCodeLazy: () => record => record, findComponentByCodeLazy: () => ({ label, onClick }) => ui.element("button", { "aria-label": label, onClick }),
            IconUtils: { getDefaultAvatarURL: () => "avatar" }, getIntlMessage: name => name, openMessageMenu: (_event, given) => { handlers = given; }
        });
        ui.render(DiscordMessage, { ids: { message: (_channel, id) => id, member: id => id }, channel: { id: "1" }, message: row, groupId: row.id, find() {}, actions: { self: alice, async remove() {}, ...actions } });
        ui.find("MORE").props.onClick({ target: { closest: () => null } });
        const labels = ["Create Thread", "View Thread"].filter(label => ui.find(label));
        for (const label of labels) ui.find(label).props.onClick();
        return [labels, !!handlers.startThread];
    };
    const calls = [], all = { threads: { start: row => calls.push(row.id), open: row => calls.push(row.id) } };
    assert.deepEqual(shown(source(), all), [["Create Thread"], true]);
    assert.deepEqual(shown(source(7, { thread: open() }), all), [["View Thread"], false]);
    assert.deepEqual(shown(source(), { threads: { open() {} } }), [[], false]);
    assert.deepEqual(shown(source(), {}), [[], false]);
    assert.deepEqual(calls, ["msg-7", "thread-1"]);
});

test("a row that only gained a thread is drawn again, and editing the message keeps the thread", async () => {
    const { ui } = threads();
    const said = source(7, { authorId: alice }), answers = [said, { ...said, thread: open({ sourceId: "msg-7" }) }];
    let view;
    const { useHistory } = ui.load("history.ts", "useHistory", { refreshWhenShown: () => () => {}, api: {
        history: async () => { return { messages: [answers.length > 1 ? answers.shift() : answers[0]], authors: [alice], nextCursor: null }; },
        edit: async (...args) => ({ ...said, content: args[5], editedAt: time })
    } });
    const room = { address, server: { origin, id, members: [{ id: alice, name: "Alice" }] }, channel: { id: "general" }, session: { visit: "visit", memberId: alice, check() {} },
        revoked: assert.fail, refreshDirectory: { current() {} } };
    ui.render(() => { view = useHistory(room); return null; }, {});
    await ui.settle();
    assert.equal(view.messages[0].thread, undefined);
    view.refresh();
    await ui.settle();
    assert.equal(view.messages[0].thread?.id, "thread-1");
    // The answer to an edit has no thread, and the next read may be a minute away.
    answers[0] = Promise.withResolvers().promise;
    await view.edit(view.messages[0], "Fixed");
    await ui.settle();
    assert.deepEqual([view.messages[0].content, view.messages[0].thread?.id], ["Fixed", "thread-1"]);
});
