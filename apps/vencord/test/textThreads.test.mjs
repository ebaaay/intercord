import assert from "node:assert/strict";
import test from "node:test";

import { alice, bob, message, page, refused, thread, threads } from "./threadsFixture.mjs";

test("the list shows both kinds, older ones only on request, and opens a thread in place of the channel", async () => {
    const view = threads({ answers: { read: page(thread(1), [message(2), message(3)]) } });
    view.lists.private = [thread(1)];
    view.lists.public = [thread(2, { visibility: "public" })];
    view.lists["private-older"] = [thread(3, { archived: true })];
    await view.press("Threads");
    assert.match(view.ui.text(), /Private Threads.*Repairs 1.*Public Threads.*Repairs 2/);
    assert.ok(!view.ui.text().includes("Repairs 3"));
    assert.deepEqual(view.calls.map(([, , options]) => options), [{ sort: "latest", visibility: "private" }, { sort: "latest", visibility: "public" }]);
    await view.press("Older Threads");
    assert.match(view.ui.text(), /Repairs 3/);
    view.lists.private = [];
    await view.refresh();
    assert.ok(!view.ui.text().includes("Repairs 1"), "A new answer without the thread must take it away");
    view.lists.private = [thread(1)];
    await view.press("Threads");
    await view.open(thread(1));
    assert.equal(view.text("messages"), "Only for us|Text 2|Text 3");
    assert.ok(!view.ui.text().includes("The channel"));
    assert.equal(view.room.covered.current, true);
    await view.press("Back to #general");
    assert.match(view.ui.text(), /The channel/);
    assert.equal(view.room.covered.current, false);
});

test("an open list drops a lost private thread within seconds, also below the first page", async () => {
    const row = about => ({ thread: about, starter: message(1, "Only for us", about.authorId) }), cursor = "vfc1." + "ab".repeat(30);
    let second = [thread(2), thread(3)];
    const view = threads({ answers: { list: (_visit, { visibility, cursor: after }) => visibility === "public" ? { threads: [], nextCursor: null }
        : after ? { threads: second.map(row), nextCursor: null } : { threads: [row(thread(1)), row(thread(2))], nextCursor: cursor } } });
    await view.press("Threads");
    second = [thread(3)];
    await view.press("Load more threads");
    assert.match(view.ui.text(), /Repairs 1.*Repairs 2.*Repairs 3/);
    // A thread moved between the pages, one was lost and one is new.
    second = [thread(2), thread(4)];
    await view.every(5000);
    assert.match(view.ui.text(), /Repairs 1.*Repairs 2.*Repairs 4/);
    assert.ok(!view.ui.text().includes("Repairs 3"));
    assert.equal(view.ui.text().split("Repairs 2").length, 2);
    // One question at a time, however slow the host is, and none from a hidden window.
    const slow = Promise.withResolvers(), before = view.calls.length;
    view.answers.list = () => slow.promise;
    await view.every(5000);
    await view.every(5000);
    assert.equal(view.calls.length, before + 1);
    slow.resolve({ threads: [], nextCursor: null });
    await view.ui.settle();
    assert.ok(!view.ui.text().includes("Repairs"));
    await view.every(5000);
    assert.equal(view.calls.length, before + 1, "Without a private title there is nothing to hurry for");
});

test("without the capability, a sign-in or a text channel there is no button and no request", async () => {
    for (const options of [{ server: { privateThreads: undefined } }, { room: { session: undefined } }, { channel: { type: "announcement" } }]) {
        const view = threads(options);
        await view.refresh();
        assert.deepEqual([view.has("Threads"), view.calls.length], [false, 0]);
    }
    // It goes away with the capability, also from an open thread.
    const view = threads({ answers: { read: page(thread(1)) } });
    view.lists.private = [thread(1)];
    await view.open(thread(1));
    view.render({ server: { ...view.room.server, privateThreads: undefined } });
    await view.ui.settle();
    assert.deepEqual([view.has("Threads"), view.text("messages"), /Repairs/.test(view.ui.text())], [false, undefined, false]);
});

