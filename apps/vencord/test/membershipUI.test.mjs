import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { deliverDraft, hasReplyTarget, uploadDraftAttachments } from "../plugin/draft.ts";
import { record } from "../plugin/validation.ts";
import { createHistorySync, guardHistoryWrite, memberHistoryRefreshHasGap, refreshHistory, mergeHistoryPages } from "../plugin/historySync.ts";
import { address, alice, base, bob, first as destination, fixture as hostFixture, native, origin, id } from "./desktopFixture.mjs";
import { forgetInvite, keepInvitesOf, rememberInvite, splitInvite, waitingInvite } from "../plugin/inviteCodes.ts";
import * as unreadBadges from "../plugin/unreadBadge.ts";
import { createLoader } from "./pluginLoader.mjs";

const { createRuntime } = await import("./componentRuntime.mjs");
const { canAttach, canPost } = await import("../plugin/chat.ts");
const attachments = await import("../plugin/attachment.ts");
const active = { state: "active", memberId: alice };
const inactive = { state: "inactive", memberId: alice };

function signInScreen() {
    const selector = '.ic-rail-icon[aria-selected="true"]';
    const pin = { matches: query => query.split(",").includes(selector), focus: () => { document.activeElement = pin; } };
    const heading = { matches: () => false, focus: () => { document.activeElement = heading; } };
    const document = { body: {}, activeElement: pin, querySelector: query => query === selector ? pin : null };
    const ui = createRuntime({ globals: { document }, commit(_tree, all) {
        const title = all(node => node.type === "h2")[0];
        if (title) title.props.ref.current = heading;
    } });
    const membership = { observe: async () => destination, cancel: async () => {}, close: async () => {} };
    const { Membership } = ui.load("Membership.tsx", "", { membership });
    const props = { accountId: "123", address, onClose: () => { document.activeElement = document.body; }, children: () => null };
    ui.render(Membership, props);
    return { ui, pin, heading, document };
}

test("opening the sign-in screen from the selected pin focuses its heading", async () => {
    const { ui, document, heading, pin } = signInScreen();
    assert.equal(document.activeElement, pin, "Checking the community must keep focus on the pin");
    await ui.settle();
    assert.ok(ui.button("Sign in to join"));
    assert.equal(document.activeElement, heading);
});

test("cancelling the sign-in screen returns focus to the selected pin", async () => {
    const { ui, document, heading, pin } = signInScreen();
    await ui.settle();
    document.activeElement = heading;
    ui.button("Cancel").props.onClick();
    assert.equal(document.activeElement, pin);
});

// Run the real click, status, history and editor callbacks with synthetic IPC.
// No network, host credentials, Discord runtime or real timers are involved.
function fixture(overrides = {}, api = {}, accountId = "123", room = {}) {
    const calls = [], icons = [], dropped = [], unsent = [], voice = {};
    const client = Object.fromEntries(Object.entries({
        observe: () => destination, signIn: () => inactive, join: () => active,
        status: () => active, close() {}, hide() {}, cancel() {}, signOut: () => true, ownership: () => undefined,
        consentOwnership: () => { throw new Error("No ownership consent"); },
        transfer: () => { throw new Error("No ownership transfer"); },
        timeouts: () => ({ members: [], timeouts: [] }),
        moderate: () => ({ state: "done" }),
        auditLog: () => ({ entries: [], next: null }),
        bans: () => ({ bans: [], more: false }),
        ...overrides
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
        useRef: current => ({ current }), useMemo: make => make(),
        useState(initial) {
            const i = hookIndex++;
            if (i >= states.length) states.push(initial);
            return [states[i], next => { states[i] = typeof next === "function" ? next(states[i]) : next; }];
        },
        useLayoutEffect(run) { cleanup.push(run()); },
        useEffect(run) { cleanup.push(run()); },
        findByCodeLazy: () => stub, findByPropsLazy: () => ({}), findCssClassesLazy: () => ({}),
        findExportedComponentLazy: stub, findComponentByCodeLazy: () => "editor",
        useChannelRecord: stub, classes: stub, canAttach, canPost, hasReplyTarget, record,
        createHistorySync, guardHistoryWrite, memberHistoryRefreshHasGap, refreshHistory, mergeHistoryPages, deliverDraft,
        forgetInvite, splitInvite, waitingInvite, forgetIcon: (...args) => icons.push(args),
        dropAlerts: (...args) => dropped.push(args),
        dropStarted: match => unsent.push(match),
        voice: { signedOut(gone, why) { if (voice.call && gone(voice.call)) { voice.call = undefined; voice.why = why; } } }
    };
    const load = createLoader({ host, modules: { "./unreadBadge": unreadBadges }, globals: {
        document: { addEventListener: stub, removeEventListener: stub, activeElement: { matches: () => false } }, crypto, URL,
        React: { createElement: (type, props, ...children) => ({ ...props, inputType: props?.type, type, children }) },
        setTimeout(fn, ms) {
            const timer = { fn, ms };
            timers.add(timer);
            return timer;
        },
        clearTimeout(timer) { timers.delete(timer); }
    } });
    const { openVisit, MembershipPrompt } = load("Membership.tsx", "openVisit, MembershipPrompt");
    const { loadDirectory, ownershipSummary, ownershipView } = load("Community.tsx", "loadDirectory");
    const { Conversation } = load("Conversation.tsx");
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
    const required = { current: false }, left = [], closed = [];
    function start() {
        // As the real Membership does, end the last visit before the next one.
        close?.();
        close = openVisit(client, { accountId, address: room.address ?? address, onClose: () => { closed.push(true); display(undefined); }, onLeft: host => left.push(host.name) }, display, start, required);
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
        voice,
        get screen() { return screen; },
        calls, icons, dropped, unsent, apiCalls, left, closed, chat, timers, states, ownershipSummary, ownershipView,
        close() { close(); display(undefined); cleanup.splice(0).forEach(fn => fn?.()); },
        directory: () => loadDirectory(address, screen.session),
        // The list of names and values above the text, as shown.
        rows() {
            const shown = [];
            function walk(node) {
                if (Array.isArray(node)) return node.forEach(walk);
                if (node?.type === "dt") shown.push([node.children[0]]);
                if (node?.type === "dd") shown.at(-1).push(node.children.find(child => child?.type === "bdi")?.children[0]);
                walk(node?.children ?? []);
            }
            walk(MembershipPrompt({ screen }));
            return Object.fromEntries(shown);
        },
        input() { return find(MembershipPrompt({ screen }), item => item?.type === "input"); },
        action(label, value) {
            if (screen.run) return { "Confirm leave": screen.run, Cancel: screen.dismiss }[label];
            const view = MembershipPrompt({ screen });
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
                return { footer, view };
            }
            const { footer } = render();
            const editor = find(footer, item => item?.type?.name === "DiscordComposer");
            // The menu of a member and its dialogs, which open outside the conversation.
            const waits = [], ids = {};
            const dialogs = createRuntime({ globals: {
                requestAnimationFrame: call => { call(); }, cancelAnimationFrame: stub, setTimeout: call => { waits.push(call); }, clearTimeout: stub
            } });
            let shown;
            const { offerOwnership, ownershipItem } = dialogs.load("Ownership.tsx", "", {
                Menu: { MenuGroup: "group", MenuItem: "item" },
                Modal: ({ title, notice, actions, children }) => [title, notice && dialogs.element("p", { role: "alert" }, notice.message), children,
                    ...actions.map(({ text, ...props }) => dialogs.element("button", props, text))],
                openModal: (render, options) => { shown = { render, options }; }
            });
            offerOwnership(ids, {
                source: { session, ended: () => screen?.state !== "active", current: () => server, refresh() {} },
                current: () => room.ownership, changed() {}, agreed: { current: -1 }
            });
            const item = (id, member) => {
                const entry = ownershipItem(ids, { id: member, name: "Member" }, {})?.props.children[0].props;
                return entry?.id === id ? entry : undefined;
            };
            const consent = () => item("intercord-agree", bob), transfer = () => item("intercord-transfer", bob);
            const Shown = () => shown ? shown.render({ onClose() { shown = undefined; } }) : null;
            // The buttons do nothing in the first moment, unless a test asks for it.
            const dialog = ({ early = false } = {}) => {
                dialogs.render(Shown, {});
                if (!shown) return undefined;
                if (!early) for (const call of waits.splice(0)) call();
                const one = match => dialogs.all(match)[0];
                const button = (...labels) => labels.map(dialogs.button).find(Boolean)?.props;
                return {
                    text: dialogs.text(), confirm: button("Agree", "Confirm transfer"), close: button("Cancel", "Close"),
                    sure: one(({ props }) => props.type === "checkbox")?.props,
                    alert: dialogs.text(one(({ props }) => props.role === "alert")?.children ?? ""), escape: () => shown.options.onCloseRequest()
                };
            };
            const result = { editor: editor.type(editor), signOut: session.signOut, leave: session.leave, footer,
                consent, transfer, dialog, draft: () => draftState, render };
            const effects = cleanup.splice(firstEffect);
            unmountConversation = () => { effects.forEach(fn => fn?.()); draftState = undefined; };
            return result;
        }
    };
}

function desktop(account, room, event = { sender: new EventEmitter() }) {
    const methods = ["observe", "signIn", "join", "cancel", "close", "hide", "signOut", "leave", "status", "community", "history", "send", "ownership", "consentOwnership", "transfer", "timeouts", "moderate", "bans", "auditLog"];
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
        assert.match(ui.screen.detail, /You have two minutes.*wrong Discord account/);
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
        assert.equal(ui.screen?.title, cancel ? "Intercord ID test sign-in" : undefined);
        assert.equal(ui.timers.size, 0);
        assert.deepEqual(ui.calls.map(([key]) => key), cancel ? ["observe", "signIn", "cancel", "close", "observe"] : ["observe", "signIn", "close"]);
    }
});

