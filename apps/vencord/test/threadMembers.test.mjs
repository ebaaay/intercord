import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";
import { alice, bob, page, refused, thread, threads, time } from "./threadsFixture.mjs";

const carol = "m_" + "C".repeat(43), sealed = "s".repeat(48);
const people = [{ id: alice, name: "Alice" }, { id: bob, name: "Bob" }, { id: carol, name: "Carol" }];
const inside = (ids, more) => ({ members: ids.map(id => ({ id, addedAt: time })), canAdd: true, canRemove: true, ...more });
const lost = () => { throw new Error("Community request timed out"); };

async function opened({ about = thread(1), answers, ...options } = {}) {
    const view = threads({
        ...options, server: { members: people, ...options.server },
        answers: { read: page(about), members: inside([alice]), membership: { membership: sealed }, change: "changed", ...answers },
        stubs: {
            MemberAvatar: () => null, ColoredName: ({ member }) => member.name, TextInput: () => null, openModal: make => { view.modal = make({ onClose() { view.modal = undefined; } }); return "modal"; },
            closeModal() { view.modal = undefined; }, Modal: () => null
        }
    });
    view.lists.private = [about];
    await view.open(about);
    view.changes = () => view.calls.filter(([name]) => name === "change").map(call => [call[3], call[4], call[5].membership, call[5].requestId]);
    view.count = name => view.calls.filter(([called]) => called === name).length;
    return view;
}

test("the member list has only who is in the thread, and is read again with each notice", async () => {
    const view = await opened();
    assert.equal(view.text("people"), "Alice");
    assert.match(view.ui.text(), /Only people you invite and moderators can see this thread/);
    view.answers.members = inside([alice, bob]);
    await view.notice("refresh");
    assert.equal(view.text("people"), "Alice,Bob");
    // A public thread has everybody, and nobody is asked about it.
    const open = thread(2, { visibility: "public" });
    const other = threads({ server: { members: people }, answers: { read: page(open) } });
    other.lists.public = [open];
    await other.open(open);
    assert.deepEqual([other.text("people"), other.calls.some(([name]) => ["members", "watch"].includes(name))], ["Alice,Bob,Carol", false]);
});

test("an older list that comes late does not replace a newer one", async () => {
    const view = await opened(), slow = Promise.withResolvers();
    view.answers.members = () => slow.promise;
    await view.notice("refresh");
    view.answers.members = inside([alice, bob]);
    await view.notice("refresh");
    slow.resolve(inside([alice, carol]));
    await view.ui.settle();
    assert.equal(view.text("people"), "Alice,Bob");
});

test("somebody chosen is added with their present membership, and a lost answer repeats the same request", async () => {
    const view = await opened();
    await view.press("Add Members");
    assert.ok(!view.has("Alice"), "Nobody who is inside may be offered");
    view.answers.change = lost;
    await view.press("Bob");
    assert.match(view.ui.text(), /Couldn’t confirm the change/);
    view.answers.change = "changed";
    await view.press("Bob");
    assert.match(view.ui.text(), /Bob was added/);
    const [first, second] = view.changes();
    assert.deepEqual([first, second.slice(0, 3)], [second, [bob, true, sealed]]);
    assert.equal(view.count("membership"), 1);
    // The next change is another request.
    await view.press("Bob");
    assert.notEqual(view.changes()[2][3], second[3]);
});

test("somebody who came back must be chosen again, with their new membership", async () => {
    const view = await opened({ answers: { change: "conflict" } });
    await view.press("Add Members");
    await view.press("Bob");
    assert.match(view.ui.text(), /Bob left this community and came back. Choose them again/);
    Object.assign(view.answers, { change: "changed", membership: { membership: "t".repeat(48) } });
    await view.press("Bob");
    const [first, second] = view.changes();
    assert.deepEqual([first[2], second[2], first[3] === second[3]], [sealed, "t".repeat(48), false]);
});

test("an unclear change that took place is over once the list shows it", async () => {
    const view = await opened({ answers: { change: lost } });
    await view.press("Add Members");
    await view.press("Bob");
    view.answers.members = inside([alice, bob]);
    await view.notice("refresh");
    view.answers.members = inside([alice]);
    await view.notice("refresh");
    view.answers.change = "changed";
    await view.press("Bob");
    const [first, second] = view.changes();
    assert.notEqual(first[3], second[3], "The old request would only bring back its old answer");
});

test("each refusal is explained, and no right means no control", async () => {
    const view = await opened();
    await view.press("Add Members");
    for (const [answer, text] of [["full", /maximum possible number of members/], ["refused", /don’t have permission/], ["missing", /can’t see its channel or have left/]]) {
        view.answers.change = answer;
        await view.press("Bob");
        assert.match(view.ui.text(), text);
    }
    view.answers.change = { rateLimited: { retryAfterMs: 2000, slowmode: false } };
    await view.press("Bob");
    assert.match(view.ui.text(), /Try again in 2 seconds/);
    view.answers.membership = "refused";
    await view.press("Carol");
    assert.match(view.ui.text(), /don’t have permission/);
    view.answers.members = inside([alice], { canAdd: false, canRemove: false });
    await view.notice("refresh");
    assert.deepEqual([view.has("Add Members"), view.has("Bob")], [false, false], "The open picker must go with the right");
});