test("a thread that the member has lost leaves nothing on the screen", async () => {
    const lose = {
        "the notice": view => view.notice("gone"), "the next read": view => { view.answers.read = "missing"; return view.refresh(); },
        "the read after a notice": view => { view.answers.read = "missing"; return view.notice("refresh"); }
    };
    for (const [by, lost] of Object.entries(lose)) {
        const view = threads({ answers: { read: page(thread(1), [message(2)]) } });
        view.lists.private = [thread(1)];
        await view.open(thread(1));
        await view.write('"Repairs 1"', "Not sent");
        assert.equal(view.text("announced"), "fmsg-1,fmsg-2");
        const before = view.calls.length;
        await lost(view);
        assert.match(view.ui.text(), /The channel/, by);
        assert.ok(!/Repairs|Only for us|Text 2|fmsg/.test(view.ui.text()), by);
        assert.ok(by !== "the notice" || !view.calls.slice(before).some(([name]) => name === "read"), "A notice of the loss must not wait for another read");
        assert.ok(view.calls.some(([name]) => name === "unwatch"));
        assert.equal(view.state.menus, 1, "A menu of its messages must close");
        // Its unsent text went with it.
        view.answers.read = page(thread(1));
        await view.open(thread(1));
        assert.equal(view.ui.find('"Repairs 1"').props.value, "");
        assert.equal(view.state.lost, 0);
    }
});

test("an answer that was on its way when the thread was lost or left changes nothing", async () => {
    const late = Promise.withResolvers();
    const view = threads({ answers: { read: page(thread(1)) } });
    view.lists.private = [thread(1)];
    await view.open(thread(1));
    view.answers.read = () => late.promise;
    await view.notice("refresh");
    await view.notice("gone");
    late.resolve(page(thread(1), [message(9, "Too late")]));
    await view.ui.settle();
    assert.match(view.ui.text(), /The channel/);
    assert.ok(!view.ui.text().includes("Too late"));
});

test("the last answer that was asked for wins, and a failed read keeps the thread with a Retry", async () => {
    const slow = Promise.withResolvers();
    const view = threads({ answers: { read: page(thread(1)) } });
    view.lists.private = [thread(1)];
    await view.open(thread(1));
    view.answers.read = () => slow.promise;
    await view.notice("refresh");
    view.answers.read = page(thread(1), [message(2), message(3)]);
    await view.notice("refresh");
    slow.resolve(page(thread(1), [message(2)]));
    await view.ui.settle();
    assert.equal(view.text("messages"), "Only for us|Text 2|Text 3");
    view.answers.read = () => { throw new Error("Could not reach a public HTTPS host"); };
    await view.refresh();
    assert.match(view.ui.text(), /Can’t refresh this thread/);
    assert.equal(view.text("messages"), "Only for us|Text 2|Text 3");
    view.answers.read = page(thread(1), [message(2), message(3), message(4)]);
    await view.press("Retry");
    assert.equal(view.text("messages"), "Only for us|Text 2|Text 3|Text 4");
});

test("an idle client reads an announced thread once a minute, and at once after a lost connection", async () => {
    const view = threads({ answers: { read: page(thread(1)) } });
    view.lists.private = [thread(1)];
    await view.open(thread(1));
    const reads = () => view.calls.filter(([name]) => name === "read").length;
    await view.notice("refresh");
    const before = reads();
    await view.refresh(true);
    assert.equal(reads(), before);
    view.pass(60_000);
    await view.refresh(true);
    assert.equal(reads(), before + 1);
    await view.notice("offline");
    await view.refresh(true);
    assert.equal(reads(), before + 2, "Without notices the idle reads go on");
    await view.refresh(false);
    assert.equal(reads(), before + 3);
    view.document.hidden = true;
    await view.refresh(false);
    assert.equal(reads(), before + 3);
});

