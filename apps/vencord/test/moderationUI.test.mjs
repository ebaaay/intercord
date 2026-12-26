import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

const id = letter => "m_" + letter.repeat(43);
const me = id("A"), bob = id("B"), admin = id("C"), owner = id("D"), left = id("E");
const role = (name, position, administrator = false) => ({ id: name, name, position, hoist: false, color: null, administrator });
const everyone = role("everyone", 0), staff = role("staff", 2), administrators = role("admins", 1, true);
const person = (member, roles = [], generation = 7) => ({ id: member, name: "Member " + member.slice(2, 10), role: "Members", color: "#fff", roles, generation });
const directory = {
    name: "Retro Games", ownerId: owner, can: { moderate: true, kick: true, ban: true }, roles: [staff, administrators, everyone], channels: [],
    members: [person(me, [staff]), person(bob), person(admin, [administrators]), person(owner)]
};
const target = { id: bob, name: "Member BBBBBBBB" };

const host = {
    Modal: ({ title, notice, actions, children }) => [
        { type: "h1", props: { children: title } }, notice && { type: "p", props: { role: "alert", children: notice.message } }, children,
        ...actions.map(({ text, onClick, disabled }) => ({ type: "button", key: text, props: { onClick, disabled, children: text } }))
    ]
};

function visit(answers = {}) {
    const calls = [];
    const call = name => async (...args) => {
        calls.push([name, ...args]);
        const answer = answers[name];
        return typeof answer === "function" ? answer(...args) : answer;
    };
    return { calls, session: { memberId: me, moderate: call("moderate"), timeouts: call("timeouts"), bans: call("bans") } };
}

function source(session, server = directory) {
    const state = { server, ended: false, refreshes: 0, listeners: new Set() };
    return {
        state, session, current: () => state.server, ended: () => state.ended, refresh: () => { state.refreshes++; },
        subscribe(changed) { state.listeners.add(changed); return () => state.listeners.delete(changed); },
        update(next) { state.server = next; for (const changed of state.listeners) changed(); }
    };
}

async function dialog(kind, answers, server) {
    const { calls, session } = visit(answers), place = source(session, server), focused = [], frames = [];
    const ui = createRuntime({
        // The form can find the fields that were drawn in it.
        commit(tree, all) {
            for (const form of all(({ props }) => props.ref)) form.props.ref.current = {
                querySelector: type => all(node => node.type === type, form.children).map(({ props }) => ({ focus: () => focused.push(props) }))[0]
            };
        },
        globals: { requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: number => { frames[number - 1] = () => {}; } }
    });
    const closed = [], toasts = [], done = [];
    const { ModerationDialog } = ui.load("ModerationDialog.tsx", "", { ...host, showToast: toast => toasts.push(toast.text), openModal: assert.fail });
    ui.render(ModerationDialog, { modal: { onClose: () => closed.push(true) }, source: place, target, kind, onDone: () => done.push(true) });
    await ui.settle();
    return {
        ui, calls, place, closed, toasts, done, focused,
        draw: () => { for (const run of frames.splice(0)) run(); },
        press: async label => { ui.button(label).props.onClick(); await ui.settle(); },
        reason: async text => { ui.find("Reason (optional)").props.onChange(text); await ui.settle(); },
        alert: () => ui.text(ui.all(({ props }) => props.role === "alert")[0] ?? "")
    };
}

test("a timeout offers Discord's durations and sends the chosen one with the exact membership", async () => {
    const screen = await dialog("timeout", { moderate: { state: "done", until: 5 } });
    const choices = () => screen.ui.all(({ type, props }) => type === "input" && props.type === "radio");
    assert.deepEqual(screen.ui.all(({ type }) => type === "label").map(node => screen.ui.text(node)).slice(0, 6),
        ["60 seconds", "5 minutes", "10 minutes", "1 hour", "1 day", "1 week"]);
    assert.deepEqual(choices().map(node => node.props.checked), [true, false, false, false, false, false]);
    assert.match(screen.ui.text(), /Time out Member BBBBBBBB.*signed out and can neither read nor write/);
    choices()[3].props.onChange();
    await screen.reason("Spam");
    await screen.press("Time out");
    const [[name, action, requestId]] = screen.calls;
    assert.deepEqual([name, { ...action }], ["moderate", { kind: "timeout", generation: 7, seconds: 3600, target: bob, reason: "Spam" }]);
    assert.match(requestId, /^[0-9a-f-]{36}$/);
    assert.deepEqual([screen.closed.length, screen.done.length, screen.place.state.refreshes], [1, 1, 1]);
    assert.deepEqual(screen.toasts, ["Member BBBBBBBB was timed out."]);
});

