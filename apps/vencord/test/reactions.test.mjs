import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createHookRuntime } from "../fixtures/hookRuntime.mjs";
import { address, alice, aliceVisit, base, fixture, id, native, origin } from "./desktopFixture.mjs";
import { createLoader } from "./pluginLoader.mjs";

const hooks = registerHooks({
    resolve: (specifier, context, next) => next(context.parentURL?.includes("/vencord/plugin/") && /^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context)
});
const { parseReactions, validEmoji } = await import("../plugin/membershipReactions.ts");
hooks.deregister();
// Its hooks would catch the imports of the fixture above.
const { createRuntime, modules } = await import("./componentRuntime.mjs");

const thumb = "👍", heart = "❤️", room = [address, origin, id, "general"], stub = () => {};
const seen = (emoji, count, me = false) => ({ emoji, count, me });
const row = (number, reactions) => ({
    id: "msg-" + number, authorId: alice, content: "text " + number, createdAt: "2026-12-01T12:00:00.000Z", ...reactions && { reactions }
});
const page = (messages, more) => ({
    messages, authors: [alice], nextCursor: null, canManage: false, change: "0", updated: [], deleted: [], reset: false, ...more
});

async function signedIn(t, memberMessages, memberReactions = true) {
    const host = fixture(t, { historyPagination: true, memberMessages, memberReactions });
    const event = { sender: new EventEmitter() };
    const state = async () => (await native.status(event, aliceVisit)).state;
    const wait = async wanted => {
        for (let i = 0; i < 40 && await state() !== wanted; i++) await setImmediate();
        assert.equal(await state(), wanted);
    };
    await native.observe(event, aliceVisit, "101", address);
    await native.signIn(event, aliceVisit, origin, id);
    await wait("inactive");
    await native.join(event, aliceVisit, origin, id);
    await wait("active");
    await native.community(event, address, aliceVisit);
    const before = host.requests.length;
    return {
        state, sent: () => host.requests.slice(before).map(({ method, path, body }) => [method, path.replace(base + "/channels/general/messages", ""), body]),
        history: since => native.history(event, ...room, aliceVisit, undefined, since),
        react: (emoji, reacted, message = "msg-1") => native.react(event, ...room, message, emoji, reacted, aliceVisit)
    };
}

test("emoji have the form that the gateway accepts", () => {
    const vectors = JSON.parse(readFileSync(new URL("../../../services/storage-mongo/tests/reaction-emoji.json", import.meta.url), "utf8"));
    for (const emoji of [...vectors.accepted.flat(), ...vectors.unknown]) assert.equal(validEmoji(emoji), true, emoji);
    // Several characters in a row only look odd here, and the host refuses them.
    const several = emoji => [...new Intl.Segmenter().segment(emoji)].length > 1 && !/[ a-z\n]/.test(emoji);
    for (const text of [...vectors.malformed.filter(text => !several(text)), null, 1, "\ud83d", thumb + "\u202e", thumb.repeat(17)]) {
        assert.equal(validEmoji(text), false, JSON.stringify(text));
    }
});

test("pages bring reactions, and one's own is added and taken back by its path", async t => {
    const list = [seen(thumb, 2, true), seen(heart, 1)];
    const answers = [
        [200, page([row(1, list)])], [200, page([row(2)], { change: "1.0a", updated: [row(1, [seen(heart, 1)])] })],
        [200, { reactions: list }], [200, { reactions: [] }]
    ];
    const member = await signedIn(t, () => answers.shift());
    assert.deepEqual((await member.history()).messages, [row(1, list)]);
    assert.deepEqual((await member.history("0")).changes.updated, [row(1, [seen(heart, 1)])]);
    assert.deepEqual(await member.react(thumb, true), list);
    assert.deepEqual(await member.react(heart, false), []);
    assert.deepEqual(member.sent(), [
        ["GET", "?with=reactions", undefined], ["GET", "?since=0&with=reactions", undefined],
        ["PUT", "/msg-1/reactions/%F0%9F%91%8D/@me", undefined], ["DELETE", "/msg-1/reactions/%E2%9D%A4%EF%B8%8F/@me", undefined]
    ]);
});

