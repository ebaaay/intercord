import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime, modules } from "./componentRuntime.mjs";

const { ForbiddenResponse, UnauthorizedResponse } = modules["./chat"];

const alice = "m_" + "A".repeat(43), bob = "m_" + "B".repeat(43);
const at = "2026-01-02T03:04:05.000Z";
const tag = id => ({ id, name: id, required: false, restricted: false });
const forumChannel = (tags = [tag("bug")]) => ({
    id: "help", name: "Help", category: "Text channels", topic: "", type: "forum", canPost: true, canModerate: true,
    forum: { guidelines: "Read before posting.", tags }
});
const thread = (number, changes) => ({
    id: "thread-" + number, channelId: "help", title: "Thread " + number, authorId: alice, tags: [], starterId: "fmsg-" + number * 10,
    pinned: false, locked: false, archived: false, visibility: "public", createdAt: at, activityAt: at, ...changes
});
const message = (number, content = "Details") => ({ id: "fmsg-" + number, authorId: alice, content, createdAt: at });
const page = (...numbers) => ({
    threads: numbers.map(number => ({ thread: thread(number), starter: message(number * 10) })), nextCursor: null
});
const detail = (number, changes, ...replies) => ({ thread: thread(number, changes), messages: [message(number * 10), ...replies] });
const threadPage = (replies, nextCursor) => ({ thread: thread(1), starter: message(10), messages: replies.map(number => message(number, "Message " + number)), nextCursor });
const event = { preventDefault() {} };

function setup(globals) {
    const ended = [];
    const session = { visit: "visit", memberId: alice, id: "retro", origin: "https://host.test", domain: "host.test",
        disconnect: () => ended.push("disconnected"), check() {} };
    const directory = channel => ({
        id: session.id, origin: session.origin, domain: session.domain, name: "Retro", canSend: true, memberId: alice,
        members: [{ id: alice, name: "Alice" }, { id: bob, name: "Bob" }], channels: [channel]
    });
    const refresh = { current() {} };
    const room = channel => ({ ids: {}, address: "host.test", server: directory(channel), channel, session,
        revoked: session.disconnect, refreshDirectory: { current() {} }, forumRefresh: refresh });
    return { ended, session, directory, room, refresh, ui: createRuntime({ globals }) };
}

async function openForum(forum, globals) {
    const view = setup(globals);
    const { ui, room } = view;
    const { ForumConversation } = ui.load("ForumConversation.tsx", "ForumConversation", { forum });
    const show = channel => ui.render(ForumConversation, { room: room(channel), expanded: false, toggle() {} });
    show(forumChannel());
    await ui.settle();
    return {
        ...view, show,
        threads: () => ui.all(({ props }) => props.className === "ic-forum-thread"),
        title: () => ui.text(ui.all(({ type }) => type === "h2")[0]),
        async type(label, value) {
            ui.find(label).props.onChange({ target: { value } });
            await ui.settle();
        },
        async submit() {
            await ui.all(({ type }) => type === "form")[0].props.onSubmit(event);
            await ui.settle();
        },
        async press(button) {
            button.props.onClick();
            await ui.settle();
        }
    };
}

test("a denied forum write shows its error and reloads without ending the session", async () => {
    let locked = false, lists = 0;
    const forum = await openForum({
        forumList: async () => { lists++; return page(1); },
        forumThread: async () => detail(1, { locked }),
        forumReply: async () => { locked = true; throw new ForbiddenResponse("Reply denied"); },
        forumUpdate: async () => { locked = false; throw new ForbiddenResponse("Update denied"); },
        forumPost: async () => { throw new ForbiddenResponse("Post denied"); }
    });
    const { ui, ended } = forum;
    await forum.type("New thread title", "Title");
    await forum.type("Starter message", "Content");
    await forum.submit();
    assert.match(ui.text(), /Post denied/);
    assert.equal(lists, 2);

    await forum.press(forum.threads()[0]);
    await forum.type("Reply to thread", "Hello");
    await forum.submit();
    assert.match(ui.text(), /Reply denied/);
    assert.match(ui.text(), /This thread is locked\./);
    await forum.press(ui.button("Unlock"));
    assert.match(ui.text(), /Update denied/);
    assert.ok(ui.button("Lock"), "the thread was read again");
    assert.deepEqual(ended, []);
});

