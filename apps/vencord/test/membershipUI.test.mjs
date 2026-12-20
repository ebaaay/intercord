import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import { deliverDraft, hasReplyTarget } from "../plugin/draft.ts";
import { createHistorySync, guardHistoryWrite, refreshHistory, mergeHistoryPages } from "../plugin/historySync.ts";
import { address, alice, base, bob, first as destination, fixture as hostFixture, native } from "./desktopFixture.mjs";

const { canPost } = await import("../plugin/chat.ts");
const active = { state: "active", memberId: alice };
const inactive = { state: "inactive", memberId: alice };

function compile(name, extra) {
    const source = readFileSync(new URL("../plugin/" + name, import.meta.url), "utf8");
    return ts.transpileModule(source + "\nexport { " + extra + " };", {
        fileName: name,
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React }
    }).outputText;
}
const admission = compile("Membership.tsx", "openVisit, MembershipPrompt");
const community = compile("Community.tsx", "loadDirectory, Conversation");

// Run the real click, status, history and editor callbacks with synthetic IPC.
// No network, host credentials, Discord runtime or real timers are involved.
function fixture(overrides = {}, api = {}, accountId = "123", room = {}) {
    const calls = [];
    const client = Object.fromEntries(Object.entries({
        observe: () => destination, signIn: () => inactive, join: () => active,
        status: () => active, close() {}, cancel() {}, signOut: () => true, ownership: () => undefined,
        transfer: () => { throw new Error("No ownership transfer"); }, ...overrides
    }).map(([key, implementation]) => [key, async (...args) => {
        calls.push([key, ...args]);
        return implementation(...args);
    }]));
    const apiCalls = [];
    const chat = Object.fromEntries(Object.entries(api).map(([key, implementation]) => [key, (...args) => {
        apiCalls.push(key);
        return implementation(...args);
    }]));
    const states = [];
    const timers = new Set();
    const cleanup = [];
    const stub = () => {};
    let hookIndex = 0;
    const host = {
        api: chat, live: { watch: assert.fail }, Button: "button", Paragraph: "p",
        useRef: current => ({ current }),
        useMemo: make => make(),
        useState(initial) {
            const i = hookIndex++;
            if (i >= states.length) states.push(initial);
            return [states[i], next => { states[i] = typeof next === "function" ? next(states[i]) : next; }];
        },
        useLayoutEffect(run) { cleanup.push(run()); },
        useEffect(run) { cleanup.push(run()); },
        findByCodeLazy: () => stub, findByPropsLazy: () => ({}), findCssClassesLazy: () => ({}),
        findExportedComponentLazy: stub, findComponentByCodeLazy: () => "editor",
        useChannelRecord: stub, classes: stub, canPost, hasReplyTarget,
        createHistorySync, guardHistoryWrite, refreshHistory, mergeHistoryPages, deliverDraft
    };
    function load(code) {
        const exports = {};
        const document = { addEventListener: stub, removeEventListener: stub, activeElement: { matches: () => false } };
        runInNewContext(code, {
            exports, document, crypto, require: () => host,
            React: { createElement: (type, props, ...children) => ({ ...props, type, children }) },
            setTimeout(fn, ms) {
                const timer = { fn, ms };
                timers.add(timer);
                return timer;
            },
            clearTimeout(timer) { timers.delete(timer); }
        });
        return exports;
    }
    const { openVisit, MembershipPrompt: PromptView } = load(admission);
    function MembershipPrompt(mainScreen) {
        return PromptView({ screen: mainScreen.state === "active" && mainScreen.confirmation ? mainScreen.confirmation : mainScreen });
    }
    const { loadDirectory, Conversation } = load(community);
    let screen, close, unmountConversation, draftState;
    function display(next) {
        // Membership renders its child only while active. Model that unmount
        // through the real Conversation effects, not a fixture-only guard.
        if (screen?.state === "active" && next?.state !== "active" ||
            screen?.state === "prompt" && /^(Left|Couldn't confirm)/.test(next?.title ?? "")) {
            unmountConversation?.();
            unmountConversation = undefined;
        }
        // The real Membership keeps the active child mounted while rendering
        // a leave confirmation in a sibling dialog.
        screen = next?.state === "active" && next.confirmation
            ? { ...next.confirmation, session: next.session } : next;
    }
    const required = { current: false };
    function start() {
        close = openVisit(client, { accountId, address, onClose: () => display(undefined) }, display, start, required);
    }
    start();
    function find(node, match) {
        if (match(node)) return node;
        for (const child of node?.children ?? []) {
            const found = find(child, match);
            if (found) return found;
        }
    }
    return {
        get screen() { return screen; },
        calls, apiCalls, chat, timers, states,
        close() { close(); display(undefined); cleanup.splice(0).forEach(fn => fn?.()); },
        directory: () => loadDirectory(address, screen.session),
        input() { return find(MembershipPrompt(screen), item => item?.type === "input"); },
        action(label, value) {
            const view = MembershipPrompt(screen);
            const input = find(view, item => item?.type === "input");
            if (input) input.ref.current = { value, reportValidity: () => !!value && new RegExp("^" + input.pattern + "$", "v").test(value) };
            return find(view, item => item?.type === "button" && item.children[0] === label)?.onClick;
        },
        async tick(ms) {
            const timer = [...timers].find(t => t.ms === ms);
            assert.ok(timer, "No scheduled check for " + ms);
            timers.delete(timer);
            await timer.fn();
        },
        conversation(server, text, refresh = assert.fail) {
            const { session } = screen;
            const firstEffect = cleanup.length;
            const value = {
                address, server, session, channel: server.channels[0], ...room,
                revoked: session.disconnect, refreshDirectory: { current: refresh }
            };
            draftState = { text };
            function render() {
                hookIndex = 0;
                const view = Conversation({ room: value, draft: draftState, update: change => {
                    draftState = { ...draftState, ...change };
                } });
                const form = view.chat.children.find(child => child?.room);
                const footer = form.type(form);
                return { view, form, footer };
            }
            const { footer } = render();
            const editor = find(footer, item => item?.type?.name === "DiscordComposer");
            const exit = find(footer, item => item?.type === "button" && item.children[0] === "Sign out");
            const leave = find(footer, item => item?.type === "button" && item.children[0] === "Leave community");
            const transfer = () => find(render().footer, item => item?.type === "button" && item.children[0] === "Transfer ownership");
            const dialog = () => {
                const current = find(render().footer, item => item?.type === "div" && item["aria-label"] === "Transfer ownership");
                if (!current) return undefined;
                const select = find(current, item => item?.type === "select");
                const confirm = find(current, item => item?.type === "button" && (item.children[0] === "Confirm transfer" || item.children[0] === "Transferring"));
                const cancel = find(current, item => item?.type === "button" && item.children[0] === "Cancel");
                return { node: current, select, confirm, cancel };
            };
            const result = { editor: editor.type(editor), signOut: exit.onClick, leave: leave.onClick,
                transfer: () => transfer(), dialog,
                choose: id => dialog()?.select.onChange({ target: { value: id } }),
                confirm: () => dialog()?.confirm.onClick(), cancel: () => dialog()?.cancel.onClick(),
                draft: () => draftState };
            const effects = cleanup.splice(firstEffect);
            unmountConversation = () => { effects.forEach(fn => fn?.()); draftState = undefined; };
            return result;
        }
    };
}

function desktop(account, room) {
    const event = { sender: new EventEmitter() };
    const methods = ["observe", "signIn", "join", "cancel", "close", "signOut", "leave", "status", "community", "history", "send", "ownership", "transfer"];
    const bridge = Object.fromEntries(methods.map(key => [key, (...args) => native[key](event, ...args)]));
    return fixture(bridge, bridge, account, room);
}

async function settle(ui) {
    for (let i = 0; i < 32; i++) {
        await setImmediate();
        if (ui.screen?.state === "active") return;
        if (ui.screen.title === "Checking community") continue;
        if (![...ui.timers].some(t => t.ms === 750)) return;
        await ui.tick(750);
    }
    assert.fail("Timed out in " + ui.screen.title);
}

test("two isolated UI owners join, exchange, refresh, sign out independently and restore both authors after simulated session loss", async t => {
    const lab = hostFixture(t);
    async function sign(account, member, joining) {
        const ui = desktop(account);
        await settle(ui);
        const initial = lab.requests.length;
        assert.deepEqual(ui.screen.destination, destination);
        assert.match(ui.screen.detail, /simulated identities/);
        const approve = ui.action("Sign in to join");
        approve();
        approve();
        await settle(ui);
        assert.ok(!lab.requests.slice(initial).some(r => r.path.endsWith("/channels") || r.path.endsWith("/messages")));
        if (joining) {
            assert.equal(ui.screen.title, "You're not a member yet");
            assert.ok(!lab.members.has(member));
            const join = ui.action("Join community");
            join();
            join();
            await settle(ui);
        }
        assert.equal(ui.screen.session?.memberId, member, ui.screen.title);
        return ui;
    }
    async function open(ui, text) {
        const current = await ui.directory();
        // Reflect the refreshed directory in the roster ref retained by the mounted history hook.
        let refresh;
        const chat = ui.conversation(current, text, () => {
            refresh = ui.directory().then(data => current.members.splice(0, current.members.length, ...data.members));
        });
        await setImmediate();
        assert.equal(chat.editor.accessibilityLabel, "Message #general as Member " + current.memberId.slice(2, 10));
        return { ...chat, refreshed: () => refresh };
    }
    const a = await sign("101", alice, true);
    const ac = await open(a, "Alice says hello");
    assert.equal((await ac.editor.onSubmit()).shouldClear, true);
    const b = await sign("102", bob, true);
    const bc = await open(b, "Hi Alice");
    assert.equal(b.states[0][0].authorId, alice);
    assert.equal((await bc.editor.onSubmit()).shouldClear, true);
    await a.tick(4000);
    assert.equal(a.states[0].length, 1, "don't render an unknown member against a stale roster");
    assert.ok(ac.refreshed());
    await ac.refreshed();
    await a.tick(4000);
    await b.tick(4000);
    const expected = [[alice, "Alice says hello"], [bob, "Hi Alice"]];
    const view = ui => Array.from(ui.states[0], row => [row.authorId, row.content]);
    assert.deepEqual(view(a), expected);
    assert.deepEqual(view(b), expected);
    assert.equal(lab.sessions.size, 2);
    const { visit, origin, id } = a.screen.session;
    const oldPoll = [...a.timers].find(timer => timer.ms === 4000);
    assert.ok(oldPoll);
    const logoutStart = lab.requests.length;
    await ac.signOut();
    assert.equal(a.screen.title, "Signed out on this device");
    assert.equal(a.screen.state, "prompt");
    assert.equal(a.timers.size, 0);
    assert.equal(lab.sessions.size, 1);
    assert.deepEqual(lab.requests.slice(logoutStart).map(({ method, path }) => [method, path]),
        [["DELETE", base + "/membership/session"]]);

    const ipcStart = a.apiCalls.length;
    const networkStart = lab.requests.length;
    await oldPoll.fn();
    assert.equal((await ac.editor.onSubmit()).shouldClear, false);
    assert.equal(a.apiCalls.length, ipcStart, "retained A controls must not initiate chat IPC");

    // Independently verify the native guard even if a stale callback reaches
    // the bridge. A rejected HTTP request would not satisfy this assertion.
    const channel = [address, origin, id, "general"];
    await assert.rejects(a.chat.history(...channel, visit), { message: "No member session" });
    await assert.rejects(a.chat.send(...channel, "Must not send", crypto.randomUUID(), undefined, undefined, visit),
        { message: "No member session" });
    assert.deepEqual(lab.requests.slice(networkStart), [], "no A member, anonymous or guest request");
    assert.equal(lab.messages.length, expected.length);
    assert.deepEqual(lab.members, new Set([alice, bob]));

    await b.tick(4000);
    assert.deepEqual(view(b), expected);
    assert.equal((await bc.editor.onSubmit()).shouldClear, true);
    const secondPost = lab.messages.at(-1);
    assert.equal(secondPost.authorId, bob);
    assert.equal(secondPost.content, "Hi Alice");
    assert.notEqual(secondPost.id, lab.messages.at(-2).id);
    const writes = lab.requests.slice(networkStart).filter(({ method }) => method === "POST");
    assert.equal(writes.length, 1);
    assert.equal(writes[0].path, "/v1/channels/general/messages");
    assert.equal(lab.sessions.get(writes[0].auth), bob);
    expected.push([bob, "Hi Alice"]);
    const bHistoryStart = lab.requests.length;
    await b.tick(4000);
    assert.ok(lab.requests.slice(bHistoryStart).some(({ method, path, auth }) =>
        method === "GET" && path === "/v1/channels/general/messages" && lab.sessions.get(auth) === bob));
    assert.deepEqual(view(b), expected);
    // This models a session reset, not a database or gateway restart.
    lab.sessions.clear();
    await b.tick(4000);
    await setImmediate();
    assert.equal(b.screen.title, "Disconnected on this device");
    a.close();
    b.close();
    const ar = await sign("101", alice, false);
    const br = await sign("102", bob, false);
    await open(ar, "");
    await open(br, "");
    assert.deepEqual(view(ar), expected);
    assert.deepEqual(view(br), expected);
    assert.equal(lab.requests.filter(r => r.path.endsWith("/membership/join")).length, 2);
    assert.equal(lab.requests.filter(r => r.path.endsWith("/messages") && r.method === "POST").length, 3);
    assert.equal(lab.requests.filter(r => r.path.endsWith("/membership/resume")).length, 4);
    ar.close();
    br.close();
    for (const ui of [a, b, ar, br]) assert.equal(ui.timers.size, 0);
});

test("failed and ambiguous joins retire the offer; a fresh sign-in recovers a committed membership", async () => {
    for (const join of [() => ({ state: "active", memberId: bob }), () => { throw new Error("Untrusted transport detail"); }]) {
        let attempts = 0;
        const ui = fixture({ signIn: () => ++attempts === 1 ? inactive : active, join });
        await setImmediate();
        ui.action("Sign in to join")();
        await setImmediate();
        ui.action("Join community")();
        await setImmediate();
        assert.equal(ui.screen.title, "Couldn't confirm your join");
        assert.equal(ui.action("Join community"), undefined);
        ui.action("Check again")();
        await setImmediate();
        const visits = ui.calls.filter(([key]) => key === "observe");
        assert.notEqual(visits[0][1], visits[1][1]);
        ui.action("Sign in to join")();
        await setImmediate();
        assert.equal(ui.screen.session.memberId, alice);
        assert.equal(ui.calls.filter(([key]) => key === "join").length, 1);
        ui.close();
    }
});

test("cancellation and account changes invalidate old prompts and late identity results", async () => {
    for (const cancel of [true, false]) {
        const delayed = Promise.withResolvers();
        const ui = fixture({ signIn: () => delayed.promise });
        await setImmediate();
        const approve = ui.action("Sign in to join");
        approve();
        if (cancel) ui.action("Cancel")();
        else ui.close();
        approve();
        delayed.resolve(active);
        await setImmediate();
        assert.equal(ui.screen?.session, undefined);
        assert.equal(ui.timers.size, 0);
        assert.deepEqual(ui.calls.map(([key]) => key), cancel ? ["observe", "signIn", "cancel", "close"] : ["observe", "signIn", "close"]);
    }
});

test("only an inactive member after consent can submit an invite, once", async t => {
    const invite = Buffer.alloc(32, 9).toString("base64url");
    const lab = hostFixture(t, { invite });
    lab.metadata.membership.direct = false;
    const ui = desktop("101");
    await settle(ui);
    assert.equal(ui.input(), undefined);
    assert.match(ui.screen.detail, /invite code/);
    ui.action("Sign in")();
    await settle(ui);
    assert.ok(ui.input());
    ui.action("Join with invite", "bad")();
    assert.equal(ui.calls.some(([key]) => key === "join"), false);
    const submit = ui.action("Join with invite", invite);
    submit();
    submit();
    await settle(ui);
    assert.equal(ui.screen.session.memberId, alice);
    assert.equal(ui.calls.filter(([key]) => key === "join").length, 1);
    ui.close();
});

test("closed admission, failed discovery and expired sessions do not enter public or member chat", async () => {
    const closed = fixture({ observe: () => ({ ...destination, direct: false }) });
    const failed = fixture({ observe: () => ({ state: "failed" }) });
    const ordinary = fixture({ observe: () => ({ state: "unsupported" }) });
    let lookup = 0;
    const existing = fixture({ signIn: () => active, status: () => ({ state: "expired" }),
        observe: () => lookup++ === 0 ? destination : { state: "unsupported" } });
    await setImmediate();
    assert.equal(ordinary.screen.state, "public");
    assert.equal(failed.screen.title, "Couldn't verify this community");
    assert.equal(failed.screen.detail, "Check the address or try again.");
    closed.action("Sign in")();
    existing.action("Sign in to join")();
    await setImmediate();
    assert.equal(closed.action("Join community"), undefined);
    assert.match(closed.screen.detail, /invite code/);
    await existing.tick(5000);
    assert.equal(existing.screen.title, "Session expired");
    existing.action("Check again")();
    await setImmediate();
    assert.equal(existing.screen.state, "prompt");
    for (const ui of [closed, failed, ordinary, existing]) ui.close();
});

test("verified membership unavailable in this build cannot fall back on retry", async () => {
    const { name, domain, origin, id } = destination;
    const unavailable = { state: "unavailable", name, domain, origin, id };
    let observations = 0;
    const ui = fixture({ observe: () => ++observations === 1 ? unavailable : { state: "unsupported" } });
    await setImmediate();
    assert.equal(ui.screen.title, "Membership required");
    assert.equal(ui.screen.detail, "Member access isn't enabled in this build.");
    assert.equal(ui.screen.destination, unavailable);
    assert.equal(ui.action("Sign in"), undefined);
    assert.equal(ui.action("Sign in to join"), undefined);
    assert.equal(ui.action("Join community"), undefined);
    ui.action("Check again")();
    await setImmediate();
    assert.equal(ui.screen.state, "prompt");
    assert.equal(ui.screen.title, "Couldn't verify this community");
    assert.deepEqual(ui.calls.map(([key]) => key), ["observe", "close", "observe", "close"]);
    assert.equal(ui.timers.size, 0);
});

test("directory scope mismatches disconnect before any history is shown", async () => {
    for (const changed of [{ id: "other" }, { origin: "https://elsewhere.example" }, { domain: "elsewhere.example" },
        { memberId: undefined }, { memberId: bob }, { members: [{ id: bob }] }]) {
        const ui = fixture({ signIn: () => active }, {
            async community() { return { ...destination, memberId: alice, members: [{ id: alice }], ...changed }; }
        });
        await setImmediate();
        ui.action("Sign in to join")();
        await setImmediate();
        await assert.rejects(ui.directory(), /session changed/);
        assert.equal(ui.screen.title, "Disconnected on this device");
        ui.close();
    }
});

test("leaving is confirmed, cancellable, and ignores stale completion", async () => {
    const delayed = Promise.withResolvers();
    const ui = fixture({ leave: () => delayed.promise });
    await setImmediate();
    ui.action("Sign in to join")();
    await setImmediate();
    ui.action("Join community")();
    await setImmediate();
    ui.screen.session.leave();
    assert.equal(ui.screen.title, "Leave community?");
    const stale = ui.action("Confirm leave");
    ui.action("Cancel")();
    stale();
    assert.equal(ui.screen.state, "active");
    await ui.tick(5000);
    assert.deepEqual(ui.calls.map(([key]) => key), ["observe", "signIn", "join", "status"]);
    ui.screen.session.leave();
    const confirm = ui.action("Confirm leave");
    confirm();
    confirm();
    assert.equal(ui.calls.filter(([key]) => key === "leave").length, 1);
    assert.equal(ui.screen.title, "Leaving community");
    ui.close();
    delayed.resolve(true);
    await setImmediate();
    assert.equal(ui.screen, undefined);
});

for (const failed of [false, true]) {
    test("member footer requires confirmation and reports " + (failed ? "uncertain departure" : "success"), async t => {
        const lab = hostFixture(t, { leaveStatus: failed ? 503 : undefined });
        lab.members.add(alice);
        const ui = desktop("101");
        await settle(ui);
        ui.action("Sign in to join")();
        await settle(ui);
        const chat = ui.conversation(await ui.directory(), "unsent draft");
        await setImmediate();
        chat.leave();
        assert.equal(ui.screen.destination.id, destination.id);
        assert.match(ui.screen.detail, /all devices/);
        assert.ok(!lab.requests.some(r => r.method === "DELETE"));
        ui.action("Cancel")();
        assert.equal(ui.screen.state, "active");
        assert.equal(chat.draft().text, "unsent draft", "cancelling leave preserves the mounted draft");
        chat.leave();
        ui.action("Confirm leave")();
        await setImmediate();
        assert.equal(ui.screen.title, failed ? "Couldn't confirm whether you left" : "Left community");
        assert.equal(ui.timers.size, 0);
        assert.equal(lab.members.has(alice), failed);
        assert.deepEqual(lab.requests.filter(r => r.method === "DELETE").map(r => r.path), [base + "/membership"]);
        ui.close();
    });
}

const ownerProof = { owner: alice, revision: 0, targets: [{ member: bob, generation: 1 }] };

async function joinCommunity(lab, account, room = {}) {
    const ui = desktop(account, room);
    await settle(ui);
    ui.action("Sign in to join")();
    await settle(ui);
    return ui;
}

async function openChat(ui, text = "unsent draft") {
    return ui.conversation(await ui.directory(), text);
}

for (const ownership of [
    { name: "unproven owner state", room: {} },
    { name: "non-owner view", room: { ownership: { owner: bob, revision: 0, targets: [{ member: bob, generation: 1 }] } } },
    { name: "no eligible targets", room: { ownership: { owner: alice, revision: 0, targets: [] } } }
]) {
    test("ownership transfer control honors " + ownership.name, async t => {
        const lab = hostFixture(t, { owner: alice });
        lab.members.add(alice);
        lab.members.add(bob);
        const ui = await joinCommunity(lab, "101", ownership.room);
        const chat = await openChat(ui);
        await setImmediate();
        const button = chat.transfer();
        assert.equal(chat.dialog(), undefined);
        if (ownership.room.ownership?.owner === alice) {
            assert.ok(button, "owner without targets sees a disabled action");
            assert.equal(button.disabled, true);
        } else {
            assert.equal(button, undefined, "no transfer action outside proven owner state with a target");
        }
        ui.close();
    });
}
test("owner can open, cancel and confirm a transfer from the member footer", async t => {
    const lab = hostFixture(t, { owner: alice });
    lab.members.add(alice);
    lab.members.add(bob);
    const ui = await joinCommunity(lab, "101", { ownership: ownerProof });
    const chat = await openChat(ui);
    await setImmediate();
    const button = chat.transfer();
    assert.ok(button, "owner with candidates sees transfer action");
    assert.equal(button.disabled, false);
    assert.equal(chat.dialog(), undefined);
    button.onClick();
    const dialog = chat.dialog();
    assert.ok(dialog);
    assert.equal(dialog.select.value, "");
    assert.equal(dialog.confirm.disabled, true);
    chat.choose(bob);
    assert.equal(chat.dialog().confirm.disabled, false);
    chat.cancel();
    assert.equal(chat.dialog(), undefined);
    assert.ok(!lab.requests.some(r => r.path === base + "/ownership/transfer"));

    chat.transfer().onClick();
    chat.choose(bob);
    chat.confirm();
    await setImmediate();
    assert.deepEqual(lab.requests.filter(r => r.method === "POST" && r.path === base + "/ownership/transfer")
        .map(r => r.body), [{ target: bob, target_generation: 1, revision: 0 }]);
    assert.equal(chat.dialog(), undefined);
    assert.equal(chat.draft().text, "unsent draft");
    ui.close();
});

test("failed ownership transfer reports uncertainty and keeps the dialog open until retry", async t => {
    const options = { owner: alice, transferStatus: 503 };
    const lab = hostFixture(t, options);
    lab.members.add(alice);
    lab.members.add(bob);
    const ui = await joinCommunity(lab, "101", { ownership: ownerProof });
    const chat = await openChat(ui);
    await setImmediate();
    chat.transfer().onClick();
    chat.choose(bob);
    chat.confirm();
    await setImmediate();
    assert.equal(ui.screen.state, "active", "an uncertain transfer must not close the active visit");
    const failed = chat.dialog();
    assert.ok(failed);
    assert.match(failed.node.children.find(child => child?.type === "span" && child.role === "alert")?.children?.[0] ?? "",
        /Couldn't confirm ownership transfer/);
    assert.equal(chat.draft().text, "unsent draft");
    assert.equal(lab.requests.filter(r => r.path === base + "/ownership/transfer").length, 1);

    delete options.transferStatus;
    chat.confirm();
    await setImmediate();
    assert.equal(chat.dialog(), undefined);
    assert.equal(lab.ownershipOwner, bob);
    assert.equal(chat.draft().text, "unsent draft");
    ui.close();
});

test("double-clicked transfer confirmation sends one mutation and stays busy until completion", async t => {
    const options = { owner: alice, delay: base + "/ownership/transfer" };
    const lab = hostFixture(t, options);
    lab.members.add(alice);
    lab.members.add(bob);
    const ui = await joinCommunity(lab, "101", { ownership: ownerProof });
    const chat = await openChat(ui);
    await setImmediate();
    chat.transfer().onClick();
    chat.choose(bob);
    const confirm = chat.dialog().confirm.onClick;
    confirm();
    confirm();
    await setImmediate();
    assert.equal(lab.requests.filter(r => r.path === base + "/ownership/transfer").length, 1);
    assert.equal(chat.dialog().confirm.disabled, true);
    chat.cancel();
    assert.ok(chat.dialog(), "cancel is ignored while a transfer is in flight");
    options.release();
    for (let i = 0; i < 2; i++) await setImmediate();
    assert.equal(chat.dialog(), undefined);
    assert.equal(chat.draft().text, "unsent draft");
    assert.equal(lab.ownershipOwner, bob);
    assert.equal(lab.requests.filter(r => r.path === base + "/ownership/transfer").length, 1);
    ui.close();
});

test("unauthorized transfer retires the visit instead of leaving a stale action", async t => {
    const options = { owner: alice, transferStatus: 401 };
    const lab = hostFixture(t, options);
    lab.members.add(alice);
    lab.members.add(bob);
    const ui = await joinCommunity(lab, "101", { ownership: ownerProof });
    const chat = await openChat(ui);
    await setImmediate();
    chat.transfer().onClick();
    chat.choose(bob);
    chat.confirm();
    await setImmediate();
    assert.equal(ui.screen.title, "Disconnected on this device");
    assert.equal(ui.screen.state, "prompt");
    ui.close();
});