test("leaving closes the thread, also when the first answer got lost, and keeps its request", async () => {
    const view = await opened({ answers: { leave: lost } });
    await view.press("Thread Actions");
    await view.press("Leave Thread");
    assert.match(view.toasts.pop(), /Couldn’t confirm/);
    assert.match(view.ui.text(), /Repairs 1/);
    view.answers.leave = "missing";
    await view.press("Leave Thread");
    assert.ok(!view.ui.text().includes("Repairs 1"));
    const [first, second] = view.calls.filter(([name]) => name === "leave");
    assert.deepEqual(first, second);
    // Whoever only moderates it is not in it.
    const moderator = await opened({ about: thread(1, { authorId: bob }), answers: { members: inside([bob]) } });
    await moderator.press("Thread Actions");
    assert.deepEqual(["Leave Thread", "Close Thread", "Lock Thread"].map(moderator.has), [false, true, true]);
});

test("who may manage the thread decides whether anyone can invite", async () => {
    const view = await opened({ server: { ownerId: alice }, answers: { update: { thread: thread(1, { invitable: false }) } } });
    await view.press("Thread Actions");
    const item = () => view.ui.button("Anyone can invite");
    assert.equal(item().props["aria-checked"], true);
    view.answers.read = page(thread(1, { invitable: false }));
    await view.press("Anyone can invite");
    assert.equal(item().props["aria-checked"], false);
    assert.equal(view.calls.find(([name]) => name === "update")[2].invitable, false);
    const member = await opened();
    await member.press("Thread Actions");
    assert.equal(member.has("Anyone can invite"), false);
});

test("a thread that is lost while its members are read or changed closes, and late answers show nothing", async () => {
    const view = await opened();
    const late = Promise.withResolvers();
    await view.press("Add Members");
    view.answers.members = () => late.promise;
    await view.notice("refresh");
    await view.notice("gone");
    late.resolve(inside([alice, bob]));
    await view.ui.settle();
    assert.ok(!/Repairs|Alice|Bob|Private/.test(view.ui.text()), view.ui.text());
    const other = await opened();
    other.answers.members = "missing";
    await other.notice("refresh");
    assert.ok(!/Repairs|Alice/.test(other.ui.text()));
});

test("only the open thread offers to remove somebody, and its dialog closes with it", async () => {
    const ui = createRuntime(), dialogs = [], ids = {};
    let list = inside([alice, bob]), menu, modal, sent = 0, answer = async () => "changed";
    const load = ui.load("ThreadRemoval.tsx", "useThreadRemoval,threadRemovalItem,canRemoveFromThread", {
        Menu: { MenuItem: "item" }, Modal: props => { modal = props; return null; }, openModal(make) { dialogs.push(make({ onClose: () => dialogs.pop() })); return "dialog"; }, closeModal: () => dialogs.pop()
    });
    const Host = ({ open }) => [open && ui.element(Thread), ...dialogs];
    const Thread = () => {
        load.useThreadRemoval({ ids, session: { memberId: alice } }, list, (member, present) => { sent++; assert.deepEqual([member, present], [bob, false]); return answer(); });
        menu = [alice, bob, carol].map(id => !!load.threadRemovalItem(ids, { id, name: id }, {}));
        return null;
    };
    ui.render(Host, { open: true });
    ui.render(Host, { open: true });
    assert.deepEqual(menu, [false, true, false], "Nobody removes themselves or somebody who is outside");
    load.threadRemovalItem(ids, { id: bob, name: "Bob" }, {}).props.action();
    ui.render(Host, { open: true });
    answer = async () => { throw refused; };
    await modal.actions[1].onClick();
    await ui.settle();
    assert.equal(dialogs.length, 1);
    assert.match(modal.notice.message, /Couldn’t confirm|permission/);
    answer = async () => "changed";
    await modal.actions[1].onClick();
    assert.deepEqual([dialogs.length, sent], [0, 2]);
    load.threadRemovalItem(ids, { id: bob, name: "Bob" }, {}).props.action();
    const late = load.threadRemovalItem(ids, { id: bob, name: "Bob" }, {});
    ui.render(Host, { open: false });
    late.props.action();
    assert.deepEqual([dialogs.length, load.canRemoveFromThread(ids, bob), load.threadRemovalItem(ids, { id: bob, name: "Bob" }, {})], [0, false, null]);
    list = inside([alice, bob], { canRemove: false });
    ui.render(Host, { open: true });
    assert.equal(load.canRemoveFromThread(ids, bob), false);
});