test("an unauthorized forum write still ends the session", async () => {
    const forum = await openForum({
        forumList: async () => page(1), forumThread: async () => detail(1),
        forumReply: async () => { throw new UnauthorizedResponse("401"); }
    });
    await forum.press(forum.threads()[0]);
    await forum.type("Reply to thread", "Hello");
    await forum.submit();
    assert.deepEqual(forum.ended, ["disconnected"]);
});

test("an open forum looks for new threads when nothing else happens, and a refresh keeps the list", async () => {
    const notices = [];
    const notice = () => new Promise(resolve => notices.push(resolve));
    let lists = 0, directories = 0, result = async () => ({ ...page(1), nextCursor: "vfc1.aa" });
    const { ui, session, directory } = setup();
    const { Session } = ui.load("Community.tsx", "Session", {
        api: { community: async () => { directories++; return directory(forumChannel()); } },
        forum: { forumList: (...args) => { lists++; return args[5].cursor ? Promise.resolve(page(2)) : result(); } },
        directoryLive: { watchDirectory: notice, nextDirectoryUpdate: notice, unwatchDirectory() {} }
    });
    ui.render(Session, { reads: new Map(), address: "host.test", accountId: "1", session, sidebar: {} });
    await ui.settle();
    const shown = () => ui.all(({ props }) => props.className === "ic-forum-thread").length;
    const before = [lists, directories];
    notices.shift()("idle");
    await ui.settle();
    assert.deepEqual([lists, directories], [before[0] + 1, before[1]], "only the forum is read");
    before[0]++;

    const pending = Promise.withResolvers();
    result = () => pending.promise;
    notices.shift()("refresh");
    await ui.settle();
    assert.equal(lists, before[0] + 1);
    assert.equal(shown(), 1);
    assert.equal(ui.button("Load more threads").props.disabled, true);
    ui.button("Load more threads").props.onClick();
    await ui.settle();
    assert.equal(lists, before[0] + 1, "an old cursor is not used during a refresh");
    pending.reject(new Error("offline"));
    await ui.settle();
    assert.match(ui.text(), /Can’t refresh forum threads/);
    assert.equal(shown(), 1);

    result = async () => page(1);
    notices.shift()("idle");
    await ui.settle();
    assert.equal(lists, before[0] + 2, "an idle notice retries a failed read");
    assert.doesNotMatch(ui.text(), /Can’t refresh forum threads/);
});

test("the community passes an idle notice on as idle, not as a change", async () => {
    const notices = [], notice = () => new Promise(resolve => notices.push(resolve));
    let lists = 0;
    const { ui, session, directory } = setup();
    const { Session } = ui.load("Community.tsx", "Session", {
        api: { community: async () => directory(forumChannel()) },
        forum: { forumList: async (...args) => { lists++; return args[5].cursor ? page(2) : { ...page(1), nextCursor: "vfc1.aa" }; } },
        directoryLive: { watchDirectory: notice, nextDirectoryUpdate: notice, unwatchDirectory() {} }
    });
    ui.render(Session, { reads: new Map(), address: "host.test", accountId: "1", session, sidebar: {} });
    await ui.settle();
    const shown = () => ui.all(({ props }) => props.className === "ic-forum-thread").length;
    ui.button("Load more threads").props.onClick();
    await ui.settle();
    const before = lists;
    // A change starts the list again. Quiet seconds leave a longer one alone.
    notices.shift()("idle");
    await ui.settle();
    assert.deepEqual([lists, shown()], [before, 2]);
    notices.shift()("refresh");
    await ui.settle();
    assert.deepEqual([lists, shown()], [before + 1, 1]);
});