test("the focus starts in the first field, not on the button that kicks or bans", async () => {
    const timeout = await dialog("timeout"), ban = await dialog("ban");
    for (const screen of [timeout, ban]) {
        assert.equal(screen.focused.length, 0);
        screen.draw();
        assert.equal(screen.focused.length, 1);
        await screen.reason("Spam");
        screen.draw();
        assert.equal(screen.focused.length, 1);
    }
    assert.deepEqual([timeout.focused[0].type, timeout.focused[0].checked], ["radio", true]);
    assert.equal(ban.focused[0]["aria-label"], "Reason (optional)");
});

test("a kick and a ban say what happens, and leave out a reason that was not given", async () => {
    for (const [kind, button, action, says] of [
        ["kick", "Kick", { kind: "kick", generation: 7, target: bob }, /They can join again/],
        ["ban", "Ban", { kind: "ban", target: bob }, /cannot join again, not even with a new invite.*Their messages stay/],
        ["endTimeout", "Remove timeout", { kind: "endTimeout", generation: 7, target: bob }, /again at once/],
        ["unban", "Remove ban", { kind: "unban", target: bob }, /as a new member without roles/]
    ]) {
        const screen = await dialog(kind, { moderate: { state: "done" } });
        assert.match(screen.ui.text(), says);
        assert.equal(screen.ui.all(({ props }) => props.type === "radio").length, 0);
        await screen.press(button);
        assert.deepEqual({ ...screen.calls[0][1] }, action, kind);
    }
});

test("an unclear answer locks the fields and sends exactly the same again", async () => {
    const answers = [new Error("offline"), { state: "indeterminate" }, { state: "done" }];
    const screen = await dialog("timeout", {
        moderate() {
            const answer = answers.shift();
            if (answer instanceof Error) throw answer;
            return answer;
        }
    });
    await screen.reason("First");
    await screen.press("Time out");
    assert.match(screen.alert(), /did not confirm this. It may have happened/);
    assert.equal(screen.ui.find("Reason (optional)").props.disabled, true);
    assert.equal(screen.ui.all(({ type }) => type === "fieldset")[0].props.disabled, true);
    // The member may have joined again since. The attempt keeps what it named.
    screen.place.update({ ...directory, members: [person(me, [staff]), person(bob, [], 9)] });
    await screen.press("Try again");
    await screen.press("Try again");
    assert.equal(screen.calls.length, 3);
    for (const call of screen.calls) assert.deepEqual(call, screen.calls[0]);
    assert.deepEqual([screen.closed.length, screen.place.state.refreshes], [1, 1]);
});

test("a refusal is explained, and the next try is a new request", async () => {
    let answer = { state: "denied" };
    const screen = await dialog("kick", { moderate: () => answer });
    await screen.press("Kick");
    assert.match(screen.alert(), /refused this/);
    assert.equal(screen.place.state.refreshes, 1);
    answer = { state: "conflict" };
    await screen.press("Kick");
    assert.match(screen.alert(), /left or joined again in the meantime/);
    assert.notEqual(screen.calls[0][2], screen.calls[1][2]);
    assert.equal(screen.closed.length, 0);
    // The new directory says why.
    screen.place.update({ ...directory, members: [person(me, [staff]), person(bob, [staff])] });
    await screen.ui.settle();
    assert.match(screen.alert(), /highest role is equal to yours or above/);
    assert.equal(screen.ui.button("Kick").props.disabled, true);
    await screen.press("Kick");
    assert.equal(screen.calls.length, 2);
});