test("a reply shows once, also when its answer got lost or an older read ends after it", async () => {
    const view = threads({ answers: { read: page(thread(1)), reply: () => { throw new Error("Community request timed out"); } } });
    view.lists.private = [thread(1)];
    await view.open(thread(1));
    await view.write('"Repairs 1"', "Here");
    await view.press("send");
    assert.equal(view.text("failed"), "unclear");
    const stale = Promise.withResolvers();
    view.answers.read = () => stale.promise;
    await view.notice("refresh");
    view.answers.read = page(thread(1), [message(2, "Here")]);
    view.answers.reply = { thread: thread(1), message: message(2, "Here") };
    await view.press("send");
    stale.resolve(page(thread(1)));
    await view.ui.settle();
    assert.equal(view.text("messages"), "Only for us|Here");
    const [first, second] = view.calls.filter(([name]) => name === "reply").map(([, , body]) => body);
    assert.deepEqual(second, first, "The same text must keep its nonce");
    assert.equal(view.ui.find('"Repairs 1"').props.value, "");
});

test("older replies go in above, and the first message only once they are all there", async () => {
    const view = threads({ answers: { read: (_id, _visit, cursor) => cursor ? page(thread(1), [message(2), message(3)]) : page(thread(1), [message(4), message(5)], "ftc1.x") } });
    view.lists.private = [thread(1)];
    await view.open(thread(1));
    assert.equal(view.text("messages"), "Text 4|Text 5");
    await view.press("older idle");
    assert.equal(view.text("messages"), "Only for us|Text 2|Text 3|Text 4|Text 5");
    assert.ok(view.has("older end"));
});

test("closing again after an unclear close that took place is a new change", async () => {
    const view = threads({ answers: { read: page(thread(1)), update: () => { throw new Error("Community request timed out"); } } });
    view.lists.private = [thread(1)];
    await view.open(thread(1));
    await view.press("Thread Actions");
    view.answers.read = page(thread(1, { archived: true }));
    await view.press("Close Thread");
    // An answer opens it again.
    view.answers.read = page(thread(1), [message(2)]);
    await view.notice("refresh");
    view.answers.update = { thread: thread(1, { archived: true }) };
    await view.press("Close Thread");
    const [first, second] = view.calls.filter(([name]) => name === "update").map(([, , { nonce }]) => nonce);
    assert.notEqual(first, second, "The old nonce would only bring back its old answer");
});

test("a new thread needs a name, says what is refused and keeps the text", async () => {
    let fields;
    const view = threads({ answers: { post: () => { throw refused; } }, stubs: { TextInput: props => { fields = props; return props.error; } } });
    await view.press("Threads");
    await view.press("Create");
    await view.write('"New Thread"', "Who can help?");
    await view.press("send");
    assert.match(view.ui.text(), /Thread Name is required/);
    assert.equal(view.calls.filter(([name]) => name === "post").length, 0);
    fields.onChange("  Repairs 1 ");
    await view.ui.settle();
    await view.press("Only people you invite and moderators can see");
    assert.match(view.ui.text(), /@mentioning them/);
    await view.press("send");
    assert.match(view.ui.text(), /permission to create private threads here/);
    assert.equal(view.text("failed"), "refused");
    view.answers.post = "full";
    await view.press("send");
    assert.match(view.ui.text(), /most open private threads/);
    assert.equal(view.text("failed"), "refused");
    view.answers.post = () => { throw new Error("Community request timed out"); };
    await view.press("send");
    view.answers.post = { thread: thread(1), starter: message(1) };
    view.answers.read = page(thread(1));
    await view.press("send");
    const posts = view.calls.filter(([name]) => name === "post").map(([, body]) => body);
    assert.deepEqual(posts.map(({ nonce: _, ...body }) => body), Array(4).fill({ title: "Repairs 1", tags: [], content: "Who can help?", visibility: "private" }));
    assert.equal(posts[3].nonce, posts[2].nonce, "A lost answer must not start a second thread");
    assert.equal(view.text("messages"), "Only for us", "The new thread must open");
});