test("a quiet check never drops loaded threads or runs in a hidden window", async () => {
    let lists = 0, more = async () => page(2);
    const document = { hidden: false };
    const forum = await openForum({
        forumList: (...args) => { lists++; return args[5].cursor ? more() : Promise.resolve({ ...page(1), nextCursor: "vfc1.aa" }); }
    }, { document });
    const { ui, refresh } = forum;
    const quiet = async () => { refresh.current(true); await ui.settle(); return lists; };
    assert.equal(await quiet(), 2);
    document.hidden = true;
    assert.equal(await quiet(), 2);
    document.hidden = false;

    const pending = Promise.withResolvers();
    more = () => pending.promise;
    ui.button("Load more threads").props.onClick();
    await ui.settle();
    assert.equal(await quiet(), 3, "a check would cancel the page that is loading");
    pending.resolve(page(2));
    await ui.settle();
    assert.equal(forum.threads().length, 2);
    assert.equal(await quiet(), 3);
    assert.equal(forum.threads().length, 2);

    // A notice still starts at the first page, and checks go on after it.
    refresh.current(false);
    await ui.settle();
    assert.equal(forum.threads().length, 1);
    assert.equal(await quiet(), 5);
});

test("nothing shows a quiet read, and a page that is asked for meanwhile wins", async () => {
    let quiet;
    const forum = await openForum({
        forumList: (...args) => args[5].cursor ? Promise.resolve(page(2)) : quiet ? quiet.promise : Promise.resolve({ ...page(1), nextCursor: "vfc1.aa" })
    });
    const { ui, refresh } = forum, more = () => ui.button("Load more threads");
    quiet = Promise.withResolvers();
    refresh.current(true);
    await ui.settle();
    // A disabled button would lose the keyboard focus.
    assert.equal(more().props.disabled, false);
    more().props.onClick();
    await ui.settle();
    assert.equal(forum.threads().length, 2);
    quiet.resolve(page(1));
    await ui.settle();
    assert.equal(forum.threads().length, 2);
});

test("a failed list is tried again quietly, also in a hidden window or behind more threads", async () => {
    let lists = 0, offline = false;
    const document = { hidden: true };
    const forum = await openForum({ forumList: async (...args) => {
        lists++;
        if (offline) throw new Error("offline");
        return args[5].cursor ? { ...page(2), nextCursor: "vfc1.bb" } : { ...page(1), nextCursor: "vfc1.aa" };
    } }, { document });
    const { ui, refresh } = forum;
    offline = true;
    refresh.current(false);
    await ui.settle();
    assert.match(ui.text(), /Can’t refresh forum threads/);
    const before = lists;
    refresh.current(true);
    await ui.settle();
    assert.equal(lists, before + 1);
    assert.match(ui.text(), /Can’t refresh forum threads/);
    offline = false;
    refresh.current(true);
    await ui.settle();
    assert.equal(lists, before + 2);
    assert.doesNotMatch(ui.text(), /Can’t refresh forum threads/);
});

test("quiet reads wait as long as the host says", async t => {
    let now = 1000;
    t.mock.method(performance, "now", () => now);
    let limited = false, lists = 0, threadReads = 0;
    const refusal = { rateLimited: { retryAfterMs: 45_000, slowmode: false } };
    const forum = await openForum({
        forumList: async () => { lists++; return limited ? refusal : page(1); },
        forumThread: async () => { threadReads++; return limited ? refusal : detail(1); }
    });
    const { ui, refresh } = forum;
    const quiet = async () => { refresh.current(true); await ui.settle(); };
    async function check(count) {
        limited = true;
        await quiet();
        const refused = count();
        now += 44_999;
        await quiet();
        assert.equal(count(), refused);
        // Whoever asks for it may always try.
        refresh.current(false);
        await ui.settle();
        assert.equal(count(), refused + 1);
        now += 44_999;
        await quiet();
        assert.equal(count(), refused + 1, "the new refusal counts");
        limited = false;
        now += 1;
        await quiet();
        assert.equal(count(), refused + 2);
        assert.doesNotMatch(ui.text(), /Can’t refresh/);
    }
    await check(() => lists);
    await forum.press(forum.threads()[0]);
    await check(() => threadReads);
});

