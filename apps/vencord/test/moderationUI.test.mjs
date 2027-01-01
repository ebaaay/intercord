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
        ...actions.map(({ text, onClick, disabled, variant }) => ({ type: "button", key: text, props: { onClick, disabled, variant, children: text } }))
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
        update(next) { state.server = next; for (const changed of state.listeners) changed(); },
        end() { state.ended = true; for (const changed of state.listeners) changed(); }
    };
}

async function dialog(kind, answers, server, who = target, drawn = true) {
    const { calls, session } = visit(answers), place = source(session, server), focused = [], frames = [], timers = [];
    let reachable = true;
    const ui = createRuntime({
        // The form can find the fields that were drawn in it.
        commit(tree, all) {
            for (const form of all(({ props }) => props.ref)) form.props.ref.current = {
                querySelector: type => all(node => node.type === type, form.children).map(({ props }) => ({
                    focus() {
                        if (!reachable) return;
                        focused.push(props);
                        form.props.onFocus?.();
                    }
                }))[0]
            };
        },
        globals: { requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: number => { frames[number - 1] = () => {}; }, setTimeout: run => timers.push(run) }
    });
    const closed = [], toasts = [], done = [];
    const { ModerationDialog } = ui.load("ModerationDialog.tsx", "", { ...host, showToast: toast => toasts.push(toast.text), openModal: assert.fail });
    ui.render(ModerationDialog, { modal: { onClose: () => closed.push(true) }, source: place, target: who, kind, onDone: () => done.push(true) });
    await ui.settle();
    const draw = () => { for (const run of frames.splice(0)) run(); };
    if (drawn) draw();
    return {
        ui, calls, place, closed, toasts, done, focused, draw,
        wait: () => { for (const run of timers.splice(0)) run(); }, unreachable: () => { reachable = false; },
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
    assert.match(screen.ui.text(), /Time out Member BBBBBBBB.*can still read, but can’t write/);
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
    const [timeout, ban] = await Promise.all(["timeout", "ban"].map(kind => dialog(kind, {}, directory, target, false)));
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

test("a second Enter before the field has the focus does nothing", async () => {
    for (const [kind, button] of [["timeout", "Time out"], ["kick", "Kick"], ["ban", "Ban"], ["endTimeout", "Remove timeout"], ["unban", "Remove ban"]]) {
        const screen = await dialog(kind, { moderate: { state: "done" } }, directory, target, false);
        await screen.press(button);
        assert.equal(screen.calls.length, 0, kind);
        // It still has the focus, and Cancel works all the time.
        assert.equal(screen.ui.button(button).props.disabled, false);
        screen.draw();
        await screen.press(button);
        assert.equal(screen.calls.length, 1, kind);
    }
    const cancel = await dialog("ban", {}, directory, target, false);
    await cancel.press("Cancel");
    assert.equal(cancel.closed.length, 1);
});

test("a field that never gets the focus does not block the button for good", async () => {
    const screen = await dialog("ban", { moderate: { state: "done" } }, directory, target, false);
    screen.unreachable();
    screen.draw();
    await screen.press("Ban");
    assert.equal(screen.calls.length, 0);
    screen.wait();
    await screen.press("Ban");
    assert.equal(screen.calls.length, 1);
});

test("a refusal after an unclear answer does not settle what happened", async () => {
    for (const [kind, button, where] of [
        ["ban", "Ban", /list of bans/], ["unban", "Remove ban", /list of bans/], ["kick", "Kick", /member list shows/], ["timeout", "Time out", /whether a timeout is running/]
    ]) for (const [state, says] of [["denied", /refused this/], ["unauthorized", /session here has ended/], ["invalid", /did not accept/]]) {
        const answers = [{ state: "indeterminate" }, { state }, { state: "done" }];
        const screen = await dialog(kind, { moderate: () => answers.shift() });
        await screen.press(button);
        await screen.press("Try again");
        for (const text of [says, /still not clear whether the first try worked/, where]) assert.match(screen.alert(), text);
        // The same request can still bring the answer.
        await screen.press("Try again");
        for (const call of screen.calls) assert.deepEqual(call, screen.calls[0]);
        assert.deepEqual([screen.calls.length, screen.closed.length], [3, 1]);
    }
    // The host looks for the first request before it finds a conflict.
    const answers = [{ state: "indeterminate" }, { state: "conflict" }];
    const settled = await dialog("ban", { moderate: () => answers.shift() });
    await settled.press("Ban");
    await settled.press("Try again");
    assert.match(settled.alert(), /is already banned\.$/);
    assert.ok(settled.ui.button("Ban"));
});

test("a window that was closed while sending still says what went wrong", async () => {
    for (const [state, says] of [
        ["indeterminate", /^Kick Member BBBBBBBB: .*may have happened. The member list shows/], ["denied", /refused this/], ["unauthorized", /session here has ended/],
        ["invalid", /did not accept/], ["conflict", /in the meantime. Check the member list/], ["limited", /nothing was done/]
    ]) {
        const waiting = Promise.withResolvers();
        const screen = await dialog("kick", { moderate: () => waiting.promise });
        await screen.press("Kick");
        screen.ui.render("div", {});
        waiting.resolve({ state, seconds: 7 });
        await screen.ui.settle();
        assert.equal(screen.toasts.length, 1, state);
        assert.match(screen.toasts[0], says);
        assert.doesNotMatch(screen.toasts[0], /Close this|Try again to find out/);
    }
});

test("a kick and a ban say what happens, and leave out a reason that was not given", async () => {
    for (const [kind, button, action, says] of [
        ["kick", "Kick", { kind: "kick", generation: 7, target: bob }, /They can join again.*Invites that they made stop working/],
        ["ban", "Ban", { kind: "ban", target: bob }, /cannot join again, not even with a new invite.*Invites that they made stop working. Their messages stay/],
        ["endTimeout", "Remove timeout", { kind: "endTimeout", generation: 7, target: bob }, /again at once/],
        ["unban", "Remove ban", { kind: "unban", target: bob }, /as a new member without roles/]
    ]) {
        const screen = await dialog(kind, { moderate: { state: "done" } });
        assert.match(screen.ui.text(), says);
        assert.equal(screen.ui.all(({ props }) => props.type === "radio").length, 0);
        assert.equal(screen.ui.button(button).props.variant, kind === "kick" || kind === "ban" ? "critical-primary" : "primary");
        // Counted in characters, as the host does.
        await screen.reason("\u{1f3ae}!");
        assert.match(screen.ui.text(), /2 of 512 characters/);
        await screen.reason("");
        await screen.press(button);
        assert.deepEqual({ ...screen.calls[0][1] }, action, kind);
    }
});

test("a kick is done, and the moderator hears that the call is still being closed", async () => {
    for (const [voice, more] of [["closing", / The community is still closing their voice call\. That can take up to a minute\.$/], [undefined, /was kicked\.$/]]) {
        const screen = await dialog("kick", { moderate: { state: "done", ...voice && { voice } } });
        await screen.press("Kick");
        assert.match(screen.toasts[0], /^Member BBBBBBBB was kicked\./);
        assert.match(screen.toasts[0], more);
        assert.deepEqual([screen.toasts.length, screen.closed.length, screen.done.length], [1, 1, 1]);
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
    // It may have worked, and then the list shows it. That must not stop the
    // question. The attempt keeps what it named, also after a new join.
    for (const members of [[person(me, [staff])], [person(me, [staff]), person(bob, [], 9)]]) {
        screen.place.update({ ...directory, members });
        await screen.ui.settle();
        assert.match(screen.alert(), /did not confirm this/);
        assert.equal(screen.ui.button("Try again").props.disabled, false);
        await screen.press("Try again");
    }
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
        [{ ...directory, members: [person(me, [staff]), person(bob, [administrators])] }, /Nobody can time out an administrator/],
        // The same person, but not the membership that this window is about.
        [{ ...directory, members: [person(me, [staff]), person(bob, [], 9)] }, /left or joined again since you opened this/]
    ]) {
        const screen = await dialog("timeout");
        assert.equal(screen.alert(), "");
        screen.place.update(next);
        await screen.ui.settle();
        assert.match(screen.alert(), says);
        assert.equal(screen.ui.button("Time out").props.disabled, true);
        await screen.press("Time out");
        assert.equal(screen.calls.length, 0);
    }
    // A ban is about the person.
    const again = await dialog("ban", { moderate: { state: "done" } });
    again.place.update({ ...directory, members: [person(me, [staff]), person(bob, [], 9)] });
    await again.ui.settle();
    await again.press("Ban");
    assert.equal(again.closed.length, 1);
    for (const kind of ["ban", "unban"]) {
        const open = await dialog(kind), button = kind === "ban" ? "Ban" : "Remove ban";
        open.place.update({ ...directory, can: { ...directory.can, ban: false } });
        await open.ui.settle();
        assert.match(open.alert(), /no longer have the permission/);
        assert.equal(open.ui.button(button).props.disabled, true);
        open.place.end();
        await open.ui.settle();
        assert.match(open.alert(), /session here has ended/);
    }
    // Asking again after the session ended says so instead of doing nothing.
    const answers = [{ state: "indeterminate" }, { state: "unauthorized" }];
    const lost = await dialog("kick", { moderate: () => answers.shift() });
    await lost.press("Kick");
    lost.place.end();
    await lost.ui.settle();
    await lost.press("Try again");
    assert.match(lost.alert(), /session here has ended/);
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

test("the member list may change before the answer does", async () => {
    const waiting = Promise.withResolvers();
    const screen = await dialog("kick", { moderate: () => waiting.promise });
    await screen.press("Kick");
    screen.place.update({ ...directory, members: [person(me, [staff])] });
    await screen.ui.settle();
    assert.equal(screen.alert(), "");
    waiting.resolve({ state: "done" });
    await screen.ui.settle();
    assert.equal(screen.closed.length, 1);
});

test("a host that asks to wait did nothing, but does not settle an unclear attempt", async () => {
    const limited = { state: "limited", seconds: 7 };
    const plain = await dialog("kick", { moderate: limited });
    await plain.press("Kick");
    assert.match(plain.alert(), /nothing was done. Try again in 7 seconds/);
    assert.equal(plain.ui.find("Reason (optional)").props.disabled, false);
    assert.equal(plain.place.state.refreshes, 0);

    const answers = [{ state: "indeterminate" }, limited, { state: "done" }];
    const unclear = await dialog("kick", { moderate: () => answers.shift() });
    await unclear.press("Kick");
    await unclear.press("Try again");
    assert.match(unclear.alert(), /still not clear whether this happened. Try again in 7 seconds/);
    await unclear.press("Try again");
    for (const call of unclear.calls) assert.deepEqual(call, unclear.calls[0]);
    assert.deepEqual([unclear.calls.length, unclear.closed.length], [3, 1]);
});

test("the ban window still names the account after the person has left", async () => {
    const named = { ...person(bob), discordId: "175928847299117063", profile: { global_name: "Bo" } };
    const open = await dialog("ban", {}, { ...directory, members: [person(me, [staff]), named] });
    open.place.update({ ...directory, members: [person(me, [staff])] });
    await open.ui.settle();
    assert.match(open.ui.text(), /Discord account 175928847299117063/);
});

test("the title is text, and an ID tells two members with the same short name apart", async () => {
    const titles = [], twin = id("F");
    const { session } = visit();
    const open = async (members, who = target, kind = "kick") => {
        const ui = createRuntime({ globals: { requestAnimationFrame() {}, cancelAnimationFrame() {} } });
        const { ModerationDialog } = ui.load("ModerationDialog.tsx", "", { ...host, Modal: props => { titles.push(props.title); return props.children; } });
        ui.render(ModerationDialog, { modal: {}, source: source(session, { ...directory, members }), target: who, kind });
        await ui.settle();
        return ui.text();
    };
    const bobby = { ...person(bob), discordId: "175928847299117063" }, other = { ...person(twin), name: target.name };
    assert.doesNotMatch(await open([person(me, [staff]), bobby]), /same short name/);
    // Discord copies the title into the name that a screen reader says.
    assert.equal(titles[0], "Kick Member BBBBBBBB");
    assert.match(await open([person(me, [staff]), bobby, other]),
        /same short name. This community says this is the Discord account 175928847299117063. Nobody has checked that/);
    assert.match(await open([person(me, [staff]), person(bob), other]), new RegExp("has the Intercord ID " + bob));
    // A name of their own is still only the community's claim.
    const named = await open([person(me, [staff]), { ...bobby, name: "Bo", profile: { global_name: "Bo" } }]);
    assert.match(named, /This community says this is the Discord account 175928847299117063. Nobody has checked that/);
    assert.doesNotMatch(named, /same short name/);
    const banned = { ...target, discordId: "42", alike: true };
    assert.match(await open([person(me, [staff])], banned, "unban"), /Discord account 42/);
});

async function menu(person, { timeouts = [], server = directory, ended = false, answer } = {}) {
    const { calls, session } = visit({ timeouts: answer ?? { members: [], timeouts } });
    const place = source(session, server), ids = {}, ui = createRuntime(), opened = [], restoreFocus = () => {};
    place.state.ended = ended;
    const module = ui.load("ModerationMenu.tsx", "", {
        Menu: { MenuGroup: ({ children }) => children, MenuItem: ({ label, action }) => ({ type: "button", props: { onClick: action, children: label } }) },
        openModeration: (_source, who, kind, options) => opened.push([kind, who.id, options.restoreFocus === restoreFocus])
    });
    const stop = module.offerModeration(ids, place);
    // The popout's button, for the same member.
    const button = createRuntime(), popout = button.load("ModerationMenu.tsx", "", {});
    popout.offerModeration(ids, place);
    let shown;
    button.render(() => { shown = !!person && popout.useCanModerate(ids, person.id); return null; }, {});
    await button.settle();
    calls.length = 0;
    ui.render(() => module.useModerationItems(ids, person, { close: () => opened.push("left"), restoreFocus }), {});
    await ui.settle();
    const labels = () => ui.all(({ type }) => type === "button").map(node => ui.text(node));
    return { ui, labels, opened, calls, button: shown, stop };
}

test("the menu offers only what the host would accept for this member", async () => {
    const plain = await menu(target);
    assert.deepEqual(plain.labels(), ["Timeout", "Kick", "Ban"].map(label => label + " Member BBBBBBBB"));
    plain.ui.button("Ban Member BBBBBBBB").props.onClick();
    // What the menu was opened from closes first. Behind the dialog it would take
    // the first Escape.
    assert.deepEqual(plain.opened, ["left", ["ban", bob, true]]);
    assert.equal(plain.button, true);
    plain.stop();

    const administrator = await menu({ id: admin, name: "Admin" });
    assert.deepEqual(administrator.labels(), ["Kick Admin", "Ban Admin"]);
    // The author of an old message, who is not a member any more.
    assert.deepEqual((await menu({ id: left, name: "Gone" })).labels(), ["Ban Gone"]);
    for (const nobody of [{ id: me, name: "Me" }, { id: owner, name: "Owner" }, undefined]) {
        const none = await menu(nobody);
        assert.deepEqual([none.labels(), none.calls, none.button], [[], [], false]);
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
    // Someone who may only time out: the button is there when the menu has something.
    const server = { ...directory, can: { moderate: true } }, chief = { id: admin, name: "Admin" };
    const free = await menu(chief, { server }), held = await menu(chief, { server, timeouts: running(admin) });
    assert.deepEqual([free.button, free.labels()], [false, []]);
    assert.deepEqual([held.button, held.labels()], [true, ["Remove timeout from Admin"]]);
});

test("an answer about timeouts that comes after the menu has closed is ignored", async () => {
    const waiting = Promise.withResolvers(), ui = createRuntime(), ids = {}, written = [];
    const { session } = visit({ timeouts: () => waiting.promise });
    const { offerModeration, useModerationItems } = ui.load("ModerationMenu.tsx", "", {
        Menu: { MenuGroup: "group", MenuItem: "item" }, useState: initial => [initial, value => written.push(value)]
    });
    offerModeration(ids, source(session));
    ui.render(function Open() { return useModerationItems(ids, target); }, {});
    ui.render(function Closed() { return null; }, {});
    waiting.resolve({ members: [], timeouts: [{ member: bob, generation: 7, until: 5, revision: 0 }] });
    await ui.settle();
    assert.deepEqual(written, []);
});

const ban = (n, more) => ({ member: "m_" + String(n).padStart(43, "0"), discordId: String(1000 + n), by: me, at: 1_800_000_000_000, reason: null, ...more });

async function bansPage(pages, extra = {}) {
    const { calls, session } = visit({ bans: async after => { const page = pages(after); if (page instanceof Error) throw page; return page; } });
    const ui = createRuntime(), opened = [];
    const { BansPage } = ui.load("BansPage.tsx", "", { openModeration: (...args) => opened.push(args) });
    const place = source(session);
    ui.render(BansPage, { session, source: place, server: directory, guard: { report() {}, release() {}, held: 0, ended: false, ...extra }, onSaved() {} });
    await ui.settle();
    return {
        ui, calls, place, opened, rows: () => ui.all(({ type }) => type === "li").map(node => ui.text(node)),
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
    for (const [text, found] of [["1007", 1], ["FAKE", 1], ["fake  ", 1], ["member 0000", 101], ["nobody", 0]]) {
        await screen.search(text);
        assert.equal(screen.rows().length, found, text);
    }
    assert.equal(screen.count(), "0 of 101 loaded bans match.");
    await screen.search("fake");
    screen.ui.find("Remove ban of Member 00000000").props.onClick();
    const [from, who, kind, { onDone: done }] = screen.opened[0];
    // The window follows the community itself, also after this page has gone.
    assert.equal(from, screen.place);
    assert.deepEqual([who.id, who.alike, kind], [last[0].member, true, "unban"]);
    done();
    await screen.ui.settle();
    assert.deepEqual(screen.rows(), []);
    await screen.search("");
    assert.equal(screen.rows().length, 100);
});

test("a very long list stops after ten pages and continues on request", async () => {
    const screen = await bansPage(after => {
        const start = after ? Number(after.slice(2)) + 1 : 0;
        return { bans: Array.from({ length: 100 }, (_, n) => ban(start + n)), more: start < 1100 };
    });
    assert.deepEqual([screen.calls.length, screen.count()], [10, "1000 loaded bans"]);
    screen.ui.button("Load more").props.onClick();
    await screen.ui.settle();
    assert.deepEqual([screen.calls.length, screen.count()], [12, "1200 bans"]);
});

test("a ban that is removed while later pages load stays away", async () => {
    const waiting = Promise.withResolvers(), first = Array.from({ length: 100 }, (_, n) => ban(n));
    const screen = await bansPage(after => after ? waiting.promise : { bans: first, more: true });
    assert.equal(screen.rows().length, 100);
    screen.ui.all(({ type, props }) => type === "button" && props["aria-label"])[99].props.onClick();
    const [, who, , { onDone: done }] = screen.opened[0];
    assert.equal(who.id, first[99].member);
    done();
    waiting.resolve({ bans: [ban(100)], more: false });
    await screen.ui.settle();
    assert.equal(screen.count(), "100 bans");
    assert.deepEqual(screen.calls.map(([, after]) => after), [undefined, first[99].member]);
});

test("after signing out, no ban can be removed", async () => {
    const screen = await bansPage(() => ({ bans: [ban(1)], more: false }), { ended: true });
    assert.equal(screen.ui.find("Remove ban of Member 00000000").props.disabled, true);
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