test("an odd list is refused, and so is one that nobody asked for", async t => {
    const good = seen(thumb, 1);
    const many = Array.from({ length: 21 }, (_, i) => seen(String.fromCodePoint(0x1F347 + i), 1));
    assert.equal(parseReactions(many.slice(1)).length, 20);
    for (const bad of [many, [good, good], [seen(thumb, 0)], [seen(thumb, 1.5)], [seen(thumb, 1, 1)], [seen("a", 1)], [{ ...good, by: [] }], {}, null]) {
        assert.throws(() => parseReactions(bad), JSON.stringify(bad));
        await assert.rejects((await signedIn(t, () => [200, page([row(1, bad ?? undefined), ...bad ? [] : [{ ...row(2), reactions: null }]])])).history());
    }
    await assert.rejects((await signedIn(t, () => [200, page([row(1, [])])])).history(), /Invalid reactions/);

    // A host without reactions is asked for nothing new.
    const old = await signedIn(t, () => [200, page([row(1)])], false);
    await old.history();
    await assert.rejects(old.react(thumb, true), /Unsupported member action/);
    assert.deepEqual(old.sent(), [["GET", "", undefined]]);
    await assert.rejects((await signedIn(t, () => [200, page([row(1, [good])])], false)).history());
});

test("a refusal keeps the visit, a limit says how long, and a bad target sends nothing", async t => {
    let answer;
    const member = await signedIn(t, () => answer);
    for (const status of [403, 404, 409, 422, 503]) {
        answer = [status, { error: "redacted" }];
        await assert.rejects(member.react(thumb, true));
    }
    answer = [429, { error: "Too Many Requests", retryAfterMs: 400, reason: "burst" }];
    assert.deepEqual(await member.react(thumb, true), { rateLimited: { retryAfterMs: 400, slowmode: false } });
    const sent = member.sent().length;
    for (const target of ["msg-0", "guest-1", "msg-1/../msg-2"]) await assert.rejects(member.react(thumb, true, target));
    for (const emoji of ["a", "", "<:x:1>", undefined]) await assert.rejects(member.react(emoji, true));
    assert.equal(member.sent().length, sent);
    assert.equal(await member.state(), "active");
});

// The hook of an open channel, against a small host that keeps one message's reactions.
async function channel(t) {
    const runtime = createHookRuntime(), timers = new Map(), calls = [], gates = [];
    const host = { list: [seen(thumb, 1)], fail: undefined, lose: false, held: false, revoked: false };
    let directory = 0;
    const put = (emoji, me) => {
        const found = host.list.find(entry => entry.emoji === emoji);
        if (!!found?.me === me) return;
        const count = (found?.count ?? 0) + (me ? 1 : -1);
        host.list = found ? host.list.flatMap(entry => entry !== found ? entry : count ? seen(emoji, count, me) : []) : [...host.list, seen(emoji, 1, true)];
    };
    const api = {
        async history() {
            if (host.revoked) return "revoked";
            const reactions = host.list;
            if (host.slowRead) await host.slowRead;
            return { messages: [row(1, reactions.length ? reactions : undefined), row(2)], authors: [alice], nextCursor: null,
                changes: { latest: "0", updated: [], deleted: [], reset: false, canManage: false } };
        },
        edit: async (...args) => ({ ...row(1), content: args[5], editedAt: "2026-12-01T12:05:00.000Z" }),
        async react(...args) {
            calls.push(args.slice(4, 8));
            if (host.held) await new Promise(resolve => gates.push(resolve));
            if (host.fail) {
                if (host.fail.rateLimited) return host.fail;
                throw host.fail;
            }
            put(args[5], args[6]);
            const { list } = host;
            if (host.lose) throw new Error("timed out");
            return list;
        }
    };
    const { useHistory } = createLoader({ host: { api, ...runtime.react }, globals: {
        document: { hidden: false, addEventListener: stub, removeEventListener: stub }, crypto, performance, TextEncoder, Error,
        setTimeout: (run, ms) => { timers.set(run, ms); return run; }, clearTimeout: run => timers.delete(run)
    } })("history.ts", "useHistory");
    const refresh = { current: stub };
    let revoked = 0;
    const open = {
        address, session: { visit: "visit", memberId: alice, check: stub }, server: { origin, id, members: [], memberMessageActions: { version: 1 } },
        channel: { id: "general", type: "text" }, revoked: () => { revoked++; }, refreshDirectory: { current: () => { directory++; } },
        messageRefresh: refresh, beginDelete: stub
    };
    t.after(runtime.unmount);
    runtime.mount(() => useHistory(open));
    const settle = async () => { for (let i = 0; i < 14; i++) await setImmediate(); };
    await settle();
    return {
        host, calls, settle, refresh, revoked: () => revoked, directory: () => directory, view: () => runtime.view, unmount: runtime.unmount,
        list: () => JSON.parse(JSON.stringify(runtime.view.messages[0].reactions ?? [])),
        react: (emoji, reacted) => runtime.view.react(runtime.view.messages[0], emoji, reacted),
        release: () => gates.shift()(), waits: () => timers.values(),
        async poll() {
            const due = [...timers.keys()];
            timers.clear();
            for (const run of due) run();
            await settle();
        }
    };
}