// The longest wait that a host may name.
const hours = { rateLimited: { retryAfterMs: 21_600_000, slowmode: false } };

test("a refused page of older threads or replies also makes quiet reads wait", async () => {
    let limited = false, reads = 0;
    const answer = value => { reads++; return limited ? hours : value; };
    const forum = await openForum({
        forumList: async (...args) => answer(args[5].cursor ? page(2) : { ...page(1), nextCursor: "vfc1.aa" }),
        forumThread: async (...args) => answer(threadPage(args[6] ? [11, 12] : [13, 14], args[6] ? null : "older"))
    });
    const { ui, refresh } = forum;
    const quiet = async () => { const before = reads; refresh.current(true); await ui.settle(); return reads - before; };
    async function check(label) {
        assert.equal(await quiet(), 1);
        limited = true;
        await forum.press(ui.button(label));
        limited = false;
        assert.equal(await quiet(), 0);
    }
    await check("Load more threads");
    // The button is still there, and what it brings ends the wait.
    await forum.press(ui.button("Load more threads"));
    assert.equal(forum.threads().length, 2);
    refresh.current(false);
    await ui.settle();
    assert.equal(await quiet(), 1);

    await forum.press(forum.threads()[0]);
    await check("Load older replies");
    await forum.press(ui.all(({ type }) => type === "button").find(button => /older replies|Retry/i.test(ui.text(button))));
    assert.match(ui.text(), /Message 11/);
    assert.equal(await quiet(), 1);
});

test("an answer ends the wait, so an open forum does not stay without quiet reads", async () => {
    let answer, reads = 0;
    const read = usual => async (...args) => { reads++; return answer ? answer() : usual(...args); };
    const forum = await openForum({ forumList: read(() => ({ ...page(1), nextCursor: "vfc1.aa" })), forumThread: read(() => detail(1)) });
    const { ui, refresh } = forum;
    const reload = async idle => { const before = reads; refresh.current(idle); await ui.settle(); return reads - before; };
    // A notice reads the list behind an open thread as well.
    async function check(perNotice) {
        answer = () => hours;
        assert.equal(await reload(false), perNotice);
        assert.equal(await reload(true), 0);
        answer = undefined;
        // The reader presses Retry, or something else happens.
        assert.equal(await reload(false), perNotice);
        assert.equal(await reload(true), 1);
    }
    await check(1);
    // The same when it is more threads that arrive. The next failure is retried.
    answer = () => hours;
    await forum.press(ui.button("Load more threads"));
    answer = () => page(2);
    await forum.press(ui.button("Load more threads"));
    assert.equal(forum.threads().length, 2);
    answer = () => { throw new Error("offline"); };
    assert.equal(await reload(false), 1);
    answer = undefined;
    assert.equal(await reload(true), 1);

    await forum.press(forum.threads()[0]);
    await check(2);
});

test("a quiet retry of a thread leaves the message and its button in place", async () => {
    let answer = async () => detail(1);
    const forum = await openForum({ forumList: async () => page(1), forumThread: () => answer() });
    const { ui, refresh } = forum;
    await forum.press(forum.threads()[0]);
    answer = async () => { throw new Error("offline"); };
    refresh.current(false);
    await ui.settle();
    assert.match(ui.text(), /Can’t refresh this thread/);
    const pending = Promise.withResolvers();
    answer = () => pending.promise;
    refresh.current(true);
    await ui.settle();
    assert.match(ui.text(), /Can’t refresh this thread/);
    assert.ok(ui.button("Retry"));
    pending.resolve(detail(1));
    await ui.settle();
    assert.doesNotMatch(ui.text(), /Can’t refresh this thread/);
});