test("another name or kind after a lost answer is another thread", async () => {
    let fields;
    const view = threads({ answers: { post: () => { throw new Error("Community request timed out"); } }, stubs: { TextInput: props => { fields = props; return null; } } });
    await view.press("Threads");
    await view.press("Create");
    fields.onChange("One");
    await view.write('"New Thread"', "Text");
    await view.press("send");
    fields.onChange("Two");
    await view.ui.settle();
    await view.press("send");
    await view.press("Only people you invite and moderators can see");
    await view.press("send");
    assert.equal(new Set(view.calls.filter(([name]) => name === "post").map(([, { nonce }]) => nonce)).size, 3);
});

test("leaving the form keeps its name and kind with the text, so a private text stays private and a retry is the same thread", async () => {
    let fields;
    const view = threads({ answers: { post: () => { throw new Error("Community request timed out"); } }, stubs: { TextInput: props => { fields = props; return null; } } });
    const kind = "Only people you invite and moderators can see", again = async () => {
        await view.press("Threads");
        await view.press("Create");
    };
    await again();
    fields.onChange("Repairs 1");
    await view.ui.settle();
    await view.press(kind);
    await view.write('"Repairs 1"', "Only for us");
    await view.press("send");
    await view.press("Back to #general");
    await again();
    assert.deepEqual([fields.value, view.ui.button(kind).props["aria-checked"], view.ui.find('"Repairs 1"').props.value], ["Repairs 1", true, "Only for us"]);
    // Left while the answer is on its way: the channel stays, and the next form is empty.
    const late = Promise.withResolvers();
    view.answers.post = () => late.promise;
    await view.press("send");
    await view.press("Back to #general");
    late.resolve({ thread: thread(1), starter: message(1) });
    await view.ui.settle();
    assert.match(view.ui.text(), /The channel/);
    await again();
    assert.deepEqual([fields.value, view.ui.button(kind).props["aria-checked"], view.ui.find('"New Thread"').props.value], ["", false, ""]);
    const [first, second] = view.calls.filter(([name]) => name === "post").map(([, body]) => body);
    assert.deepEqual([second, second.visibility], [first, "private"]);
});

test("no error, lost capability or quick change sends a private text to everybody", async () => {
    const view = threads({ answers: { post: () => { throw refused; } }, stubs: { TextInput: props => { view.fields = props; return null; } } });
    const kind = "Only people you invite and moderators can see", ticked = () => view.ui.button(kind).props["aria-checked"];
    await view.press("Threads");
    await view.press("Create");
    // Both changes come from the same drawing of the form, and the second must not undo the first.
    const { onChange } = view.fields;
    view.ui.button(kind).props.onClick();
    onChange("Repairs 1");
    await view.ui.settle();
    assert.equal(ticked(), true);
    await view.write('"Repairs 1"', "Only for us");
    for (const post of [() => { throw refused; }, { autoModMessage: "Blocked" }, () => { throw new Error("Member request failed"); }]) {
        view.answers.post = post;
        await view.press("send");
        assert.equal(ticked(), true);
    }
    view.answers.post = "full";
    await view.press("send");
    // The host loses the capability with the form open, and gets it back.
    view.render({ server: { ...view.room.server, privateThreads: undefined } });
    await view.ui.settle();
    assert.ok(!view.ui.text().includes(kind));
    view.render();
    await view.ui.settle();
    assert.deepEqual([ticked(), view.ui.find('"Repairs 1"').props.value], [true, "Only for us"]);
    await view.press("send");
    // Another channel, account or sign-in begins with an empty form.
    view.ui.render(() => null, {});
    view.render();
    await view.press("Threads");
    await view.press("Create");
    assert.deepEqual([ticked(), view.fields.value, view.ui.find('"New Thread"').props.value], [false, "", ""]);
    const posts = view.calls.filter(([name]) => name === "post").map(([, body]) => [body.content, body.visibility]);
    assert.deepEqual(posts, Array(5).fill(["Only for us", "private"]));
});