test("a click shows at once, and a page in between neither loses nor doubles it", async t => {
    const view = await channel(t);
    view.host.held = true;
    const click = view.react(thumb, true);
    await view.settle();
    assert.deepEqual(view.list(), [seen(thumb, 2, true)]);
    // Somebody else reacts too, and the page arrives before this answer.
    view.host.list = [seen(thumb, 2), seen(heart, 1)];
    await view.poll();
    assert.deepEqual(view.list(), [seen(thumb, 3, true), seen(heart, 1)]);
    view.release();
    await click;
    await view.settle();
    assert.deepEqual(view.list(), [seen(thumb, 3, true), seen(heart, 1)]);
    // Then the host's word is all there is.
    view.host.list = [seen(heart, 5)];
    await view.poll();
    await view.poll();
    assert.deepEqual(view.list(), [seen(heart, 5)]);
});

test("an edit keeps the reactions, although its answer does not name them", async t => {
    const view = await channel(t);
    await view.view().edit(view.view().messages[0], "new");
    await view.settle();
    assert.equal(view.view().messages[0].content, "new");
    assert.deepEqual(view.list(), [seen(thumb, 1)]);
});

test("a lost answer gives an error, and then the screen shows what the host has", async t => {
    const view = await channel(t);
    view.host.lose = true;
    await assert.rejects(view.react(heart, true));
    // Without waiting for the next poll.
    await view.settle();
    assert.deepEqual(view.list(), [seen(thumb, 1), seen(heart, 1, true)]);
    // It was saved. The same click again changes nothing.
    view.host.lose = false;
    await view.react(heart, true);
    await view.settle();
    assert.deepEqual(view.list(), [seen(thumb, 1), seen(heart, 1, true)]);
});

test("a read that began before a lost answer is followed by another at once", async t => {
    const view = await channel(t), old = Promise.withResolvers();
    view.host.slowRead = old.promise;
    await view.poll();
    view.host.lose = true;
    await assert.rejects(view.react(heart, true));
    view.host.slowRead = undefined;
    old.resolve();
    await view.settle();
    assert.deepEqual([...view.waits()], [50]);
    await view.poll();
    assert.deepEqual(view.list(), [seen(thumb, 1), seen(heart, 1, true)]);
});

test("quick clicks share one request at a time, and the last one wins", async t => {
    const view = await channel(t);
    view.host.held = true;
    const first = view.react(thumb, true);
    await view.settle();
    await view.react(thumb, false);
    await view.settle();
    assert.deepEqual(view.list(), [seen(thumb, 1)]);
    assert.equal(view.calls.length, 1);
    view.release();
    await view.settle();
    view.release();
    await first;
    await view.settle();
    assert.deepEqual(view.calls.map(call => call[2]), [true, false]);
    assert.deepEqual(view.list(), [seen(thumb, 1)]);
    // The picker writes some emoji without the mark that the host stores.
    view.host.held = false;
    view.host.list = [seen(heart, 1, true)];
    await view.poll();
    view.host.held = true;
    view.react("❤", true);
    await view.settle();
    assert.deepEqual(view.list(), [seen(heart, 1, true)]);
});

test("a refused click goes back, and only a refused new emoji takes the picker away until rights change", async t => {
    const view = await channel(t);
    view.host.fail = { rateLimited: { retryAfterMs: 400, slowmode: false } };
    await assert.rejects(view.react(heart, true), error => error.limited.retryAfterMs === 400);
    view.host.fail = new Error("Unexpected HTTP status 403");
    await assert.rejects(view.react(thumb, true));
    await view.settle();
    assert.deepEqual([view.list(), view.view().addRefused, view.directory()], [[seen(thumb, 1)], false, 1]);
    await assert.rejects(view.react(heart, true));
    await view.settle();
    assert.deepEqual([view.list(), view.view().addRefused], [[seen(thumb, 1)], true]);
    view.refresh.current();
    await view.settle();
    assert.equal(view.view().addRefused, false);
});