test("an open thread is read again when nothing else happens, and after a failure", async () => {
    let reads = 0, lists = 0, offline = false;
    const document = { hidden: false };
    const forum = await openForum({
        forumList: async () => { lists++; return page(1); },
        forumThread: async () => {
            reads++;
            if (offline) throw new Error("offline");
            return detail(1);
        }
    }, { document });
    const { ui, refresh } = forum;
    await forum.press(forum.threads()[0]);
    const settle = async idle => { refresh.current(idle); await ui.settle(); return reads; };
    const before = reads, listed = lists;
    assert.equal(await settle(true), before + 1);
    assert.equal(lists, listed, "the list behind the thread waits");
    document.hidden = true;
    assert.equal(await settle(true), before + 1);
    offline = true;
    assert.equal(await settle(false), before + 2);
    assert.match(ui.text(), /Can’t refresh this thread/);
    offline = false;
    assert.equal(await settle(true), before + 3);
    assert.doesNotMatch(ui.text(), /Can’t refresh this thread/);
});

test("a late moderator response does not reopen a thread the user left", async () => {
    const update = Promise.withResolvers();
    const forum = await openForum({
        forumList: async () => page(1, 2), forumUpdate: () => update.promise,
        forumThread: async (...args) => detail(Number(args[4].slice("thread-".length)))
    });
    const { ui } = forum;
    await forum.press(forum.threads()[0]);
    await forum.press(ui.button("Pin"));
    await forum.press(ui.button("Back to threads"));
    await forum.press(forum.threads()[1]);
    assert.equal(forum.title(), "Thread 2");
    update.resolve({ thread: thread(1, { pinned: true }) });
    await ui.settle();
    assert.equal(forum.title(), "Thread 2");
});

test("a removed or newly restricted tag leaves the forum filter and draft", async () => {
    const queries = [], posts = [];
    const forum = await openForum({
        forumList: async (...args) => { queries.push(args[5].tag); return page(); },
        forumPost: async (...args) => { posts.push([...args[4].tags]); throw new Error("offline"); }
    });
    const { ui } = forum;
    const boxes = () => ui.all(({ props }) => props.type === "checkbox").slice(0, -1);
    forum.show(forumChannel([tag("bug"), tag("old"), tag("staff")]));
    await forum.type("Filter by tag", "old");
    for (const box of boxes()) box.props.onChange();
    await ui.settle();
    assert.equal(boxes().filter(({ props }) => props.checked).length, 3);

    forum.show({ ...forumChannel([tag("bug"), { ...tag("staff"), restricted: true }]), canModerate: false });
    await ui.settle();
    assert.equal(ui.find("Filter by tag").props.value, "");
    assert.deepEqual(queries.slice(-2), ["old", undefined]);
    await forum.type("New thread title", "Title");
    await forum.type("Starter message", "Content");
    await forum.submit();
    assert.deepEqual(posts, [["bug"]]);
});

test("a slow older thread read cannot replace a newer one", async () => {
    for (const fail of [false, true]) {
        const slow = Promise.withResolvers();
        const answer = message(11, "My reply");
        const reads = [async () => detail(1), () => slow.promise, async () => detail(1, {}, answer)];
        const forum = await openForum({
            forumList: async () => page(1), forumThread: () => reads.shift()(),
            forumReply: async () => ({ thread: thread(1), message: answer })
        });
        const { ui, refresh } = forum;
        await forum.press(forum.threads()[0]);
        refresh.current();
        await ui.settle();
        await forum.type("Reply to thread", "My reply");
        await forum.submit();
        assert.match(ui.text(), /My reply/);
        if (fail) slow.reject(new Error("offline"));
        else slow.resolve(detail(1));
        await ui.settle();
        assert.match(ui.text(), /My reply/);
        assert.doesNotMatch(ui.text(), /Can’t refresh this thread/);
    }
});

