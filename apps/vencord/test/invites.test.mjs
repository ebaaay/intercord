import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { createRuntime, modules } from "./componentRuntime.mjs";

const { hasInvite, rememberInvite, splitInvite, validInviteCode, waitingInvite, forgetInvite, inviteText } = modules["./inviteCodes"];
const { inviteActions } = modules["./inviteActions"];
const code = "c".repeat(42) + "A", alice = "m_" + "A".repeat(43), bob = "m_" + "B".repeat(42) + "A";
const pin = { name: "Retro", address: "games.example/retro", after: 0 };
const invite = (n, changes) => ({ id: "inv-" + String(n).padStart(32, "0"), inviter: alice, created: n, expires: 1_800_000_000_000, remaining: 1, maxUses: 1, ...changes });

test("a pasted invite is split from its address, and only a whole code counts", () => {
    assert.deepEqual(splitInvite(inviteText(pin.address, code)), { address: pin.address, code });
    assert.deepEqual(splitInvite(" games.example#" + code + " \n"), { address: " games.example", code });
    assert.deepEqual(splitInvite("games.example/retro"), { address: "games.example/retro" });
    for (const bad of ["", code.slice(1), code + "A", "c".repeat(42) + "b", code + "#" + code]) {
        assert.equal(splitInvite("games.example#" + bad).code, null, bad);
        assert.equal(validInviteCode(bad), false);
    }
});

test("a pasted code is dropped after the seven days that an invite can last", t => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
    rememberInvite(pin.address, code);
    t.mock.timers.tick(7 * 86_400_000 - 1);
    assert.equal(waitingInvite(pin.address), code);
    t.mock.timers.tick(1);
    assert.equal(waitingInvite(pin.address), undefined);
    // The other way round it would come back when the clock is set back.
    t.mock.timers.setTime(1_800_000_000_000);
    assert.equal(waitingInvite(pin.address), undefined);
});

test("a pasted code waits for its own address, and old ones are dropped", () => {
    rememberInvite(pin.address, code);
    assert.equal(waitingInvite(pin.address), code);
    assert.equal(waitingInvite("other.example"), undefined);
    forgetInvite(pin.address);
    assert.equal(waitingInvite(pin.address), undefined);
    for (let i = 0; i < 40; i++) rememberInvite("a" + i + ".example", code);
    assert.equal(waitingInvite("a7.example"), undefined);
    assert.equal(waitingInvite("a8.example"), code);
    for (let i = 0; i < 40; i++) forgetInvite("a" + i + ".example");
});

test("an invite in a message is noticed", () => {
    for (const text of ["games.example/retro#" + code, "Come: games.example#" + code + ".", "`#" + code + "`"]) assert.equal(hasInvite(text), true, text);
    for (const text of ["", "#general", code, "#" + code + "A", "#" + code.slice(1), "x#" + "b".repeat(43)]) assert.equal(hasInvite(text), false, text);
    const ui = createRuntime();
    const { InviteWarning } = ui.load("InviteWarning.tsx", "InviteWarning");
    ui.render(InviteWarning, { text: "games.example/retro#" + code });
    assert.match(ui.text(), /Everyone who can read it can use the invite/);
    assert.ok(!ui.text().includes(code));
    ui.render(InviteWarning, { text: "Hello" });
    assert.equal(ui.text(), "");
});

test("every message box warns about an invite before it is sent", () => {
    const channel = { id: "general", name: "general", type: "text", canSend: true };
    const server = { id: "retro", origin: "https://host.test", name: "Retro", canSend: true, members: [] };
    const ui = createRuntime();
    const { Composer } = ui.load("Composer.tsx", "Composer", { Tooltip: ({ children }) => children[0]({}) });
    const show = text => ui.render(Composer, { room: { channel, server }, people: [], draft: { text, plain: true }, update() {}, send: assert.fail, sent() {} });
    show("Hello");
    assert.doesNotMatch(ui.text(), /contains an invite/);
    show("games.example/retro#" + code);
    assert.match(ui.text(), /contains an invite/);
    for (const [file, text] of [["ForumConversation.tsx", 'title + "\\n" + content'], ["ForumThreadView.tsx", "reply"]]) {
        assert.ok(readFileSync(new URL("../plugin/" + file, import.meta.url), "utf8").includes(`<InviteWarning text={${text}} />`), file);
    }
});