test("a change of rights, a departure and an ended session stop an open dialog", async () => {
    for (const [next, says] of [
        [{ ...directory, can: { moderate: false, kick: false, ban: false } }, /no longer have the permission/],
        [{ ...directory, members: [person(me, [staff])] }, /not a member any more/],
        [{ ...directory, members: [person(me, [staff]), person(bob, [administrators])] }, /Nobody can time out an administrator/]
    ]) {
        const screen = await dialog("timeout");
        assert.equal(screen.alert(), "");
        screen.place.update(next);
        await screen.ui.settle();
        assert.match(screen.alert(), says);
        assert.equal(screen.ui.button("Time out").props.disabled, true);
    }
    const screen = await dialog("ban", { moderate: { state: "unauthorized" } });
    await screen.press("Ban");
    assert.match(screen.alert(), /session here has ended/);
});

test("a second press while the first request runs sends nothing, and a bad reason sends nothing", async () => {
    const waiting = Promise.withResolvers();
    const screen = await dialog("ban", { moderate: () => waiting.promise });
    await screen.reason("a\nb");
    assert.match(screen.ui.text(), /Remove line breaks/);
    await screen.press("Ban");
    assert.equal(screen.calls.length, 0);
    await screen.reason("");
    const { onClick } = screen.ui.button("Ban").props;
    onClick();
    await screen.ui.settle();
    await screen.press("Ban");
    assert.equal(screen.calls.length, 1);
    // Closed while it runs: the result still reaches the list.
    screen.ui.render("div", {});
    waiting.resolve({ state: "done" });
    await screen.ui.settle();
    assert.deepEqual([screen.closed.length, screen.toasts.length, screen.place.state.refreshes], [0, 1, 1]);
});

async function menu(person, { timeouts = [], server = directory, ended = false } = {}) {
    const { calls, session } = visit({ timeouts: { members: [], timeouts } });
    const place = source(session, server), ids = {}, ui = createRuntime(), opened = [];
    place.state.ended = ended;
    const module = ui.load("ModerationMenu.tsx", "", {
        Menu: { MenuGroup: ({ children }) => children, MenuItem: ({ label, action }) => ({ type: "button", props: { onClick: action, children: label } }) },
        openModeration: (_source, who, kind) => opened.push([kind, who.id])
    });
    const stop = module.offerModeration(ids, place);
    ui.render(() => module.useModerationItems(ids, person), {});
    await ui.settle();
    const labels = () => ui.all(({ type }) => type === "button").map(node => ui.text(node));
    return { ui, labels, opened, calls, module, ids, stop };
}

test("the menu offers only what the host would accept for this member", async () => {
    const plain = await menu(target);
    assert.deepEqual(plain.labels(), ["Time out", "Kick", "Ban"].map(label => label + " Member BBBBBBBB"));
    plain.ui.button("Ban Member BBBBBBBB").props.onClick();
    assert.deepEqual(plain.opened, [["ban", bob]]);
    assert.equal(plain.module.canModerate(plain.ids, bob), true);
    plain.stop();
    assert.equal(plain.module.canModerate(plain.ids, bob), false);

    const administrator = await menu({ id: admin, name: "Admin" });
    assert.deepEqual(administrator.labels(), ["Kick Admin", "Ban Admin"]);
    // The author of an old message, who is not a member any more.
    assert.deepEqual((await menu({ id: left, name: "Gone" })).labels(), ["Ban Gone"]);
    for (const nobody of [{ id: me, name: "Me" }, { id: owner, name: "Owner" }, undefined]) {
        const none = await menu(nobody);
        assert.deepEqual([none.labels(), none.calls], [[], []]);
    }
    assert.deepEqual((await menu(target, { ended: true })).labels(), []);
    const kicker = await menu(target, { server: { ...directory, can: { kick: true } } });
    assert.deepEqual([kicker.labels(), kicker.calls], [["Kick Member BBBBBBBB"], []]);
});