test("recorded ownership consent only hides the action for its own revision", async () => {
    const { ui, room, session } = setup();
    const { Composer } = ui.load("Composer.tsx", "Composer");
    session.consentOwnership = async () => ({ memberId: alice, targetGeneration: 1, revision: 3 });
    const text = { id: "general", name: "general", type: "text", canSend: true };
    const show = revision => ui.render(Composer, {
        room: { ...room(text), ownership: { owner: bob, revision } }, people: [], draft: { text: "" }, update() {}, send() {}, sent() {}
    });
    show(3);
    for (const label of ["Consent to ownership", "Record consent", "Close"]) {
        ui.button(label).props.onClick();
        await ui.settle();
    }
    assert.equal(ui.button("Consent to ownership"), undefined);
    show(4);
    assert.ok(ui.button("Consent to ownership"));
    show(2); // The consent can be newer than the view that offered it.
    assert.equal(ui.button("Consent to ownership"), undefined);
});

test("the composer in an announcement channel follows the host's answer", () => {
    const { ui, room } = setup();
    const { Composer } = ui.load("Composer.tsx", "Composer");
    const show = channel => ui.render(Composer, {
        room: room({ id: "news", name: "news", type: "announcement", ...channel }), people: [], draft: { text: "", plain: true },
        update() {}, send() {}, sent() {}
    });
    show({ canSend: true });
    assert.equal(ui.all(({ type }) => type === "textarea").length, 1);
    assert.doesNotMatch(ui.text(), /You don’t have permission/);
    for (const canSend of [false, undefined]) {
        show({ canSend });
        assert.equal(ui.all(({ type }) => type === "textarea").length, 0);
        assert.match(ui.text(), /You don’t have permission to post announcements here/);
    }
    show({ type: "text", canSend: false });
    assert.match(ui.text(), /You don’t have permission to send messages in this channel/);
});

test("a refused post reads the permissions again, but other failures do not", async () => {
    // The last refusal has another cause, so the member may still post.
    for (const [status, reads, allowed] of [[403, 2, false], [503, 1, true], [403, 2, true]]) {
        const { ui, session, directory } = setup();
        session.ownership = async () => undefined;
        const news = { id: "news", name: "news", category: "News", topic: "", type: "announcement" };
        let communities = 0;
        const { Session } = ui.load("Community.tsx", "Session", {
            findComponentByCodeLazy: () => "discord-part", getUserSettingLazy: () => undefined,
            directoryLive: undefined, live: undefined,
            api: {
                community: async () => directory({ ...news, canSend: ++communities === 1 || allowed }),
                history: () => new Promise(() => {}),
                // The error as it arrives through desktop IPC.
                send: async () => { throw new Error("Error invoking remote method: Error: Unexpected HTTP status " + status); }
            }
        });
        ui.render(Session, { reads: new Map(), address: "host.test", accountId: "1", session, sidebar: {} });
        await ui.settle();
        const editor = () => ui.all(({ props }) => props.onSubmit)[0];
        editor().props.onChange(undefined, "Release day");
        await ui.settle();
        await editor().props.onSubmit();
        await ui.settle();
        assert.equal(communities, reads);
        assert.equal(!!ui.button("Retry"), allowed);
        assert.equal(/You don’t have permission to post announcements here/.test(ui.text()), !allowed);
        assert.equal(/Couldn’t confirm delivery/.test(ui.text()), status === 503);
        assert.equal(/This message wasn’t sent\. The community refused it/.test(ui.text()), status === 403 && allowed);
    }
});