test("no code is logged on its way to the dialog", async t => {
    const logs = ["log", "info", "warn", "error", "debug"].map(name => t.mock.method(console, name, () => {}));
    const answer = { state: "created", invite: invite(1), code };
    const actions = inviteActions({ createInvite: async () => answer }, "visit", alice, () => true);
    assert.equal(await actions.create(60, 1, "r"), answer);
    assert.equal(logs.reduce((sum, log) => sum + log.mock.callCount(), 0), 0);
});

test("a dialog learns and does nothing once the visit has ended", async () => {
    let open = true;
    const calls = [], answer = Promise.withResolvers();
    const actions = inviteActions({ invites: visit => { calls.push(visit); return answer.promise; } }, "visit", alice, () => open);
    const listing = actions.list();
    open = false;
    answer.resolve({ state: "listed", all: true, invites: [] });
    await assert.rejects(listing, /No member session/);
    await assert.rejects(actions.list(), /No member session/);
    assert.deepEqual(calls, ["visit"]);
});

function dialog(name, actions, extra) {
    const time = { now: 10_000 }, logged = [];
    const log = Object.fromEntries(["log", "info", "warn", "error", "debug"].map(name => [name, (...args) => logged.push(args)]));
    const ui = createRuntime({ globals: { performance: { now: () => time.now }, console: log } }), copied = [], closed = [], managed = [];
    // The runtime expands elements, so give the stub modal's buttons as elements.
    const element = (type, props, ...children) => ({ type, key: props?.key, props: { ...props, children } });
    const module = ui.load("Invites.tsx", "CreateInvite, InviteManager", {
        Modal: props => [props.title, ...(props.actions ?? []).map(({ text, onClick, disabled }) => element("button", { key: text, onClick, disabled }, text)), props.children],
        Select: "select", Flex: ({ children }) => children, copyWithToast: (...args) => copied.push(args),
        getIntlMessageFromHash: () => "Invite to Server", openModal() {}, ...extra
    });
    ui.render(module[name], { modal: { onClose: () => closed.push(true) }, pin, actions: { memberId: alice, ...actions }, manage: () => managed.push(true) });
    return {
        ui, copied, closed, managed, time, logged,
        async press(label) { const node = ui.button(label); assert.ok(node, "no button " + label); assert.ok(!node.props.disabled, label + " is disabled"); node.props.onClick(); await ui.settle(); },
        async choose(label, value) { ui.find(label).props.select(value); await ui.settle(); }
    };
}

test("the select overlay receives expanded state for an invite choice only", () => {
    const { inviteChoicePatch } = createRuntime().load("Invites.tsx", "inviteChoicePatch");
    const [{ match, replace }] = inviteChoicePatch.replacement;
    const source = '(id,open)=>({"aria-label":label,buttonRef:ref,' +
        'buttonProps:{...null!=id?{id:id}:{},style:{marginLeft:-4},role:"combobox","aria-haspopup":"listbox","aria-controls":open?popup:void 0,"aria-expanded":open}})';
    const render = new Function("label", "ref", "popup", "return " + source.replace(new RegExp(match.source.replaceAll("\\i", "[$\\w]+")), replace))("Expiry", null, "popup");
    assert.equal(render("ic-invite-choice-1", false)["aria-expanded"], false);
    assert.equal(render("ic-invite-choice-1", true)["aria-expanded"], true);
    assert.equal(render("discord-select", true)["aria-expanded"], undefined);
    assert.equal(render(undefined, false)["aria-expanded"], undefined);
});