test("a click that the message box still had from before counts with the kind that is on the screen", async () => {
    const view = threads({ answers: { post: { thread: thread(1), starter: message(1) }, read: page(thread(1)) }, stubs: { TextInput: props => { view.fields = props; return null; } } });
    await view.press("Threads");
    await view.press("Create");
    view.fields.onChange("Repairs 1");
    await view.ui.settle();
    await view.write('"Repairs 1"', "Only for us");
    const old = view.ui.button("send").props.onClick;
    await view.press("Only people you invite and moderators can see");
    old();
    await view.ui.settle();
    assert.equal(view.calls.find(([name]) => name === "post")[1].visibility, "private");
});

test("only who may close or lock a thread is offered it, and a repeated change keeps its nonce", async () => {
    const offered = async (about, server) => {
        const view = threads({ server, answers: { read: page(about) } });
        view.lists.private = [about];
        await view.open(about);
        if (!view.has("Thread Actions")) return [];
        await view.press("Thread Actions");
        return ["Close Thread", "Open Thread", "Lock Thread", "Unlock Thread"].filter(view.has);
    };
    assert.deepEqual(await offered(thread(1)), ["Close Thread"]);
    assert.deepEqual(await offered(thread(1, { locked: true })), []);
    assert.deepEqual(await offered(thread(1, { authorId: bob })), []);
    assert.deepEqual(await offered(thread(1, { authorId: bob, locked: true, archived: true }), { ownerId: alice }), ["Open Thread", "Unlock Thread"]);
    assert.deepEqual(await offered(thread(1, { authorId: bob }), { members: [{ id: alice, name: "Alice", roles: [{ administrator: true }] }] }), ["Close Thread", "Lock Thread"]);
    assert.deepEqual(await offered(thread(1), { ownerId: alice, timedOutUntil: 1 }), []);

    const view = threads({ server: { ownerId: alice }, answers: { read: page(thread(1)), update: () => { throw new Error("Community request timed out"); } } });
    view.lists.private = [thread(1)];
    await view.open(thread(1));
    await view.press("Thread Actions");
    await view.press("Lock Thread");
    assert.match(view.toasts.pop(), /Couldn’t confirm the change/);
    view.answers.update = { thread: thread(1, { locked: true }) };
    view.answers.read = page(thread(1, { locked: true }));
    await view.press("Lock Thread");
    const [first, second] = view.calls.filter(([name]) => name === "update").map(([, , body]) => body);
    assert.deepEqual([first, second.locked], [second, true]);
    assert.match(view.ui.text(), /This thread has been locked/);
    assert.equal(view.ui.find('"Repairs 1"'), undefined, "Nobody writes in a locked thread");
    view.answers.update = () => { throw refused; };
    await view.press("Unlock Thread");
    assert.match(view.toasts.pop(), /don’t have permission/);
});

test("leaving a thread for its channel keeps the unsent text of the thread and of a new one", async () => {
    const leaveThread = { current() {} };
    const view = threads({ room: { leaveThread }, answers: { read: page(thread(1)) } });
    view.lists.private = [thread(1)];
    const leave = async () => {
        leaveThread.current();
        await view.ui.settle();
        assert.match(view.ui.text(), /The channel/);
        assert.equal(view.room.covered.current, false);
    };
    await view.open(thread(1));
    await view.write('"Repairs 1"', "Not sent");
    await leave();
    await view.open(thread(1));
    assert.equal(view.ui.find('"Repairs 1"').props.value, "Not sent");
    await leave();
    await view.press("Threads");
    await view.press("Create");
    await view.write('"New Thread"', "A new one");
    await leave();
    await view.press("Threads");
    await view.press("Create");
    assert.equal(view.ui.find('"New Thread"').props.value, "A new one");
});