test("cancelling a sign-in shows the sign-in screen again, and a late answer changes nothing", async () => {
    for (const late of [active, inactive, { state: "failed", reason: "cancelled" }, { state: "expired" }]) {
        // The answer comes late to the request itself, or to a check while the browser or the code prompt waits.
        for (const polling of [false, true]) {
            const delayed = Promise.withResolvers();
            const ui = fixture(polling ? { signIn: () => ({ state: "pending" }), status: () => delayed.promise } : { signIn: () => delayed.promise });
            await setImmediate();
            ui.action("Sign in to join")();
            await setImmediate();
            const poll = polling ? ui.tick(750) : undefined;
            const cancel = ui.action("Cancel");
            cancel();
            await setImmediate();
            cancel();
            const shown = ui.screen;
            assert.equal(shown.title, "Intercord ID test sign-in");
            delayed.resolve(late);
            await poll;
            await setImmediate();
            assert.equal(ui.screen, shown);
            assert.equal(ui.timers.size, 0);
            assert.equal(ui.closed.length, 0);
            const visits = ui.calls.filter(([key]) => key === "observe").map(([, visit]) => visit);
            assert.equal(visits.length, 2);
            assert.notEqual(visits[0], visits[1]);
            assert.deepEqual(ui.calls.filter(([key]) => key === "cancel" || key === "close"), [["cancel", visits[0]], ["close", visits[0]]]);
            ui.close();
        }
    }
});

test("after a cancelled sign-in one can start over", async t => {
    const lab = hostFixture(t);
    const ui = desktop("123");
    await settle(ui);
    ui.action("Sign in to join")();
    ui.action("Cancel")();
    await settle(ui);
    for (let i = 0; i < 32 && ui.screen.title === "Checking community"; i++) await setImmediate();
    assert.equal(ui.screen.title, "Intercord ID test sign-in");
    assert.ok(!lab.requests.some(r => r.path.endsWith("/membership/resume")));
    ui.action("Sign in to join")();
    await settle(ui);
    assert.equal(ui.screen.title, "You're not a member yet");
    ui.close();
});