test("losing the channel takes the reactions with it, and a late answer says nothing", async t => {
    const view = await channel(t);
    view.host.held = true;
    const click = view.react(heart, true);
    await view.settle();
    view.host.revoked = true;
    await view.poll();
    assert.deepEqual([view.view().messages, view.revoked()], [undefined, 1]);
    view.host.fail = new Error("gone");
    view.release();
    await click;
    await assert.rejects(view.view().react(row(1), heart, true), /closed/);
    assert.equal(view.calls.length, 1);
});

// The row on screen, with Discord's parts named by what they look for.
function shown(reactions, reacting, { runtime, ...more } = {}) {
    const ui = createRuntime(runtime), toasts = [], asked = [];
    const named = (...parts) => parts.some(part => part.includes("legacyHeader")) ? "picker" : "emoji";
    const { Reactions } = ui.load("Reactions.tsx", "Reactions", {
        Clickable: "button", Tooltip: ({ children: [draw] }) => draw({}), showToast: toast => toasts.push(toast),
        findComponentByCodeLazy: named, findCssClassesLazy: () => ({}), i18n: { intl: {}, t: {} },
        findByCodeLazy: () => (me, count, { name }) => `${name} ${count} ${me}`, getIntlMessage: key => key, returnToRow: stub, noop: true,
        Popout: Object.assign(({ renderPopout }) => renderPopout({}), { Animation: {} })
    });
    const message = row(1, reactions);
    const set = async (_message, emoji, reacted) => {
        asked.push([emoji, reacted]);
        if (more.error) throw more.error;
    };
    ui.render(Reactions, { message, reacting: reacting && { set, ...reacting }, ...more });
    const buttons = () => ui.all(({ type }) => type === "button").map(({ props }) => props);
    return { ui, toasts, asked, buttons, Reactions, picker: () => ui.all(({ type }) => type === "picker")[0]?.props };
}

test("each emoji is a named toggle in the host's order, and only what the member may do works", () => {
    const list = [seen(heart, 3), seen(thumb, 1, true)];
    const may = shown(list, { join: true, add: true });
    assert.equal(may.ui.find("Reactions").props.role, "group");
    assert.deepEqual(may.buttons().map(props => [props["aria-label"], props["aria-pressed"], props["aria-disabled"]]),
        [[heart + " 3 false", false, false], [thumb + " 1 true", true, false], ["Add Reaction", undefined, undefined]]);
    for (const props of may.buttons().slice(0, 2)) props.onClick();
    assert.deepEqual(may.asked, [[heart, true], [thumb, false]]);

    // Timed out: read, and take back one's own. Without the right to add: join.
    const out = shown(list, { join: false, add: false });
    assert.deepEqual(out.buttons().map(props => props["aria-disabled"]), [true, false]);
    for (const props of out.buttons()) props.onClick();
    assert.deepEqual(out.asked, [[thumb, false]]);
    assert.deepEqual(shown(list, { join: true, add: false }).buttons().map(props => props["aria-disabled"]), [false, false]);
    const none = shown(list, undefined);
    for (const props of none.buttons()) props.onClick();
    assert.deepEqual([none.buttons().length, none.asked], [2, []]);
    // No place for another emoji.
    const full = Array.from({ length: 20 }, (_, i) => seen(String.fromCodePoint(0x1F347 + i), 1));
    assert.equal(shown(full, { join: true, add: true }).buttons().length, 20);
});

test("the picker knows nothing of the community and gives only Unicode", async () => {
    const view = shown([seen(thumb, 1)], { join: true, add: true });
    assert.equal(view.picker(), undefined);
    view.buttons().at(-1).onClick();
    await view.ui.settle();
    const props = view.picker();
    assert.deepEqual([props.showOnlyUnicode, props.channel, props.guildId, props.messageId], [true, undefined, undefined, undefined]);
    props.onSelectEmoji({ emoji: { id: "123", name: "own" }, willClose: false });
    props.onSelectEmoji({ emoji: { surrogates: "👋", optionallyDiverseSequence: "👋🏽" }, willClose: true });
    await view.ui.settle();
    assert.deepEqual(view.asked, [["👋🏽", true]]);
    assert.equal(view.picker(), undefined);
});