test("the upload button follows the permission, and chosen files can still be removed without it", () => {
    const { ui, room } = setup();
    const { Composer } = ui.load("Composer.tsx", "Composer", {
        attachmentApi: {}, Tooltip: ({ children: [render] }) => render({})
    });
    const file = { file: new File(["hi"], "a.txt"), nonce: "f" };
    let draft = { text: "", plain: true };
    const show = canAttach => {
        const view = room({ id: "general", name: "general", type: "text", canSend: true, canAttach });
        view.server.messageAttachments = { version: 1 };
        ui.render(Composer, { room: view, people: [], draft, update(change) { draft = change(draft); }, send() {}, sent() {} });
    };
    for (const canAttach of [true, undefined]) {
        show(canAttach);
        assert.ok(ui.button("Attach files"));
    }
    show(false);
    assert.equal(ui.button("Attach files"), undefined);
    assert.doesNotMatch(ui.text(), /attach files/i);

    draft = { text: "With a file", plain: true, attachments: [file] };
    show(true);
    assert.equal(ui.button("Send with attachments").props.disabled, false);
    show(false);
    assert.match(ui.text(), /You can’t attach files in this channel/);
    assert.equal(ui.button("Attach files"), undefined);
    assert.equal(ui.button("Send with attachments"), undefined);
    assert.equal(ui.find("Send message").props.disabled, true);
    ui.find("Remove a.txt").props.onClick();
    show(false);
    assert.equal(ui.find("Send message").props.disabled, false);
    assert.doesNotMatch(ui.text(), /attach files/i);
});

test("a live notice offers consent again after someone else becomes the owner", async () => {
    const notices = [];
    const notice = () => new Promise(resolve => notices.push(resolve));
    const { ui, session, directory } = setup();
    let owner = { owner: bob, revision: 3, targets: [] };
    const reads = [];
    session.ownership = async background => { reads.push(!!background); return owner; };
    session.consentOwnership = async () => ({ memberId: alice, targetGeneration: 1, revision: 3 });
    const text = { id: "general", name: "general", category: "Text", topic: "", type: "text", canSend: true };
    const { Session } = ui.load("Community.tsx", "Session", {
        api: { community: async () => directory(text), history: () => new Promise(() => {}) },
        directoryLive: { watchDirectory: notice, nextDirectoryUpdate: notice, unwatchDirectory() {} }
    });
    ui.render(Session, { reads: new Map(), address: "host.test", accountId: "1", session, sidebar: {} });
    await ui.settle();
    for (const label of ["Consent to ownership", "Record consent", "Close"]) {
        ui.button(label).props.onClick();
        await ui.settle();
    }
    assert.equal(ui.button("Consent to ownership"), undefined);
    owner = { owner: "m_" + "C".repeat(43), revision: 4, targets: [] };
    reads.length = 0;
    notices.shift()("refresh");
    await ui.settle();
    assert.deepEqual(reads, [true]);
    assert.ok(ui.button("Consent to ownership"));
});

test("slowmode ignores input that is not a number", async () => {
    const { ui } = setup();
    const { ChannelSettings } = ui.load("ChannelSettings.tsx", "draft");
    const saved = [];
    const channel = { id: "general", name: "general", type: "text", parentId: null, topic: null, slowmode: 5 };
    ui.render(ChannelSettings, { modal: {}, session: {
        ownerChannels: async () => ({ revision: 0, channels: [channel] }),
        replaceChannels: async (_revision, [edit]) => { saved.push(edit.slowmode); return { state: "unavailable" }; }
    } });
    await ui.settle();
    const field = () => ui.find("Channel general slowmode").props;
    for (const [value, shown] of [["5s", "5"], ["-5", "5"], ["1e3", "5"], ["", "0"], ["21600", "21600"]]) {
        field().onChange(value);
        await ui.settle();
        assert.equal(field().value, shown);
    }
    ui.button("Save channel settings").props.onClick();
    await ui.settle();
    assert.deepEqual(saved, [21600]);
});