test("the other screens still close the community, and so does leaving it while signing in", async () => {
    const never = () => new Promise(() => {});
    for (const [overrides, steps, label] of [
        [{ observe: never }, [], "Cancel"],
        [{}, [], "Cancel"],
        [{}, ["Sign in to join"], "Cancel"],
        [{ join: never }, ["Sign in to join", "Join community"], "Close"]
    ]) {
        const ui = fixture(overrides);
        await setImmediate();
        for (const step of steps) {
            ui.action(step)();
            await setImmediate();
        }
        ui.action(label)();
        assert.equal(ui.closed.length, 1);
        assert.equal(ui.screen, undefined);
        assert.equal(ui.calls.filter(([key]) => key === "observe").length, 1);
    }
    // Escape and the rail end the visit without pressing Cancel.
    const ui = fixture({ signIn: () => ({ state: "pending" }) });
    await setImmediate();
    ui.action("Sign in to join")();
    await setImmediate();
    ui.close();
    assert.deepEqual(ui.calls.map(([key]) => key), ["observe", "signIn", "close"]);
    assert.equal(ui.timers.size, 0);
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

test("a pasted invite is filled in for its own community and used once", async t => {
    const code = Buffer.alloc(32, 9).toString("base64url");
    t.after(() => forgetInvite(address));
    const lab = hostFixture(t, { invite: code });
    lab.metadata.membership.direct = false;
    rememberInvite("other.example", code);
    const plain = desktop("101");
    await settle(plain);
    plain.action("Sign in")();
    await settle(plain);
    assert.equal(plain.input().defaultValue, undefined);
    plain.close();

    rememberInvite(address, code);
    const ui = desktop("102");
    await settle(ui);
    ui.action("Sign in")();
    await settle(ui);
    assert.match(ui.screen.detail, /invite you pasted is filled in/);
    assert.equal(ui.input().defaultValue, code);
    assert.ok(!ui.screen.detail.includes(code));
    ui.action("Join with invite", ui.input().defaultValue)();
    assert.equal(waitingInvite(address), undefined);
    await settle(ui);
    assert.equal(ui.screen.state, "active");
    assert.equal(lab.requests.filter(request => JSON.stringify(request).includes(code)).length, 1);
    ui.close();
    forgetInvite("other.example");
});

test("a whole invite can be pasted as the code, and a refused one is explained without its code", async t => {
    const code = Buffer.alloc(32, 9).toString("base64url"), spent = Buffer.alloc(32, 10).toString("base64url");
    const lab = hostFixture(t, { invite: code, identities: [alice, alice] });
    lab.metadata.membership.direct = false;
    const ui = desktop("101");
    for (const [pasted, sent, title] of [[address + "#" + spent, spent, "This invite doesn't work"], [" " + address + "#" + code + " ", code]]) {
        await settle(ui);
        ui.action("Sign in")();
        await settle(ui);
        ui.action("Join with invite", pasted)();
        await settle(ui);
        assert.equal(lab.requests.at(-1).body?.invite ?? lab.requests.find(request => request.body?.invite === sent)?.body.invite, sent);
        if (!title) break;
        assert.equal(ui.screen.title, title);
        assert.match(ui.screen.detail, /expired, been used up or been revoked/);
        assert.ok(!JSON.stringify(ui.screen).includes(spent));
        ui.action("Check again")();
    }
    assert.equal(ui.screen.session?.memberId, alice);
    ui.close();
});

test("an invite for another community is not sent to this one", async t => {
    const code = Buffer.alloc(32, 9).toString("base64url");
    const lab = hostFixture(t, { invite: code });
    lab.metadata.membership.direct = false;
    lab.discovery.communities.other = "unrelated";
    const [domain] = address.split("/");
    const ui = desktop("101");
    await settle(ui);
    ui.action("Sign in")();
    await settle(ui);
    const sent = () => lab.requests.filter(request => JSON.stringify(request).includes(code)).length;
    for (const [pasted, text] of [
        ["other.example/club#" + code, /is for other\.example\/club, but you are joining intercord\.test\/retro\. It was not sent/],
        [domain + "/other#" + code, /is for intercord\.test\/other/], ["sub." + address + "#" + code, /is for sub\.intercord/],
        [domain + ".evil.example/retro#" + code, /is for intercord\.test\.evil\.example\/retro/],
        ["intеrcord.test/retro#" + code, /is for xn--/], ["https://" + address + "#" + code, /not a whole invite/],
        ["other.example#" + code + "#" + code, /not a whole invite/]
    ]) {
        ui.action("Join with invite", pasted)();
        await settle(ui);
        assert.match(ui.screen.problem, text, pasted);
        assert.ok(!JSON.stringify(ui.screen).includes(code));
        assert.equal(ui.screen.title, "You're not a member yet");
        assert.equal(sent(), 0);
    }
    assert.equal(ui.input().inputType, "password", "nobody nearby can read the code");
    // The same community can be in the sidebar without its slug.
    ui.action("Join with invite", domain + "#" + code)();
    await settle(ui);
    assert.equal(ui.screen.session?.memberId, alice);
    assert.equal(sent(), 1);
    ui.close();
});

test("whole invites treat the bare domain as the discovered default in both directions", async t => {
    const [domain] = address.split("/");
    for (const [joining, target, defaultSlug, matches] of [
        [address, domain, "other", false], [domain, domain + "/other", "retro", false],
        [address, domain, "retro", true], [domain, address, "retro", true]
    ]) {
        await t.test(`${target} at ${joining} (${matches ? "default" : "distinct"})`, async t => {
            const code = Buffer.alloc(32, 9).toString("base64url");
            const lab = hostFixture(t, { invite: code });
            lab.metadata.membership.direct = false;
            if (!matches) {
                lab.discovery.communities.other = "unrelated";
                lab.discovery.default = defaultSlug;
            }
            const ui = desktop("101", { address: joining });
            t.after(() => ui.close());
            await settle(ui);
            ui.action("Sign in")();
            await settle(ui);
            const before = lab.requests.length;
            ui.action("Join with invite", target + "#" + code)();
            await settle(ui);
            if (matches) {
                assert.equal(ui.screen.session?.memberId, alice);
                assert.equal(lab.requests.filter(request => request.body?.invite === code).length, 1);
            } else {
                assert.equal(lab.requests.length, before);
                assert.match(ui.screen.problem, /It was not sent/);
            }
        });
    }
});

test("a discovered alias accepts the invite and an unlisted name sends nothing", async t => {
    const code = Buffer.alloc(32, 9).toString("base64url");
    const lab = hostFixture(t, { invite: code });
    lab.metadata.membership.direct = false;
    lab.discovery.communities.arcade = id;
    lab.discovery.default = "arcade";
    const ui = desktop("101");
    await settle(ui);
    ui.action("Sign in")();
    await settle(ui);
    const before = lab.requests.length;
    ui.action("Join with invite", "intercord.test/unknown#" + code)();
    await settle(ui);
    assert.match(ui.screen.problem, /unknown.*It was not sent/);
    assert.equal(lab.requests.length, before);
    ui.action("Join with invite", "intercord.test/arcade#" + code)();
    await settle(ui);
    assert.equal(ui.screen.session?.memberId, alice);
    assert.equal(lab.requests.filter(request => request.body?.invite === code).length, 1);
    ui.close();
});

test("an invite through a discovered alias stays private if it can no longer be verified", async t => {
    for (const change of ["alias moves", "lookup fails", "default moves"]) await t.test(change, async t => {
        const code = Buffer.alloc(32, 9).toString("base64url");
        const lab = hostFixture(t, { invite: code });
        lab.discovery.communities.arcade = change === "default moves" ? "unrelated" : id;
        lab.metadata.membership.direct = false;
        const ui = desktop("101");
        await settle(ui);
        ui.action("Sign in")();
        await settle(ui);
        if (change === "lookup fails") lab.discovery.version = 2;
        else if (change === "default moves") lab.discovery.default = "arcade";
        else lab.discovery.communities.arcade = "unrelated";
        const target = change === "default moves" ? "intercord.test" : "intercord.test/arcade";
        ui.action("Join with invite", target + "#" + code)();
        await settle(ui);
        assert.equal(ui.screen.state, "prompt");
        assert.equal(lab.requests.some(request => request.body?.invite === code), false);
        ui.close();
    });
});

test("a pasted code is gone after joining without it, and with another Discord account", async t => {
    const code = Buffer.alloc(32, 9).toString("base64url");
    t.after(() => forgetInvite(address));
    hostFixture(t);
    rememberInvite(address, code);
    const ui = desktop("101");
    await settle(ui);
    ui.action("Sign in to join")();
    await settle(ui);
    assert.equal(waitingInvite(address), code);
    ui.action("Join community")();
    await settle(ui);
    assert.equal(ui.screen.state, "active");
    assert.equal(waitingInvite(address), undefined);
    ui.close();

    keepInvitesOf("101");
    rememberInvite(address, code);
    keepInvitesOf("101");
    assert.equal(waitingInvite(address), code);
    keepInvitesOf("102");
    assert.equal(waitingInvite(address), undefined);
});

test("only joining forgets answers that were not sent, and only those of this account and community", async t => {
    hostFixture(t);
    const ui = desktop("101");
    await settle(ui);
    ui.action("Sign in to join")();
    await settle(ui);
    assert.equal(ui.unsent.length, 0);
    ui.action("Join community")();
    await settle(ui);
    const places = [{ accountId: "101", address }, { accountId: "102", address }, { accountId: "101", address: "other.test" }];
    assert.deepEqual(ui.unsent.map(match => places.map(match)), [[true, false, false]]);
    ui.close();
});

test("a pasted code neither uses nor outlives a session that was kept", async t => {
    const code = Buffer.alloc(32, 9).toString("base64url");
    t.after(() => forgetInvite(address));
    const lab = hostFixture(t, { invite: code });
    lab.metadata.membership.direct = false;
    const event = { sender: new EventEmitter() };
    const first = desktop("101", undefined, event);
    await settle(first);
    first.action("Sign in")();
    await settle(first);
    first.action("Join with invite", code)();
    await settle(first);
    assert.equal(first.screen.state, "active");
    const sent = () => lab.requests.filter(request => JSON.stringify(request).includes(code)).length;
    assert.equal(sent(), 1);
    // The view closes, and the session stays for the next visit.
    first.close();
    rememberInvite(address, code);
    rememberInvite("other.example", code);
    const again = desktop("101", undefined, event);
    await settle(again);
    assert.equal(again.screen.state, "active", "no sign-in and no join prompt");
    assert.equal(waitingInvite(address), undefined);
    assert.equal(waitingInvite("other.example"), code, "that community has its own");

    rememberInvite(address, code);
    again.screen.session.leave();
    again.action("Confirm leave")();
    for (let i = 0; i < 20; i++) await setImmediate();
    assert.equal(again.screen.title, "Left community");
    assert.equal(waitingInvite(address), undefined);
    assert.equal(sent(), 1);
    again.close();
    forgetInvite("other.example");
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

test("joining says which name and picture the community keeps", async () => {
    const shares = { username: "ann.smith", global_name: "Ann", avatar: "0123456789abcdef0123456789abcdef" };
    for (const [given, poster, kept] of [
        [shares, "Ann", 'display name "Ann", user name @ann.smith and picture'],
        [{ username: "ann.smith" }, "ann.smith", "user name @ann.smith"],
        // Sounds like a rank, so the member list will not call them that either.
        [{ global_name: "Admin" }, "Member " + alice.slice(2, 10), 'display name "Admin"'],
        [undefined, "Member " + alice.slice(2, 10)]
    ]) {
        const ui = fixture({ signIn: () => ({ ...inactive, ...given && { shares: given } }) });
        await setImmediate();
        ui.action("Sign in to join")();
        await setImmediate();
        assert.equal(ui.screen.title, "You're not a member yet");
        assert.ok(ui.screen.detail.includes("post messages as " + poster + "."), ui.screen.detail);
        if (kept) assert.ok(ui.screen.detail.includes("This community keeps your Discord " + kept + ", and shows it to its members."));
        else assert.doesNotMatch(ui.screen.detail, /keeps your/);
        ui.close();
    }
});

test("a public sign-in names the service and says who learns what, in either pairing order", async () => {
    const issuer = "https://signin.unregisteredzone";
    for (const direct of [true, false]) {
        const ui = fixture({ observe: () => ({ ...destination, direct, issuer }), signIn: () => ({ state: "pending" }) });
        await setImmediate();
        assert.equal(ui.screen.title, "Sign in with Discord");
        assert.equal(ui.screen.destination.issuer, issuer);
        for (const text of [/password at Discord only/, /sign-in service, run by the Intercord project, sees your Discord sign-in/, /operator receives your Discord user ID and a member ID/,
            /never a Discord password or token/, /can read ordinary messages/,
            /community also receives your Discord display name, user name and picture, and shows them to its members/, direct ? /confirm before joining/ : /invite code/]) {
            assert.match(ui.screen.detail, text);
        }
        assert.doesNotMatch(ui.screen.detail, /simulated|test/i);
        assert.deepEqual(ui.rows(), {
            Community: destination.name, Domain: destination.domain, Operator: destination.origin,
            "Community ID": destination.id, "Sign-in service": issuer
        });
        ui.action(direct ? "Sign in to join" : "Sign in")();
        await setImmediate();
        assert.equal(ui.screen.title, "Signing in");
        assert.match(ui.screen.detail, /before or after you sign in there/);
        ui.close();
    }
});

test("the call of a kicked or banned member says so", async () => {
    for (const reason of ["kicked", "banned", undefined]) {
        let status = active;
        const ui = fixture({ observe: () => ({ ...destination, state: "active", memberId: alice }), status: () => status });
        await setImmediate();
        ui.voice.call = { visit: "earlier", accountId: "123", address };
        status = { state: "disconnected", ...reason && { reason } };
        await ui.tick(5000);
        assert.deepEqual([ui.voice.call, ui.voice.why], [undefined, reason]);
    }
});

test("who signs in to a host with voice first hears that it can hear calls", async () => {
    for (const [offers, words] of [[{}, /can read ordinary messages\./], [{ voice: true }, /can read ordinary messages and hear voice calls\./],
        [{ voice: true, pictures: true }, /can read ordinary messages and hear voice calls and see what you share in them\./]]) {
        const ui = fixture({ observe: () => ({ ...destination, direct: true, issuer: "https://signin.unregisteredzone", ...offers }) });
        await setImmediate();
        assert.match(ui.screen.detail, words);
        ui.close();
    }
});

test("leaving the view keeps a working session, and coming back opens the community at once", async () => {
    const states = [];
    const ui = fixture({ observe: () => ({ ...destination, state: "active", memberId: alice }), status: () => active });
    await setImmediate();
    assert.equal(ui.screen.state, "active");
    assert.equal(ui.screen.session.memberId, alice);
    states.push(...ui.calls.map(([name]) => name));
    ui.close();
    assert.deepEqual([...states, ...ui.calls.slice(states.length).map(([name]) => name)], ["observe", "hide"]);

    // A session that failed is ended, not kept.
    const failed = fixture({ observe: () => ({ ...destination, state: "active", memberId: alice }), status: () => active });
    await setImmediate();
    failed.screen.session.disconnect();
    assert.equal(failed.screen.title, "Disconnected on this device");
    failed.close();
    assert.deepEqual(failed.calls.map(([name]) => name), ["observe", "close"]);

    // Nor is a sign-in that has not finished.
    const early = fixture({ signIn: () => ({ state: "pending" }) });
    await setImmediate();
    early.action("Sign in to join")();
    await setImmediate();
    early.close();
    assert.equal(early.calls.at(-1)[0], "close");
});

test("a voice call outlives its view, and ends at once with the sign-in", async () => {
    for (const [name, end] of Object.entries({
        "signing out": ui => ui.screen.session.signOut(),
        "leaving the community": ui => { ui.screen.session.leave(); ui.action("Confirm leave")(); },
        "an ended session": ui => ui.screen.session.disconnect()
    })) for (const mine of [true, false]) {
        const ui = fixture({ observe: () => ({ ...destination, state: "active", memberId: alice }), status: () => active, leave: () => true });
        await setImmediate();
        // The call may have begun in an earlier view of the same community.
        ui.voice.call = { visit: "earlier", accountId: "123", address: mine ? address : "other.example" };
        // Without waiting, because the microphone is open until then.
        void end(ui);
        assert.equal(!!ui.voice.call, !mine, name);
    }
    const mine = { visit: "earlier", accountId: "123", address };
    const left = fixture({ observe: () => ({ ...destination, state: "active", memberId: alice }), status: () => active });
    await setImmediate();
    left.voice.call = mine;
    left.close();
    assert.ok(left.voice.call, "leaving the view");
    // What the next visit finds. Only an answer that the sign-in is gone ends the call.
    for (const [state, goesOn] of [["active", true], ["failed", true], ["ready", false], ["unavailable", false], ["unsupported", false], ["untrusted", false]]) {
        const ui = fixture({ observe: () => ({ ...destination, state, ...state === "active" && { memberId: alice } }), status: () => active });
        ui.voice.call = mine;
        await setImmediate();
        assert.equal(!!ui.voice.call, goesOn, state);
    }
});

test("a failed sign-in says what happened and what to do next", async () => {
    const issuer = "https://signin.unregisteredzone", titles = new Set();
    for (const [reason, next] of [
        ["cancelled", /start over/], ["timeout", /question in the app wasn't answered.*new code/], ["unreachable", /already approved.*internet connection/], ["browser", /default browser/],
        ["refused", /doesn't say which/], ["unlisted", /operator/], ["account", /sign in to Discord with the account/],
        ["community", /didn't give a clear reason/], [undefined, /can't tell what/]
    ]) {
        const ui = fixture({ observe: () => ({ ...destination, issuer }), signIn: () => ({ state: "failed", reason }) });
        await setImmediate();
        ui.action("Sign in to join")();
        await setImmediate();
        assert.match(ui.screen.detail, next);
        assert.doesNotMatch(ui.screen.detail, /destination/);
        assert.equal(typeof ui.action("Check again"), "function");
        titles.add(ui.screen.title);
        ui.close();
    }
    assert.equal(titles.size, 9);
});

test("a kicked or banned person reads that, without addresses", async t => {
    const refused = fixture({ signIn: () => ({ state: "failed", reason: "banned" }) });
    await setImmediate();
    refused.action("Sign in to join")();
    await setImmediate();
    assert.deepEqual([refused.screen.title, refused.screen.destination], ["You are banned from this server", undefined]);
    assert.doesNotMatch(refused.screen.detail, /offline|operator/);
    assert.deepEqual(refused.icons, [[address, "123"]]);
    refused.close();

    for (const [reason, title, bare] of [
        ["banned", "You are banned from this server", true], ["kicked", "You were kicked from this server", true],
        [undefined, "Disconnected on this device", false]
    ]) {
        const ui = await activeVisit(t, { status: () => ({ state: "disconnected", ...reason && { reason } }) });
        await ui.screen.session.check();
        assert.equal(ui.screen.title, title);
        assert.equal(ui.screen.destination === undefined, bare);
        // As after leaving, the picture goes. A mere disconnection keeps it.
        assert.deepEqual(ui.icons, bare ? [[address, "123"]] : []);
        assert.equal(typeof ui.action("Check again"), "function");
        ui.close();
    }
});

test("a banned member reads that also when the end comes during another check", async t => {
    const answers = [];
    const ui = await activeVisit(t, { status() {
        const answer = Promise.withResolvers();
        answers.push(answer);
        return answer.promise;
    } });
    const { session } = ui.screen;
    void session.check();
    // The live connection ends now. The answer on its way is from before.
    const ending = session.check().then(() => session.disconnect());
    answers.shift().resolve({ state: "active", memberId: alice });
    await setImmediate();
    answers.shift()?.resolve({ state: "disconnected", reason: "banned" });
    await ending;
    assert.equal(ui.screen.title, "You are banned from this server");
    ui.close();
});

test("a community that trusts another sign-in service offers no sign-in and no public fallback", async () => {
    const { name, domain, origin, id } = destination;
    let observations = 0;
    const ui = fixture({ observe: () => ++observations === 1 ? { state: "untrusted", name, domain, origin, id } : { state: "unsupported" } });
    await setImmediate();
    assert.equal(ui.screen.title, "Can't sign in here");
    assert.match(ui.screen.detail, /Update Intercord, or ask the community's operator/);
    assert.ok(!("Sign-in service" in ui.rows()));
    for (const label of ["Sign in", "Sign in to join", "Join community"]) assert.equal(ui.action(label), undefined);
    ui.action("Check again")();
    await setImmediate();
    assert.equal(ui.screen.title, "Couldn't verify this community");
    assert.deepEqual(ui.calls.map(([key]) => key), ["observe", "close", "observe", "close"]);
    ui.close();
});

test("verified membership unavailable in this build cannot fall back on retry", async () => {
    const { name, domain, origin, id } = destination;
    const unavailable = { state: "unavailable", name, domain, origin, id };
    let observations = 0;
    const ui = fixture({ observe: () => ++observations === 1 ? unavailable : { state: "unsupported" } });
    await setImmediate();
    assert.equal(ui.screen.title, "Membership required");
    assert.equal(ui.screen.detail, "This build of Intercord has no sign-in service, so you can't sign in to this community.");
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
    assert.equal(ui.screen.name, destination.name);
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

test("a new name reaches the leave dialog and the screen after signing out", async () => {
    const ui = fixture();
    await setImmediate();
    ui.action("Sign in to join")();
    await setImmediate();
    ui.action("Join community")();
    await setImmediate();
    const { session } = ui.screen;
    session.leave();
    assert.equal(ui.screen.name, destination.name);
    ui.action("Cancel")();
    session.renamed("Arcade");
    session.leave();
    assert.equal(ui.screen.name, "Arcade");
    ui.action("Cancel")();
    session.signOut();
    await setImmediate();
    assert.match(ui.screen.title, /Signed out/);
    assert.equal(ui.screen.destination.name, "Arcade");
    // The old visit has no say any more.
    session.renamed("Late");
    assert.equal(ui.screen.destination.name, "Arcade");
    assert.equal((await session.saveSettings(0, {}, "r")).state, "unauthorized");
    assert.equal((await session.changeIcon(null, null, "r")).state, "unauthorized");
    await assert.rejects(session.readSettings(), /No member session/);
});

for (const failed of [false, true]) {
    test("leaving a community requires confirmation and reports " + (failed ? "uncertain departure" : "success"), async t => {
        const lab = hostFixture(t, { leaveStatus: failed ? 503 : undefined });
        lab.members.add(alice);
        const ui = desktop("101");
        await settle(ui);
        ui.action("Sign in to join")();
        await settle(ui);
        const chat = ui.conversation(await ui.directory(), "unsent draft");
        await setImmediate();
        chat.leave();
        assert.deepEqual([ui.screen.name, ui.screen.direct], [destination.name, true]);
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

const consentPath = base + "/ownership/consent";

async function activeMemberChat(t, owner, room, options = {}) {
    const lab = hostFixture(t, Object.assign(options, { owner }));
    lab.members.add(alice);
    lab.members.add(bob);
    const ui = desktop("101", room);
    await settle(ui);
    ui.action("Sign in to join")();
    await settle(ui);
    assert.deepEqual(ui.screen.session.memberId, alice);
    const chat = ui.conversation(await ui.directory(), "unsent draft");
    await setImmediate();
    return { lab, ui, chat };
}

test("recipient-facing ownership summary strips candidate targets", () => {
    const ui = fixture();
    const summary = ui.ownershipSummary({
        owner: bob, revision: 4, targets: [{ member: alice, generation: 2 }]
    });
    assert.equal(summary.owner, bob);
    assert.equal(summary.revision, 4);
    assert.equal("targets" in summary, false);
    ui.close();
});

for (const scenario of [
    { name: "owner", owner: alice, ownership: { owner: alice, revision: 3 } },
    { name: "non-owner", owner: bob, ownership: { owner: bob, revision: 3 } },
    { name: "unavailable state", owner: bob, ownership: undefined }
]) {
    test("ownership consent is offered only for an active non-owner with authoritative state: " + scenario.name, async t => {
        const { ui, chat } = await activeMemberChat(t, scenario.owner, scenario.ownership && { ownership: scenario.ownership });
        const button = chat.consent();
        if (scenario.name === "non-owner") {
            assert.ok(button);
            assert.equal(chat.dialog(), undefined);
            chat.consent().action();
            assert.ok(chat.dialog());
        } else {
            assert.equal(button, undefined);
            assert.equal(chat.dialog(), undefined);
        }
        assert.ok(!ui.calls.some(([key]) => key === "consentOwnership"));
        ui.close();
    });
}

test("recipient consent requires confirmation and shares one submission across double clicks", async t => {
    const options = { delay: consentPath, ownershipRevision: 3 };
    const { lab, ui, chat } = await activeMemberChat(t, bob, { ownership: { owner: bob, revision: 3 } }, options);
    chat.consent().action();
    assert.ok(chat.dialog()?.confirm, "consent has no native request before confirmation");
    chat.dialog().close.onClick();
    assert.equal(chat.dialog(), undefined);
    assert.equal(lab.requests.filter(request => request.path === consentPath).length, 0);

    chat.consent().action();
    // The second of two quick presses of Enter reaches the last button.
    chat.dialog({ early: true }).confirm.onClick();
    await setImmediate();
    assert.equal(lab.requests.filter(request => request.path === consentPath).length, 0);
    chat.dialog().confirm.onClick();
    chat.dialog().confirm.onClick();
    await setImmediate();
    assert.equal(chat.dialog().confirm.disabled, true);
    chat.dialog().escape();
    assert.ok(chat.dialog(), "Escape waits for the answer");
    assert.equal(lab.requests.filter(request => request.path === consentPath).length, 1);
    options.release();
    for (let i = 0; i < 5; i++) await setImmediate();

    const accepted = chat.dialog();
    assert.match(accepted.text, /You agreed\. The owner can now transfer/);
    assert.equal(chat.consent(), undefined, "a recorded consent does not invite a duplicate");
    assert.deepEqual(lab.consents.get(alice), { targetGeneration: 1, revision: 3 });
    assert.equal(lab.ownershipOwner, bob);
    assert.ok(!lab.requests.some(request => request.path.endsWith("/ownership/transfer")));
    assert.equal(lab.requests.filter(request => request.path === consentPath).length, 1);
    chat.dialog().close.onClick();
    assert.equal(chat.dialog(), undefined);
    assert.equal(chat.consent(), undefined);
    ui.close();
});

for (const failure of [
    { name: "stale", options: { ownershipRevision: 3, advanceBeforeConsent: 1 } },
    { name: "denied", options: { ownershipRevision: 3, consentStatus: 403 } }
]) {
    test("recipient consent reports a " + failure.name + " response without retrying", async t => {
        const { lab, ui, chat } = await activeMemberChat(t, bob, { ownership: { owner: bob, revision: 3 } }, failure.options);
        chat.consent().action();
        chat.dialog().confirm.onClick();
        for (let i = 0; i < 2; i++) await setImmediate();

        assert.equal(ui.screen.state, "active");
        const dialog = chat.dialog();
        assert.match(dialog.alert, /It was not tried again/);
        assert.equal(lab.requests.filter(request => request.path === consentPath).length, 1);
        await setImmediate();
        assert.equal(lab.requests.filter(request => request.path === consentPath).length, 1);
        assert.equal(lab.consents.size, 0);
        chat.dialog().close.onClick();
        ui.close();
    });
}

test("recipient consent retires a revoked visit without retrying", async t => {
    const { lab, ui, chat } = await activeMemberChat(t, bob, { ownership: { owner: bob, revision: 3 } },
        { ownershipRevision: 3, consentStatus: 401 });
    chat.consent().action();
    chat.dialog().confirm.onClick();
    for (let i = 0; i < 3; i++) await setImmediate();

    assert.equal(ui.screen.state, "prompt");
    assert.equal(ui.screen.title, "Disconnected on this device");
    assert.equal(lab.requests.filter(request => request.path === consentPath).length, 1);
    assert.equal(lab.consents.size, 0);
    ui.close();
});

const transferPath = base + "/ownership/transfer";
const transferProof = { owner: alice, revision: 0, targets: [{ member: bob, generation: 1 }] };

test("ownership UI exposes candidate targets only to the current owner", () => {
    const ui = fixture();
    const state = { owner: alice, revision: 4, targets: [{ member: bob, generation: 4 }] };
    const owner = ui.ownershipView(state, alice);
    assert.equal(owner.owner, alice);
    assert.equal(owner.revision, 4);
    assert.deepEqual(Array.from(owner.targets, target => [target.member, target.generation]), [[bob, 4]]);
    const recipient = ui.ownershipView(state, bob);
    assert.equal(recipient.owner, alice);
    assert.equal(recipient.revision, 4);
    assert.equal("targets" in recipient, false);
    ui.close();
});

for (const scenario of [
    { name: "recipient", owner: bob, state: { owner: bob, revision: 2, targets: [{ member: alice, generation: 1 }] }, visible: false },
    { name: "owner without authoritative targets", owner: alice, state: { owner: alice, revision: 2, targets: [] }, visible: false },
    { name: "owner with an authoritative target", owner: alice, state: transferProof, visible: true }
]) {
    test("transfer control is owner-only and candidate lists stay hidden for " + scenario.name, async t => {
        const { ui, chat } = await activeMemberChat(t, scenario.owner, { ownership: scenario.state });
        const button = chat.transfer();
        if (!scenario.visible) {
            assert.equal(button, undefined);
            assert.equal(chat.dialog(), undefined);
        } else {
            assert.ok(button);
            assert.equal(chat.dialog(), undefined);
        }
        ui.close();
    });
}

test("owner transfer requires an explicit target and confirmation, preserves the draft and sends the authoritative versions", async t => {
    const lab = hostFixture(t, { owner: alice });
    lab.members.add(alice);
    lab.members.add(bob);
    lab.consents.set(bob, { targetGeneration: 1, revision: 0 });
    const ui = desktop("101", { ownership: transferProof });
    await settle(ui);
    ui.action("Sign in to join")();
    await settle(ui);
    const chat = ui.conversation(await ui.directory(), "unsent draft");
    await setImmediate();
    assert.equal(chat.transfer().color, "danger");
    chat.transfer().action();
    assert.ok(chat.dialog());
    assert.match(chat.dialog().text, /Transfer ownership of .* to Member\? This takes effect immediately/);
    assert.equal(chat.dialog().sure.checked, false);
    chat.dialog().confirm.onClick();
    assert.equal(chat.dialog().confirm.disabled, true);
    chat.dialog().sure.onChange({ currentTarget: { checked: true } });
    assert.equal(chat.dialog().confirm.disabled, false);
    chat.dialog().close.onClick();
    assert.equal(chat.dialog(), undefined);
    assert.ok(!lab.requests.some(request => request.path === transferPath));

    chat.transfer().action();
    chat.dialog().sure.onChange({ currentTarget: { checked: true } });
    chat.dialog().confirm.onClick();
    chat.dialog().confirm.onClick();
    await setImmediate();
    assert.deepEqual(lab.requests.filter(request => request.method === "POST" && request.path === transferPath)
        .map(request => request.body), [{ target: bob, target_generation: 1, revision: 0 }]);
    assert.equal(chat.dialog(), undefined);
    assert.equal(chat.draft().text, "unsent draft");
    assert.equal(lab.ownershipOwner, bob);
    ui.close();
});

for (const status of [403, 409]) {
    test("a " + status + " transfer response is terminal, visible and never retried", async t => {
        const lab = hostFixture(t, { owner: alice, transferStatus: status });
        lab.members.add(alice);
        lab.members.add(bob);
        lab.consents.set(bob, { targetGeneration: 1, revision: 0 });
        const ui = desktop("101", { ownership: transferProof });
        await settle(ui);
        ui.action("Sign in to join")();
        await settle(ui);
        const chat = ui.conversation(await ui.directory(), "unsent draft");
        await setImmediate();
        chat.transfer().action();
        chat.dialog().sure.onChange({ currentTarget: { checked: true } });
        chat.dialog().confirm.onClick();
        for (let i = 0; i < 2; i++) await setImmediate();
        assert.equal(ui.screen.state, "active");
        const dialog = chat.dialog();
        assert.ok(dialog);
        assert.match(dialog.alert, /It was not tried again/);
        assert.equal(dialog.confirm, undefined);
        assert.equal(lab.requests.filter(request => request.path === transferPath).length, 1);
        chat.dialog().close.onClick();
        await setImmediate();
        assert.equal(lab.requests.filter(request => request.path === transferPath).length, 1);
        assert.equal(chat.draft().text, "unsent draft");
        ui.close();
    });
}

test("a double-clicked transfer confirmation keeps one mutation in flight and ignores cancel", async t => {
    const options = { owner: alice, delay: transferPath };
    const lab = hostFixture(t, options);
    lab.members.add(alice);
    lab.members.add(bob);
    lab.consents.set(bob, { targetGeneration: 1, revision: 0 });
    const ui = desktop("101", { ownership: transferProof });
    await settle(ui);
    ui.action("Sign in to join")();
    await settle(ui);
    const chat = ui.conversation(await ui.directory(), "unsent draft");
    await setImmediate();
    chat.transfer().action();
    chat.dialog().sure.onChange({ currentTarget: { checked: true } });
    chat.dialog().confirm.onClick();
    chat.dialog().confirm.onClick();
    await setImmediate();
    assert.equal(lab.requests.filter(request => request.path === transferPath).length, 1);
    assert.equal(chat.dialog().confirm.disabled, true);
    chat.dialog().escape();
    chat.dialog().close.onClick();
    assert.ok(chat.dialog(), "cancel is ignored while the mutation is in flight");
    options.release();
    for (let i = 0; i < 3; i++) await setImmediate();
    assert.equal(chat.dialog(), undefined);
    assert.equal(chat.draft().text, "unsent draft");
    assert.equal(lab.ownershipOwner, bob);
    assert.equal(lab.requests.filter(request => request.path === transferPath).length, 1);
    ui.close();
});

test("a revoked transfer response retires the visit instead of leaving owner controls", async t => {
    const lab = hostFixture(t, { owner: alice, transferStatus: 401 });
    lab.members.add(alice);
    lab.members.add(bob);
    lab.consents.set(bob, { targetGeneration: 1, revision: 0 });
    const ui = desktop("101", { ownership: transferProof });
    await settle(ui);
    ui.action("Sign in to join")();
    await settle(ui);
    const chat = ui.conversation(await ui.directory(), "unsent draft");
    await setImmediate();
    chat.transfer().action();
    chat.dialog().sure.onChange({ currentTarget: { checked: true } });
    chat.dialog().confirm.onClick();
    for (let i = 0; i < 4; i++) await setImmediate();
    assert.equal(ui.screen.state, "prompt");
    assert.equal(ui.screen.title, "Disconnected on this device");
    assert.equal(lab.requests.filter(request => request.path === transferPath).length, 1);
    ui.close();
});

test("member history UI renders departed page authors without adding them to the active roster", async t => {
    const departed = "m_" + Buffer.alloc(32, 7).toString("base64url");
    const row = (sequence, authorId) => ({
        id: "msg-" + sequence, authorId, content: "seeded " + sequence, createdAt: "2026-12-01T12:00:00.000Z"
    });
    const latest = { messages: [row(51, departed), row(52, alice)], authors: [departed, alice], nextCursor: null };
    const lab = hostFixture(t, {
        historyPagination: true,
        historyPage: query => {
            assert.equal(query, "limit=50");
            return latest;
        }
    });
    const ui = desktop("101");
    await settle(ui);
    ui.action("Sign in to join")();
    await settle(ui);
    ui.action("Join community")();
    await settle(ui);
    assert.equal(ui.screen.state, "active");
    const current = await ui.directory();
    assert.deepEqual(current.members.map(({ id }) => id), [alice]);
    const chat = ui.conversation(current, "");
    await setImmediate();
    await setImmediate();
    assert.deepEqual(ui.states[0].map(({ id, authorId }) => [id, authorId]), [["msg-51", departed], ["msg-52", alice]]);
    const { view } = chat.render();
    const transcript = view.chat.children.find(child => Array.isArray(child?.messages));
    assert.ok(transcript, "transcript should render");
    const people = Array.from(transcript.people, person => ({ ...person }));
    assert.deepEqual(people.map(({ id }) => id), [alice, departed]);
    assert.deepEqual(people.find(({ id }) => id === departed), {
        id: departed, name: "Member " + departed.slice(2, 10), role: "Members", color: ""
    });
    const composer = view.chat.children.find(child => child?.room);
    assert.deepEqual(Array.from(composer.people, ({ id }) => id), [alice, departed]);
    assert.deepEqual((await ui.directory()).members.map(({ id }) => id), [alice]);
    assert.ok(lab.requests.some(({ method, path, auth }) =>
        method === "GET" && path === "/v1/channels/general/messages?limit=50" && lab.sessions.get(auth) === alice));
    ui.close();
});

function memberHistoryHarness() {
    const calls = [], slots = [], stub = () => {};
    let position = 0, history, sent, upload;
    const sameDeps = (left, right) => left && right && left.length === right.length && left.every((value, index) => Object.is(value, right[index]));
    function useRef(initial) {
        const i = position++;
        if (!(i in slots)) slots[i] = { current: initial };
        return slots[i];
    }
    function useMemo(make, deps) {
        const i = position++;
        if (!(i in slots) || !sameDeps(slots[i].deps, deps)) slots[i] = { deps, value: make() };
        return slots[i].value;
    }
    function useEffect(run, deps) {
        const i = position++;
        if (!(i in slots) || !sameDeps(slots[i].deps, deps)) {
            slots[i]?.cleanup?.();
            slots[i] = { deps, cleanup: run() };
        }
    }
    const host = {
        findByCodeLazy: () => stub, findByPropsLazy: () => ({}), findCssClassesLazy: () => ({}),
        findComponentByCodeLazy: stub, findExportedComponentLazy: stub,
        createHistorySync, refreshHistory, mergeHistoryPages, memberHistoryRefreshHasGap, guardHistoryWrite,
        ...attachments, uploadDraftAttachments,
        attachmentApi: { attachmentUpload: async (...args) => upload(args[4]), send: async () => sent },
        get api() { return { history: async (...args) => { calls.push(args); return history(args[5]); }, send: async () => sent }; },
        useState(initial) {
            const i = position++;
            if (!(i in slots)) slots[i] = { value: initial };
            return [slots[i].value, next => { slots[i].value = typeof next === "function" ? next(slots[i].value) : next; }];
        },
        useRef, useMemo, useEffect, useLayoutEffect: useEffect
    };
    const { useHistory } = createLoader({ host, globals: {
        document: { hidden: false, addEventListener: stub, removeEventListener: stub }, crypto,
        React: { createElement: stub }, setTimeout: () => 0, clearTimeout: stub
    } })("history.ts", "useHistory");
    const room = {
        address, session: { visit: "visit", memberId: alice, check: stub, disconnect: stub },
        server: { origin, id, members: [{ id: alice, name: "Member " + alice.slice(2, 10), role: "Members", color: "#C0C5CE" }] },
        channel: { id: "general", name: "general", type: "text" },
        revoked: stub, refreshDirectory: { current: stub }, beginDelete: () => stub,
        attachmentReceipts: new WeakMap()
    };
    function render() {
        position = 0;
        return useHistory(room);
    }
    return {
        calls, room,
        setHistory(handler) { history = handler; },
        setSent(message) { sent = message; },
        setUpload(handler) { upload = handler; },
        render,
        unmount() { for (const slot of slots) slot?.cleanup?.(); }
    };
}

test("member history paging keeps an opaque frontier across recent polls and resets on a complete page", async () => {
    const departed = "m_" + Buffer.alloc(32, 7).toString("base64url");
    const cursor = sequence => {
        const payload = Buffer.alloc(8);
        payload.writeBigInt64BE(BigInt(sequence));
        return "mhc1." + payload.toString("base64url") + "." + Buffer.alloc(32, 1).toString("base64url");
    };
    const row = (sequence, authorId = alice) => ({
        id: "msg-" + sequence, authorId, content: "seeded " + sequence, createdAt: "2026-12-01T12:00:00.000Z"
    });
    const page = (first, authors, nextCursor, size = 50) => ({
        messages: Array.from({ length: size }, (_, index) => row(first + index, authors[index % authors.length])),
        authors, nextCursor
    });
    const latest = page(151, [alice, departed], cursor(151));
    const middle = page(101, [alice], cursor(101));
    const shifted = page(152, [alice, departed], cursor(152));
    const oldest = page(91, [departed], null, 10);
    const complete = { messages: [row(195), row(196), row(197)], authors: [alice], nextCursor: null };
    const pending = [latest, middle, shifted, oldest, complete];
    const harness = memberHistoryHarness();
    harness.setHistory(() => pending.shift());

    harness.render();
    await setImmediate();
    let state = harness.render();
    assert.equal(state.messages.length, 50);
    assert.equal(state.messages[0].id, "msg-151");
    assert.ok(state.messages.every(message => message.discordId === undefined));
    assert.deepEqual(Array.from(state.authors), [alice, departed]);
    assert.equal(state.older, "idle");
    assert.equal(typeof state.loadOlder, "function");

    state.loadOlder(() => {});
    await setImmediate();
    state = harness.render();
    assert.equal(state.messages[0].id, "msg-101");
    assert.equal(state.messages.at(-1).id, "msg-200");
    assert.equal(state.older, "idle");
    assert.deepEqual(Array.from(state.authors), [alice, departed]);

    state.refresh();
    await setImmediate();
    state = harness.render();
    assert.equal(state.messages[0].id, "msg-101");
    assert.equal(state.messages.length, 101);
    assert.equal(state.messages.at(-1).id, "msg-201");
    assert.equal(state.older, "idle");

    state.loadOlder(() => {});
    await setImmediate();
    state = harness.render();
    assert.equal(state.messages[0].id, "msg-91");
    assert.equal(state.messages.length, 111);
    assert.equal(state.older, "end");
    assert.deepEqual(Array.from(state.authors), [alice, departed]);

    state.refresh();
    await setImmediate();
    state = harness.render();
    assert.deepEqual(Array.from(state.messages, message => message.id), ["msg-195", "msg-196", "msg-197"]);
    assert.equal(state.older, "end");
    const requests = harness.calls.length;
    state.loadOlder(() => {});
    await setImmediate();
    assert.equal(harness.calls.length, requests);
    assert.deepEqual(harness.calls.map(call => call[5]), [undefined, cursor(151), undefined, cursor(101), undefined]);
    assert.ok(harness.calls.every(call => call[0] === address && call[1] === origin && call[2] === id && call[3] === "general" && call[4] === "visit"));
    assert.deepEqual(harness.room.server.members.map(({ id }) => id), [alice]);
    harness.unmount();
});

const historyCursor = sequence => {
    const payload = Buffer.alloc(8);
    payload.writeBigInt64BE(BigInt(sequence));
    return "mhc1." + payload.toString("base64url") + "." + Buffer.alloc(32, 1).toString("base64url");
};
const historyRow = (sequence, authorId = alice) => ({
    id: "msg-" + sequence, authorId, content: "seeded " + sequence, createdAt: "2026-12-01T12:00:00.000Z"
});
const historyPage = (first, size, nextCursor) => ({
    messages: Array.from({ length: size }, (_, index) => historyRow(first + index)),
    authors: [alice], nextCursor
});

test("a history cursor from an old host key starts again from the newest page", async () => {
    let key = "A", last = 200;
    const signed = sequence => historyCursor(sequence).slice(0, -2) + key + "A";
    const harness = memberHistoryHarness();
    harness.setHistory(cursor => {
        if (cursor && cursor.at(-2) !== key) return "expired";
        const before = cursor ? Number(Buffer.from(cursor.split(".")[1], "base64url").readBigInt64BE()) : last + 1;
        return historyPage(before - 50, 50, signed(before - 50));
    });
    const step = async act => { const state = harness.render(); act?.(state); await setImmediate(); await setImmediate(); return harness.render(); };
    const older = () => step(state => state.loadOlder(() => {}));
    const shown = state => [state.messages[0].id, state.messages.at(-1).id, state.messages.length, state.older];
    await step();
    assert.deepEqual(shown(await older()), ["msg-101", "msg-200", 100, "idle"]);
    key = "Q";
    last = 203;
    assert.deepEqual(shown(await older()), ["msg-154", "msg-203", 50, "restarted"]);
    assert.deepEqual(shown(await older()), ["msg-104", "msg-203", 100, "idle"]);
    assert.equal(harness.calls.length, 5, "one refused read, one restart");
    // A refresh keeps the older messages again.
    assert.deepEqual(shown(await step(state => state.refresh())), ["msg-104", "msg-203", 100, "idle"]);
    harness.unmount();
});

test("member history refresh resets past a gap larger than one page and keeps an older frontier usable", async () => {
    const recent = historyPage(151, 50, historyCursor(151));
    const older = historyPage(101, 50, historyCursor(101));
    const skipped = historyPage(211, 50, historyCursor(211));
    const recovered = historyPage(161, 50, historyCursor(161));
    const responses = [recent, older, skipped, recovered];
    const harness = memberHistoryHarness();
    harness.setHistory(() => responses.shift());

    harness.render();
    await setImmediate();
    let state = harness.render();
    assert.equal(state.messages[0].id, "msg-151");
    state.loadOlder(() => {});
    await setImmediate();
    state = harness.render();
    assert.equal(state.messages[0].id, "msg-101");
    assert.equal(state.messages.at(-1).id, "msg-200");

    // More than 50 messages arrive while history is expanded: the refreshed
    // page starts beyond the cached newest sequence and cannot be merged.
    state.refresh();
    await setImmediate();
    state = harness.render();
    assert.deepEqual(Array.from(state.messages, message => message.id),
        Array.from({ length: 50 }, (_, index) => "msg-" + (211 + index)));
    assert.equal(state.older, "idle");
    assert.equal(harness.calls.at(-1)[5], undefined);

    state.loadOlder(() => {});
    await setImmediate();
    state = harness.render();
    assert.equal(harness.calls.at(-1)[5], historyCursor(211));
    assert.equal(state.messages[0].id, "msg-161");
    assert.equal(state.messages.at(-1).id, "msg-260");
    assert.equal(state.messages.length, 100);
    for (const sequence of [201, 205, 210]) {
        assert.ok(state.messages.some(message => message.id === "msg-" + sequence), "missing recovered msg-" + sequence);
    }
    assert.equal(state.older, "idle");
    harness.unmount();
});

test("a complete recent poll supersedes an older member page in either completion order", async () => {
    const complete = {
        messages: [historyRow(98), historyRow(99), historyRow(100)],
        authors: [alice], nextCursor: null
    };
    const scenarios = [
        { name: "complete poll then stale older page", pollFirst: true, rejectOlder: false },
        { name: "stale older page then complete poll", pollFirst: false, rejectOlder: false },
        { name: "complete poll then stale older failure", pollFirst: true, rejectOlder: true }
    ];
    for (const scenario of scenarios) {
        const olderDeferred = Promise.withResolvers();
        const recentDeferred = Promise.withResolvers();
        const responses = [historyPage(51, 50, historyCursor(51)), olderDeferred.promise, recentDeferred.promise];
        const harness = memberHistoryHarness();
        harness.setHistory(() => responses.shift());

        harness.render();
        await setImmediate();
        let state = harness.render();
        assert.equal(state.messages[0].id, "msg-51", scenario.name);

        state.loadOlder(() => {});
        state.refresh();
        assert.equal(harness.calls.length, 3, scenario.name);
        assert.equal(harness.calls[1][5], historyCursor(51), scenario.name);
        assert.equal(harness.calls[2][5], undefined, scenario.name);

        if (scenario.pollFirst) {
            recentDeferred.resolve(complete);
            await setImmediate();
            state = harness.render();
            assert.equal(state.older, "end", scenario.name);
            if (scenario.rejectOlder) olderDeferred.reject(new Error("stale older page"));
            else olderDeferred.resolve(historyPage(1, 50, null));
            await setImmediate();
        } else {
            olderDeferred.resolve(historyPage(1, 50, null));
            await setImmediate();
            recentDeferred.resolve(complete);
            await setImmediate();
        }
        state = harness.render();
        assert.deepEqual(Array.from(state.messages, message => message.id),
            ["msg-98", "msg-99", "msg-100"], scenario.name);
        assert.equal(state.older, "end", scenario.name);
        const requests = harness.calls.length;
        state.loadOlder?.(() => {});
        await setImmediate();
        assert.equal(harness.calls.length, requests, scenario.name);
        harness.unmount();
    }
});

async function activeVisit(t, overrides = {}) {
    const ui = fixture(overrides);
    await setImmediate();
    ui.action("Sign in to join")();
    await setImmediate();
    ui.action("Join community")();
    await setImmediate();
    assert.equal(ui.screen?.state, "active");
    return ui;
}

test("member visit reads timeout state, rejects stale visits and validates the IPC result", async t => {
    const state = {
        members: [{ member: bob, generation: 1 }],
        timeouts: [{ member: bob, generation: 1, until: 1_800_000_000_000, revision: 0 }]
    };
    const ui = await activeVisit(t, { timeouts: () => state });
    assert.deepEqual(JSON.parse(JSON.stringify(await ui.screen.session.timeouts())), state);
    const stale = ui.screen.session.timeouts;
    ui.close();
    await assert.rejects(stale(), /No member session/);
    assert.equal(ui.calls.filter(([key]) => key === "timeouts").length, 1);

    const malformed = await activeVisit(t, { timeouts: () => ({ members: [{ member: bob, generation: 0 }], timeouts: [] }) });
    await assert.rejects(malformed.screen.session.timeouts(), /Invalid member timeout state/);
    assert.deepEqual(malformed.screen.session.memberId, alice);
    malformed.close();
});

test("a failed background ownership read keeps a visit that is still active", async t => {
    let status = { state: "active", memberId: alice };
    const ui = await activeVisit(t, { ownership: async () => { throw new Error("offline"); }, status: () => status });
    const { ownership } = ui.screen.session;
    await assert.rejects(ownership(true), /offline/);
    assert.equal(ui.screen.state, "active");
    status = { state: "disconnected" };
    await assert.rejects(ownership(true), /offline/);
    assert.equal(ui.screen.title, "Disconnected on this device");

    const first = await activeVisit(t, { ownership: async () => { throw new Error("offline"); } });
    await assert.rejects(first.screen.session.ownership(), /offline/);
    assert.equal(first.screen.title, "Couldn't check ownership");
});

test("an action goes to the open visit only, and an ended session shows at once", async t => {
    const action = { kind: "kick", target: bob, generation: 1 };
    const ui = await activeVisit(t, { moderate: () => ({ state: "done" }), bans: () => ({ bans: [], more: false }) });
    const { moderate, bans, auditLog } = ui.screen.session;
    assert.deepEqual(await moderate(action, "r"), { state: "done" });
    assert.deepEqual(ui.calls.find(([key]) => key === "moderate").slice(2), [action, "r"]);
    assert.deepEqual(await bans("after"), { bans: [], more: false });
    ui.close();
    assert.deepEqual({ ...await moderate(action, "r") }, { state: "unauthorized" });
    await assert.rejects(bans(), /No member session/);
    await assert.rejects(auditLog({}), /No member session/);
    assert.equal(ui.calls.filter(([key]) => ["moderate", "bans"].includes(key)).length, 2);

    for (const [status, title] of [
        [{ state: "disconnected" }, "Disconnected on this device"],
        [{ state: "expired" }, "Session expired"]
    ]) {
        const ended = await activeVisit(t, { moderate: () => ({ state: "unauthorized" }), status: () => status });
        await ended.screen.session.moderate(action, "r");
        await setImmediate();
        assert.equal(ended.screen.title, title);
        ended.close();
    }
});

test("onboarding goes to the open visit only, and an ended session shows at once", async t => {
    const read = { action: "read", guildId: "1" };
    const ui = await activeVisit(t, { onboarding: () => ({ state: "gone" }) }), { onboarding } = ui.screen.session;
    assert.deepEqual(await onboarding(read), { state: "gone" });
    ui.close();
    assert.deepEqual({ ...await onboarding(read) }, { state: "unauthorized" });
    assert.deepEqual(ui.calls.filter(([key]) => key === "onboarding").map(([, , action]) => action), [read]);

    const ended = await activeVisit(t, { onboarding: () => ({ state: "unauthorized" }), status: () => ({ state: "expired" }) });
    await ended.screen.session.onboarding(read);
    await setImmediate();
    assert.equal(ended.screen.title, "Session expired");
    ended.close();
});

test("an ended session is shown after a refused read or save of the settings", async t => {
    for (const [status, title] of [
        [{ state: "disconnected" }, "Disconnected on this device"],
        [{ state: "expired" }, "Session expired"]
    ]) {
        const reading = await activeVisit(t, { readSettings: () => { throw new Error("Member access revoked"); }, status: () => status });
        await assert.rejects(reading.screen.session.readSettings(), /Member access revoked/);
        assert.equal(reading.screen.title, title);
        reading.close();

        const saving = await activeVisit(t, { saveSettings: () => ({ state: "unauthorized" }), status: () => status });
        assert.equal((await saving.screen.session.saveSettings(0, {}, "r")).state, "unauthorized");
        await setImmediate();
        assert.equal(saving.screen.title, title);
        saving.close();

        const picture = await activeVisit(t, { changeIcon: () => ({ state: "unauthorized" }), status: () => status });
        assert.equal((await picture.screen.session.changeIcon(null, null, "r")).state, "unauthorized");
        await setImmediate();
        assert.equal(picture.screen.title, title);
        picture.close();
    }
    const offline = await activeVisit(t, { readSettings: () => { throw new Error("offline"); } });
    await assert.rejects(offline.screen.session.readSettings(), /offline/);
    assert.equal(offline.screen.state, "active");
    offline.close();
});

test("leaving is remembered under the community's newest name", async t => {
    const ui = await activeVisit(t, { leave: () => true });
    ui.screen.session.renamed("Arcade");
    ui.screen.session.leave();
    ui.action("Confirm leave")();
    await setImmediate();
    assert.deepEqual(ui.left, ["Arcade"]);
});

test("loading older member history right after a send leaves no gap", async () => {
    const responses = [historyPage(101, 50, historyCursor(101)), historyPage(51, 50, historyCursor(51))];
    const harness = memberHistoryHarness();
    harness.setHistory(() => responses.shift());
    harness.setSent(historyRow(151));
    harness.render();
    await setImmediate();
    await harness.render().send({ text: "seeded 151" }, "nonce");
    harness.render().loadOlder(() => {});
    await setImmediate();
    assert.equal(harness.calls.at(-1)[5], historyCursor(101));
    assert.deepEqual(Array.from(harness.render().messages, message => message.id),
        Array.from({ length: 101 }, (_, index) => "msg-" + (51 + index)));
    harness.unmount();
});

test("file names are cleaned the same way on every upload attempt", async () => {
    const harness = memberHistoryHarness();
    harness.setHistory(() => historyPage(1, 1, null));
    harness.setSent(historyRow(2));
    harness.render();
    await setImmediate();
    const { send } = harness.render();
    for (const [name, expected] of [
        ["\u200eWhatsApp Image 2026.jpg", "WhatsApp Image 2026.jpg"],
        ["\u202ea\u0007b\u2028c\u2029d.txt ", "abcd.txt"],
        ["\u200f \u2066", "attachment"],
        ["😀".repeat(254) + " long", "😀".repeat(254)]
    ]) {
        const uploads = [];
        harness.setUpload(input => {
            const { filename, nonce } = attachments.parseAttachmentUpload({ ...input });
            uploads.push({ filename, nonce });
            if (uploads.length === 1) throw new Error("offline");
            return { id: "att-" + "a".repeat(64) };
        });
        const draft = { text: "", attachments: [{ file: new File(["hello"], name, { type: "text/plain" }), nonce: "upload" }] };
        await assert.rejects(send(draft, "message"), /offline/);
        await send({ ...draft, failedNonce: "message" }, "message");
        assert.deepEqual(uploads, Array(2).fill({ filename: expected, nonce: "upload" }));
    }
    assert.equal(attachments.uploadName("a\ud800b"), "ab");
    harness.unmount();
});

test("an ordinary close releases the visit before sending the last read marks", async t => {
    const mark = [{ channel: "general", message: "msg-5", unread: false }];
    const pending = Promise.withResolvers();
    const ui = await activeVisit(t, { markRead: () => pending.promise });
    const { reads, onEnding } = ui.screen.session;
    const finish = async () => { await reads.save(0, mark); };
    onEnding(Object.assign(finish, { finish, stop() {} }));
    ui.close();
    const actions = () => ui.calls.map(([key]) => key).filter(key => ["markRead", "hide", "close"].includes(key));
    await setImmediate();
    assert.deepEqual(actions(), ["hide", "markRead"]);
    pending.resolve();
    await setImmediate();
    assert.deepEqual(actions(), ["hide", "markRead"]);
    await assert.rejects(reads.save(0, mark), /No member session/);
    await assert.rejects(reads.load(), /No member session/);
});

test("sign-out never sends a waiting mark after an earlier save was dispatched", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(Math, "random", () => 0);
    const pending = Promise.withResolvers();
    const ui = await activeVisit(t, { readState: () => ({ revision: 0, positions: [{ channel: "general", message: "msg-4" }] }), markRead: () => pending.promise });
    const view = createRuntime({ globals: { setTimeout, clearTimeout, Math } });
    const { createHostReads } = view.load("hostReads.ts");
    const session = ui.screen.session;
    const tracker = createHostReads(session.reads, () => {});
    session.onEnding(Object.assign(tracker.finish, tracker));
    tracker.updateChannels([{ id: "general", latestMessageId: "msg-5" }]);
    await tracker.start();
    tracker.snapshot().markRead("general", "msg-5", [{ id: "msg-5" }]);
    t.mock.timers.tick(1000);
    tracker.snapshot().markUnread("general");
    await session.signOut();
    pending.resolve({ revision: 1, positions: [{ channel: "general", message: "msg-5" }] });
    await setImmediate();
    assert.deepEqual(ui.calls.map(([key]) => key).filter(key => ["markRead", "signOut"].includes(key)), ["markRead", "signOut"]);
});

test("a read state that cannot be loaded leaves the visit open", async t => {
    let status = { state: "active", memberId: alice };
    const ui = await activeVisit(t, { readState: () => { throw new Error("offline"); }, status: () => status });
    const { reads } = ui.screen.session;
    await assert.rejects(reads.load(), /offline/);
    assert.equal(ui.screen.state, "active");
    status = { state: "expired" };
    await assert.rejects(reads.load(), /offline/);
    assert.equal(ui.screen.title, "Session expired");
});

test("community sign-out clears the unread badge while the host reply is pending", async t => {
    const pending = new Promise(() => {});
    const ui = await activeVisit(t, { signOut: () => pending });
    unreadBadges.setUnreadBadge("123", address, true);
    t.after(() => unreadBadges.keepUnreadBadgesOf());
    void ui.screen.session.signOut();
    assert.equal(ui.screen.title, "Signing out");
    assert.deepEqual(ui.dropped, [["123", address]], "open alerts go too");
    assert.equal(unreadBadges.hasUnreadBadge("123", address), false);
});