test("the listbox exposes the navigation ID as the invite popup target", () => {
    const { inviteListboxPatch } = createRuntime().load("Invites.tsx", "inviteListboxPatch");
    const { match, replace } = inviteListboxPatch.replacement;
    const source = '(props,tab,mode)=>({...props,role:"listbox",tabIndex:tab,"aria-multiselectable":"multiple"===mode,children:[]})';
    const render = new Function("return " + source.replace(new RegExp(match.source.replaceAll("\\i", "[$\\w]+")), replace))();
    assert.equal(render({ "data-list-id": "ic-invite-choice-1-options-2" }, -1, "single").id, "ic-invite-choice-1-options-2");
    assert.equal(render({ "data-list-id": "discord-list" }, -1, "single").id, undefined);
});

test("nothing is created before the click, and the code is shown and copied once", async () => {
    const calls = [];
    const view = dialog("CreateInvite", { create: async (...args) => { calls.push(args); return { state: "created", invite: invite(1, { maxUses: 5, remaining: 5 }), code }; } });
    await view.ui.settle();
    assert.equal(calls.length, 0);
    const controlIds = ["Expire after", "Max number of uses"].map(label => view.ui.find(label).props.id);
    for (const id of controlIds) assert.match(id, /^ic-invite-choice-/);
    assert.notEqual(...controlIds);
    assert.deepEqual(Array.from(view.ui.find("Expire after").props.options, ({ value }) => value), [1800, 3600, 21600, 43200, 86400, 604800]);
    await view.choose("Expire after", 604800);
    await view.choose("Max number of uses", 5);
    await view.press("Create invite");
    assert.deepEqual(calls.map(([age, uses]) => [age, uses]), [[604800, 5]]);
    assert.equal(view.ui.find("Invite").props.value, "games.example/retro#" + code);
    assert.equal(view.copied.length, 0, "nothing is copied without a click");
    await view.press("Copy invite");
    assert.equal(view.copied.length, 0, "the second half of a double click on Create");
    view.time.now += 500;
    await view.press("Copy invite");
    assert.deepEqual(view.logged, []);
    assert.match(view.ui.text(), /Discord’s “Join a Server”, which would send it to Discord/);
    assert.deepEqual(view.copied, [["games.example/retro#" + code, "Invite copied"]]);
    await view.press("Create another");
    assert.equal(view.ui.find("Invite"), undefined);
    assert.ok(!view.ui.text().includes(code));
    await view.press("Create invite");
    assert.notEqual(calls[1][2], calls[0][2], "another invite is another request");
});

test("an unclear answer repeats exactly the same request, and only then", async () => {
    const calls = [];
    const answers = [{ state: "unknown" }, { state: "unknown" }, { state: "used" }, { state: "limited" }];
    const view = dialog("CreateInvite", { create: async (...args) => { calls.push(args); return answers.shift(); } });
    await view.press("Create invite");
    assert.match(view.ui.text(), /the invite may exist/);
    for (const label of ["Expire after", "Max number of uses"]) {
        assert.equal(view.ui.find(label).props.isDisabled, true, "a changed request would conflict");
    }
    await view.press("Try again");
    await view.press("Try again");
    assert.match(view.ui.text(), /can’t be shown any more: it has been used or revoked, or it expired/);
    assert.deepEqual([calls[1], calls[2]], [calls[0], calls[0]]);
    await view.press("Create invite");
    assert.notEqual(calls[3][2], calls[0][2]);
});

test("each refusal says what it means, and a double click sends one request", async () => {
    for (const [answer, text] of [
        [{ state: "denied" }, /don’t have permission/], [{ state: "refused" }, /Nothing was created/],
        [{ state: "limited", retryAfterMs: 61_000 }, /try again in 1:01/], [{ state: "limited" }, /Revoke one/], ["throw", /session here has ended/]
    ]) {
        let calls = 0;
        const view = dialog("CreateInvite", { create: async () => { calls++; if (answer === "throw") throw new Error("No member session"); return answer; } });
        const { onClick } = view.ui.button("Create invite").props;
        onClick(); onClick();
        await view.ui.settle();
        assert.match(view.ui.text(), text);
        assert.equal(calls, 1);
        assert.equal(view.ui.find("Invite"), undefined);
    }
});

