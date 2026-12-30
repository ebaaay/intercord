import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";
import { workspace } from "./escapeFixture.mjs";

const alice = "m_" + "A".repeat(43), bob = "m_" + "B".repeat(43), carol = "m_" + "C".repeat(43);

test("only a signed-in member who is not the owner may leave", () => {
    const { mayLeave, offerSettings } = createRuntime().load("SettingsScreen.tsx", "");
    const offer = (ownerId, ended = false) => offerSettings("a.example", { session: { memberId: alice }, current: () => ({ ownerId }), ended: () => ended });
    assert.equal(mayLeave("a.example"), false);
    for (const [owner, ended, expected] of [[bob, false, true], [alice, false, false], [bob, true, false]]) {
        const stop = offer(owner, ended);
        assert.equal(mayLeave("a.example"), expected);
        stop();
    }
});

test("leaving asks in Discord's own dialog, and closing it leaves nothing", () => {
    const frames = [], timers = [];
    const ui = createRuntime({ globals: {
        requestAnimationFrame: call => frames.push(call), cancelAnimationFrame() {}, clearTimeout() {},
        setTimeout: (call, wait) => { assert.equal(wait, 500); return timers.push(call); }
    } });
    const opened = [], closed = [], calls = [];
    const { LeaveDialog } = ui.load("Membership.tsx", "LeaveDialog", {
        openModal: (render, options) => { opened.push({ render, options }); return "key"; }, closeModal: key => closed.push(key)
    });
    for (const direct of [true, false]) {
        ui.render(LeaveDialog, { question: { name: "Retro", direct, run: () => calls.push("leave"), dismiss: () => calls.push("stay") } });
        const { render, options } = opened.at(-1);
        const { title, subtitle, actions, role } = render({ onClose: () => calls.push("close") }).props;
        assert.deepEqual([role, title], ["alertdialog", "Leave 'Retro'"]);
        assert.equal(/re-invited/.test(subtitle), !direct);
        assert.deepEqual(Array.from(actions, ({ text, variant }) => [text, variant]), [["Cancel", "secondary"], ["Leave Server", "critical-primary"]]);
        // The second of two quick presses of Enter reaches the last button.
        actions[1].onClick();
        frames.pop()();
        actions[1].onClick();
        assert.equal(calls.at(-1) === "leave", false);
        timers.pop()();
        for (const { onClick } of actions) onClick();
        options.onCloseCallback();
    }
    assert.deepEqual(calls, ["close", "leave", "stay", "close", "leave", "stay"]);
    ui.render(() => null, {});
    assert.deepEqual(closed, ["key", "key"]);
});

test("the settings list every community that is signed in, with its account, and sign out of one", async () => {
    const ui = createRuntime(), calls = [], focused = [];
    let rows = [["open.example", alice, "Open"], ["kept.example", bob, "Kept"]]
        .map(([address, memberId, name]) => ({ address, memberId, name, origin: "https://" + address }));
    const over = address => { calls.push(address); rows = rows.filter(row => row.address !== address); };
    const { Accounts } = ui.load("Accounts.tsx", "", {
        membership: { signedIn: async () => rows }, forgetCommunity: async address => over(address),
        membersAt: address => address === "open.example" ? [{ id: rows[0].memberId, name: "Ann" }] : [],
        memberVisits: new Map([["open.example", { signOut: async () => { calls.push("visit"); over("open.example"); } }]]),
        useRef: () => ({ current: { focus: () => focused.push(calls.length) } })
    });
    ui.render(Accounts, {});
    await ui.settle();
    assert.match(ui.text(), /OpenAnn · https:\/\/open\.example.*KeptMember BBBBBBBB · https:\/\/kept\.example/);
    for (const name of ["Open", "Kept"]) {
        ui.find("Sign out of " + name).props.onClick();
        await ui.settle();
        assert.equal(ui.find("Sign out of " + name), undefined);
        assert.match(ui.text(), new RegExp(`Signed out of ${name} on this device`));
    }
    assert.deepEqual([calls, focused], [["visit", "open.example", "kept.example"], [0, 2]]);
});