test("a running timeout can be changed or removed, also for an administrator", async () => {
    const running = member => [{ member, generation: 7, until: 5, revision: 0 }];
    assert.deepEqual((await menu(target, { timeouts: running(bob) })).labels(),
        ["Change timeout of", "Remove timeout from", "Kick", "Ban"].map(label => label + " Member BBBBBBBB"));
    assert.deepEqual((await menu(target, { timeouts: running(admin) })).labels().length, 3);
    assert.deepEqual((await menu({ id: admin, name: "Admin" }, { timeouts: running(admin) })).labels(),
        ["Remove timeout from Admin", "Kick Admin", "Ban Admin"]);
});

const ban = (n, more) => ({ member: "m_" + String(n).padStart(43, "0"), discordId: String(1000 + n), by: me, at: 1_800_000_000_000, reason: null, ...more });

async function bansPage(pages, extra = {}) {
    const { calls, session } = visit({ bans: async after => { const page = pages(after); if (page instanceof Error) throw page; return page; } });
    const ui = createRuntime(), opened = [];
    const { BansPage } = ui.load("BansPage.tsx", "", { openModeration: (...args) => opened.push(args) });
    ui.render(BansPage, { session, server: directory, guard: { report() {}, release() {}, held: 0, ended: false, ...extra }, onSaved() {} });
    await ui.settle();
    return {
        ui, calls, opened, rows: () => ui.all(({ type }) => type === "li").map(node => ui.text(node)),
        count: () => ui.text(ui.all(({ props }) => props.id === "ic-bans-count")[0]),
        search: async text => { ui.find("Search bans").props.onChange(text); await ui.settle(); }
    };
}

test("the bans page loads every page, searches and removes a ban", async () => {
    const first = Array.from({ length: 100 }, (_, n) => ban(n));
    const last = [ban(100, { reason: "Sold fake keys", discordId: null, by: left })];
    const screen = await bansPage(after => after ? { bans: last, more: false } : { bans: first, more: true });
    assert.deepEqual(screen.calls.map(([, after]) => after), [undefined, first[99].member]);
    assert.equal(screen.rows().length, 101);
    assert.equal(screen.count(), "101 bans");
    assert.match(screen.rows()[0], /Discord ID 1000No reason givenBanned .* by Member AAAAAAAA/);
    assert.match(screen.rows()[100], /Discord ID unknownReason: Sold fake keys.* by Member EEEEEEEE/);
    for (const [text, found] of [["1007", 1], ["FAKE", 1], ["member 0000", 101], ["nobody", 0]]) {
        await screen.search(text);
        assert.equal(screen.rows().length, found, text);
    }
    assert.equal(screen.count(), "0 of 101 loaded bans match.");
    await screen.search("fake");
    screen.ui.find("Remove ban of Member 00000000").props.onClick();
    const [, who, kind, done] = screen.opened[0];
    assert.deepEqual([who.id, kind], [last[0].member, "unban"]);
    done();
    await screen.ui.settle();
    assert.deepEqual(screen.rows(), []);
    await screen.search("");
    assert.equal(screen.rows().length, 100);
});

test("the bans page says when nobody is banned, when it is incomplete and when it may not look", async () => {
    assert.match((await bansPage(() => ({ bans: [], more: false }))).ui.text(), /0 bans.*Nobody is banned/);
    assert.match((await bansPage(() => undefined)).ui.text(), /no longer see the bans/);

    let offline = true;
    const first = Array.from({ length: 100 }, (_, n) => ban(n));
    const screen = await bansPage(after => after ? offline ? new Error("offline") : { bans: [ban(100)], more: false } : { bans: first, more: true });
    assert.match(screen.ui.text(), /not complete/);
    assert.equal(screen.count(), "100 loaded bans");
    offline = false;
    screen.ui.button("Load more").props.onClick();
    await screen.ui.settle();
    assert.equal(screen.rows().length, 101);
    assert.equal(screen.ui.button("Load more"), undefined);
});