test("the list names the maker, use and end of each invite, and revokes only after a second click", async () => {
    let invites = [invite(1), invite(3, { inviter: bob, maxUses: 10, remaining: 7 }), invite(2, { inviter: null, created: null, maxUses: null, remaining: 4 })];
    const revoked = [];
    const view = dialog("InviteManager", {
        list: async () => ({ state: "listed", all: true, invites }),
        revoke: async (id, request) => { revoked.push([id, request]); invites = invites.filter(entry => entry.id !== id); return { state: "revoked" }; }
    });
    await view.ui.settle();
    const rows = () => view.ui.all(({ type }) => type === "li").map(node => view.ui.text(node));
    assert.match(rows()[0], /Made by Member BBBBBBBB3 of 10 used/);
    const named = dialog("InviteManager", { list: async () => ({ state: "listed", all: true, invites }) },
        { membersAt: address => address === pin.address ? [{ id: bob, name: "Bo" }] : [] });
    await named.ui.settle();
    assert.match(named.ui.text(), /Made by Bo3 of 10 used/);
    assert.match(rows()[1], /Made by you0 of 1 used/);
    assert.match(rows()[2], /Added by the operator4 left/);
    const first = () => view.ui.all(({ props }) => props["aria-label"]?.startsWith("Revoke invite. Made by Member"))[0];
    const buttons = () => view.ui.all(({ type }) => type === "li")[0].children.flat(9);
    first().props.onClick();
    await view.ui.settle();
    assert.equal(revoked.length, 0);
    assert.equal(view.ui.all(({ type }) => type === "button", buttons()).map(node => view.ui.text(node)).join(), "Revoke now,Keep",
        "the pressed button stays at the end of the row, so the second click of a double click keeps the invite");
    await view.press("Keep");
    const status = view.ui.all(({ props }) => props.role === "status")[0];
    let focused = 0;
    status.props.ref.current = { focus() { focused++; } };
    first().props.onClick();
    await view.ui.settle();
    await view.press("Revoke now");
    assert.equal(revoked.length, 1);
    assert.equal(revoked[0][0], invite(3).id);
    assert.equal(rows().length, 2);
    assert.match(view.ui.text(), /was revoked/);
    assert.deepEqual([focused, status.props.tabIndex], [1, -1], "the focus goes to the answer, not to Close");
});

test("an unclear revoke is repeated with the same request, and a finished one says so", async () => {
    const answers = [{ state: "unknown" }, { state: "gone" }], requests = [];
    const view = dialog("InviteManager", {
        list: async () => ({ state: "listed", all: false, invites: requests.length < 2 ? [invite(1)] : [] }),
        revoke: async (_id, request) => { requests.push(request); return answers.shift(); }
    });
    await view.ui.settle();
    for (const text of [/revoke it again/, /already ended/]) {
        view.ui.all(({ props }) => props["aria-label"]?.startsWith("Revoke invite."))[0].props.onClick();
        await view.ui.settle();
        await view.press("Revoke now");
        assert.match(view.ui.text(), text);
    }
    assert.equal(requests[0], requests[1]);
    assert.match(view.ui.text(), /^Invites you made/);
    assert.match(view.ui.text(), /You have no working invites/);
});

test("a member without permission sees no list, and a failed read keeps the last one", async () => {
    const denied = dialog("InviteManager", { list: async () => ({ state: "denied" }) });
    await denied.ui.settle();
    assert.match(denied.ui.text(), /don’t have permission to see/);
    assert.equal(denied.ui.all(({ type }) => type === "li").length, 0);

    const answers = [{ state: "listed", all: true, invites: [invite(1)] }, { state: "unavailable" }, { state: "denied" }];
    const view = dialog("InviteManager", { list: async () => answers.shift() });
    await view.ui.settle();
    await view.press("Refresh");
    assert.match(view.ui.text(), /Couldn’t load/);
    assert.equal(view.ui.all(({ type }) => type === "li").length, 1);
    await view.press("Refresh");
    assert.equal(view.ui.all(({ type }) => type === "li").length, 0, "nothing stays after the permission is gone");
});