test("the message box has no account line, sign out, leave or ownership buttons for a member", () => {
    const ui = createRuntime();
    const { Composer } = ui.load("Composer.tsx", "Composer");
    const room = {
        channel: { id: "general", name: "general", type: "text", canSend: true }, server: { name: "Retro", origin: "https://a.example", members: [], canSend: true },
        ownership: { owner: bob, revision: 1 }, session: { memberId: alice, signOut() {}, leave() {}, transfer() {} }
    };
    ui.render(Composer, { room, people: [], draft: { text: "", plain: true }, update() {}, send() {}, sent() {} });
    assert.doesNotMatch(ui.text(), /Signed in|https:|Sign out|Leave|ownership/i);
    assert.deepEqual(ui.all(({ type }) => type === "button").map(node => node.props["aria-label"]).filter(Boolean), []);
    ui.render(Composer, { room: { ...room, session: undefined }, people: [], draft: { text: "", plain: true }, update() {}, send() {}, sent() {} });
    assert.match(ui.text(), /Posting publicly as Lab guest/);
});

test("the ownership entry follows the owner, the targets and an ended session", () => {
    const ui = createRuntime(), ids = {}, state = { ended: false, ownership: undefined }, agreed = { current: -1 };
    const { offerOwnership, ownershipItem } = ui.load("Ownership.tsx", "", { Menu: { MenuGroup: "group", MenuItem: "item" } });
    const entry = member => ownershipItem(ids, { id: member, name: "x" }, {})?.props.children[0].props.id;
    assert.equal(entry(bob), undefined);
    offerOwnership(ids, { agreed, changed() {}, current: () => state.ownership, source: { session: { memberId: alice }, ended: () => state.ended } });
    assert.equal(entry(bob), undefined);
    state.ownership = { owner: alice, revision: 1, targets: [{ member: bob }] };
    assert.deepEqual([alice, bob, carol].map(entry), [undefined, "intercord-transfer", undefined]);
    state.ownership = { owner: bob, revision: 2, targets: [{ member: carol }] };
    assert.deepEqual([alice, bob, carol].map(entry), [undefined, "intercord-agree", undefined]);
    agreed.current = 3; // It can be newer than the view that offered it.
    assert.equal(entry(bob), undefined);
    Object.assign(state, { ended: true, ownership: { owner: bob, revision: 4 } });
    assert.equal(entry(bob), undefined);
});

test("Discord's own words are used, and a missing one still leaves a name", () => {
    const load = i18n => createRuntime().load("discordText.tsx", "", { i18n });
    const intl = { string: message => message, formatToPlainString: (message, values) => message.replace("{user}", values.user) };
    const spanish = load({ intl, t: { J2TBi3: "Salir del servidor", WnpUBi: "Banear a {user}" } });
    assert.deepEqual([spanish.leaveServer(), spanish.discordText("WnpUBi", "Ban x", { user: "Bob" })], ["Salir del servidor", "Banear a Bob"]);
    const changed = load({ intl, t: {} });
    assert.deepEqual([changed.leaveServer(), changed.discordText("WnpUBi", "Ban Bob", { user: "Bob" })], ["Leave Server", "Ban Bob"]);
});

test("Escapes in quick succession close a dialog but not the community behind it", () => {
    const view = workspace();
    view.state.modal = true;
    view.escape({ key: "Escape", timeStamp: 1000 }, [{}, view.body]);
    view.state.modal = false;
    for (const timeStamp of [1300, 2100, 2900]) assert.equal(view.escape({ key: "Escape", timeStamp }, [view.body]), false);
    assert.deepEqual(view.events, []);
    view.escape({ key: "Escape", timeStamp: 4000 }, [view.body]);
    assert.deepEqual(view.events, ["close", "focus"]);
});