test("the focus goes to the message when the reaction in use goes, unless it is elsewhere by then", async () => {
    for (const [emptied, elsewhere, expected] of [[false, false, 1], [true, false, 1], [false, true, 0]]) {
        let focused = 0;
        const body = {}, document = { body, activeElement: body };
        const li = { contains: () => false, querySelector: () => ({ focus: () => { focused++; } }) };
        const runtime = { globals: { document }, commit(_tree, all) {
            for (const { props } of all(({ props }) => props.role === "group")) props.ref.current = { closest: () => li };
        } };
        const { ui, buttons, Reactions } = shown([seen(heart, 1), seen(thumb, 1, true)], { join: true, add: true }, { runtime });
        buttons()[1].onFocus();
        if (elsewhere) document.activeElement = {};
        if (emptied) ui.render(() => null, {});
        else ui.render(Reactions, { message: row(1, [seen(heart, 1)]) });
        await ui.settle();
        assert.equal(focused, expected);
    }
});

test("a failed click says so in Discord's words", async () => {
    const { RateLimitedResponse } = modules["./rateLimit"];
    for (const [error, text] of [[new Error("lost"), "INLINE_NOTICE_GENERIC_ERROR"], [new RateLimitedResponse({ retryAfterMs: 1, slowmode: false }), "You are being rate limited."]]) {
        const view = shown([seen(thumb, 1)], { join: true, add: true }, { error });
        view.buttons()[0].onClick();
        await view.ui.settle();
        assert.deepEqual(view.toasts.map(toast => [toast.text, toast.variant]), [[text, "critical"]]);
    }
});

test("Discord's menu gets the entry in its own words, and keeps the rest where it is missing", () => {
    const load = createLoader({ host: { React: {} }, globals: { console } });
    const { messageMenuPatches: [{ replacement }] } = load("MessageMenu.tsx");
    const icon = 'leadingAccessory:{type:"icon",icon:a.Icon}';
    const item = name => `(0,r.jsx)(o.D,{id:"${name}",label:i.intl.string(i.t.${name.replaceAll("-", "")}),${icon},action:x})`;
    const menu = names => "(e,t,n){" + names.map(item).join(";") + ';(0,r.jsxs)(o.W,{"data-menu-migrated":!0,navId:"message",ariaLabel:i.intl.string(i.t.menu)});(0,r.jsxs)(o.G,{children:[a,b,c,d]})}';
    const rest = ["edit", "reply", "copy-text", "copy-message-id"];
    const patched = names => menu(names).replace(replacement.match, replacement.replace);
    assert.match(patched(["add-reaction", ...rest]), /ic\.react&&\(0,r\.jsx\)\(o\.D,\{id:"add-reaction",label:i\.intl\.string\(i\.t\.addreaction\),.{0,60}action:ic\.react\}\),ic\.edit&&/);
    assert.match(patched(rest), /children:\[ic\.edit&&/);
});

test("the right to react comes from the host where it says so, and otherwise from its refusals", async () => {
    const actions = async (server, channel, addRefused = false) => {
        const ui = createRuntime();
        let given;
        const { Conversation } = ui.load("Conversation.tsx", "Conversation", {
            useHistory: () => ({ messages: [], authors: [], react: stub, addRefused }), Announcements: () => null, Composer: () => null,
            Transcript: props => { given = props.actions; return null; }
        });
        ui.render(Conversation, { room: {
            address, ids: {}, session: { visit: "visit", memberId: alice }, channel: { id: "general", name: "general", type: "announcement", canSend: false, ...channel },
            server: { origin, id, members: [], canSend: true, memberMessageActions: { version: 1 }, memberMessageReactions: { version: 1 }, ...server }
        }, draft: { text: "" }, update: stub });
        await ui.settle();
        return given?.react && [given.react.join, given.react.add];
    };
    // Also where the member may not post, as in Discord's announcements.
    assert.deepEqual(await actions(), [true, true]);
    assert.deepEqual(await actions({}, {}, true), [true, false]);
    assert.deepEqual(await actions({}, { canReact: false }), [true, false]);
    assert.deepEqual(await actions({}, { canReact: true }, true), [true, true]);
    assert.deepEqual(await actions({ timedOutUntil: 1 }, { canReact: true }), [false, false]);
    assert.equal(await actions({ memberMessageReactions: undefined }), undefined);
});
