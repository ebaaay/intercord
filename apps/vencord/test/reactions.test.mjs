import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createHookRuntime } from "../fixtures/hookRuntime.mjs";
import { address, alice, aliceVisit, base, bob, fixture, id, native, origin } from "./desktopFixture.mjs";
import { createLoader } from "./pluginLoader.mjs";

const hooks = registerHooks({
    resolve: (specifier, context, next) => next(context.parentURL?.includes("/vencord/plugin/") && /^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context)
});
const { parseReactions, parseReactors, validEmoji } = await import("../plugin/membershipReactions.ts");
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
        react: (emoji, reacted, message = "msg-1") => native.react(event, ...room, message, emoji, reacted, aliceVisit),
        reactors: (emoji, after, message = "msg-1") => native.reactors(event, ...room, message, emoji, after, aliceVisit),
        removeReactions: (nonce, emoji, member, message = "msg-1") => native.removeReactions(event, ...room, message, nonce, emoji, member, aliceVisit)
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

const person = number => "m_" + String(number).padStart(43, "0");

test("who reacted comes in pages, and a moderator's removal names its target and nonce", async t => {
    const full = Array.from({ length: 100 }, (_, i) => person(i));
    const answers = [
        [200, { members: full, more: true }], [200, { members: [person(100)], more: false }],
        [200, { reactions: [seen(heart, 1)] }], [200, { reactions: [] }],
        [403, { error: "redacted" }], [403, { error: "redacted" }], [404, { error: "redacted" }],
        [429, { error: "Too Many Requests", retryAfterMs: 400, reason: "burst" }]
    ];
    const member = await signedIn(t, () => answers.shift());
    assert.deepEqual(await member.reactors(thumb), { members: full, next: person(99) });
    assert.deepEqual(await member.reactors(thumb, person(99)), { members: [person(100)] });
    assert.deepEqual(await member.removeReactions("n1", thumb, bob), [seen(heart, 1)]);
    assert.deepEqual(await member.removeReactions("n2"), []);
    // Neither refusal ends the visit.
    await assert.rejects(member.removeReactions("n3"), /403/);
    await assert.rejects(member.reactors(thumb), /403/);
    await assert.rejects(member.reactors(thumb));
    assert.deepEqual(await member.removeReactions("n4"), { rateLimited: { retryAfterMs: 400, slowmode: false } });
    const path = "/msg-1/reactions", one = path + "/%F0%9F%91%8D";
    assert.deepEqual(member.sent(), [
        ["GET", one, undefined], ["GET", one + "?after=" + person(99), undefined],
        ["DELETE", one + "/" + bob, { nonce: "n1" }], ["DELETE", path, { nonce: "n2" }], ["DELETE", path, { nonce: "n3" }],
        ["GET", one, undefined], ["GET", one, undefined], ["DELETE", path, { nonce: "n4" }]
    ]);
    // An emoji without a member would take more away than anybody chose here.
    for (const [emoji, target] of [[thumb], [undefined, bob], ["a", bob], [thumb, "@me"], [thumb, "guest"]]) {
        await assert.rejects(member.removeReactions("n", emoji, target));
    }
    await assert.rejects(member.removeReactions("not a nonce"));
    await assert.rejects(member.removeReactions("n", thumb, bob, "msg-1/../msg-2"));
    await assert.rejects(member.reactors(thumb, "m_1"));
    await assert.rejects(member.reactors("a"));
    assert.equal(member.sent().length, 8);
    assert.equal(await member.state(), "active");

    const old = await signedIn(t, () => [200, page([])], false);
    await assert.rejects(old.reactors(thumb), /Unsupported member action/);
    await assert.rejects(old.removeReactions("n"), /Unsupported member action/);
    assert.deepEqual(old.sent(), []);
});

test("an odd page of members is refused", () => {
    const full = Array.from({ length: 101 }, (_, i) => person(i));
    assert.deepEqual(parseReactors({ members: [], more: false }), { members: [] });
    for (const bad of [
        null, [], { members: [] }, { members: [], more: true }, { members: [person(1)], more: true }, { members: full, more: false },
        { members: [person(2), person(1)], more: false }, { members: [person(1), person(1)], more: false },
        { members: ["guest"], more: false }, { members: [], more: false, count: 0 }
    ]) assert.throws(() => parseReactors(bad), JSON.stringify(bad));
    // A page that begins again would never end.
    assert.throws(() => parseReactors({ members: [person(1)], more: false }, person(1)));
});

// The hook of an open channel, against a small host that keeps one message's reactions.
async function channel(t) {
    const runtime = createHookRuntime(), timers = new Map(), calls = [], gates = [];
    const host = { list: [seen(thumb, 1)], fail: undefined, lose: false, held: false, revoked: false };
    let directory = 0, change = 0, known = host.list;
    const put = (emoji, me) => {
        const found = host.list.find(entry => entry.emoji === emoji);
        if (!!found?.me === me) return;
        const count = (found?.count ?? 0) + (me ? 1 : -1);
        host.list = found ? host.list.flatMap(entry => entry !== found ? entry : count ? seen(emoji, count, me) : []) : [...host.list, seen(emoji, 1, true)];
    };
    const api = {
        async history(...args) {
            if (host.revoked) return "revoked";
            const reactions = host.list;
            // The worker records every change of a reaction.
            if (reactions !== known) change++;
            known = reactions;
            const latest = String(change), since = args[6], reset = host.reset;
            const named = since === undefined || since === latest || reset ? [] : host.named ?? ["msg-1"];
            if (host.slowRead) await host.slowRead;
            return { messages: [row(1, reactions.length ? reactions : undefined), row(2)], authors: [alice], nextCursor: null,
                changes: { latest, updated: [row(1, reactions.length ? reactions : undefined), row(2)].filter(message => named.includes(message.id)), deleted: [], reset: !!reset, canManage: false } };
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
        },
        async removeReactions(...args) {
            calls.push(args.slice(4, 8));
            if (host.fail) throw host.fail;
            host.list = args[6] ? host.list.filter(entry => entry.emoji !== args[6]) : [];
            if (host.lose) throw new Error("timed out");
            return host.list;
        },
        async reactors() { throw new Error("Unexpected HTTP status 404"); }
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
        touch(...named) {
            change++;
            host.named = named;
        },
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

test("a moderator's removal keeps its nonce until it is answered, and other reactions are a new request", async t => {
    const view = await channel(t), first = () => view.view().messages[0];
    const nonces = () => view.calls.map(call => call[1]);
    view.host.fail = new Error("timed out");
    await assert.rejects(view.view().removeReactions(first(), thumb, alice));
    await view.settle();
    assert.deepEqual(view.list(), [seen(thumb, 1)]);
    view.host.fail = undefined;
    await view.view().removeReactions(first(), thumb, alice);
    await view.settle();
    assert.deepEqual(view.list(), []);
    assert.equal(nonces()[0], nonces()[1]);
    assert.deepEqual(view.calls[1], ["msg-1", nonces()[0], thumb, alice]);

    // The host removed them, but its answer was lost. Then somebody reacts again.
    view.host.list = [seen(thumb, 1)];
    await view.poll();
    view.host.lose = true;
    await assert.rejects(view.view().removeReactions(first()));
    await view.settle();
    assert.deepEqual(view.list(), []);
    view.host.lose = false;
    view.host.list = [seen(thumb, 1), seen(heart, 1)];
    await view.poll();
    await view.view().removeReactions(first());
    assert.notEqual(nonces()[2], nonces()[3]);
    assert.deepEqual(view.calls[3].slice(2), [undefined, undefined]);
});

test("a reaction that comes back after a lost answer looks the same and is still a new request", async t => {
    for (const target of [[thumb, alice], []]) {
        const view = await channel(t), first = () => view.view().messages[0];
        view.host.lose = true;
        await assert.rejects(view.view().removeReactions(first(), ...target));
        await view.settle();
        assert.deepEqual(view.list(), []);
        view.host.lose = false;
        view.host.list = [seen(thumb, 1)];
        await view.poll();
        assert.deepEqual(view.list(), [seen(thumb, 1)]);
        await view.view().removeReactions(first(), ...target);
        assert.notEqual(view.calls[0][1], view.calls[1][1]);
    }
});

test("a member's own reaction after a lost answer makes the next removal a new request", async t => {
    const view = await channel(t), first = () => view.view().messages[0], page = Promise.withResolvers();
    view.host.slowRead = page.promise;
    view.host.lose = true;
    await assert.rejects(view.view().removeReactions(first()));
    view.host.lose = false;
    await view.react(heart, true);
    await view.settle();
    await view.view().removeReactions(first());
    const removals = view.calls.filter(call => call[0] === "msg-1" && call.length === 4 && call[2] === undefined);
    assert.equal(removals.length, 2);
    assert.notEqual(removals[0][1], removals[1][1]);
    page.resolve();
});

test("no removal starts once the channel is closed", async t => {
    const view = await channel(t), message = view.view().messages[0];
    view.host.revoked = true;
    await view.poll();
    await assert.rejects(view.view().removeReactions(message), /closed/);
    assert.deepEqual(view.calls, []);
});

test("a refused removal reads the rights again, and a failed list looks for the message", async t => {
    const view = await channel(t);
    view.host.fail = new Error("Unexpected HTTP status 403");
    await assert.rejects(view.view().removeReactions(view.view().messages[0]), /403/);
    assert.deepEqual([view.directory(), view.list()], [1, [seen(thumb, 1)]]);
    view.host.list = [];
    await assert.rejects(view.view().reactors(view.view().messages[0], thumb), /404/);
    await view.settle();
    assert.deepEqual(view.list(), []);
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
    assert.match(patched(["add-reaction", ...rest]), /ic\.removeReactions,ic\.remove&&icDelete/);
    assert.match(patched(["add-reaction", ...rest]), /ic\.react&&\(0,r\.jsx\)\(o\.D,\{id:"add-reaction",label:i\.intl\.string\(i\.t\.addreaction\),.{0,60}action:ic\.react\}\),ic\.viewReactions,ic\.edit&&/);
    assert.match(patched(rest), /children:\[ic\.viewReactions,ic\.edit&&/);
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

// The dialogs as the conversation opens them, against a host that keeps who reacted.
function details({ reactions = [seen(thumb, 2), seen(heart, 1)], managed = false } = {}) {
    const ui = createRuntime(), toasts = [], asked = [], removed = [], closed = [], gates = [];
    const names = { [alice]: "Alice", [bob]: "Bob" };
    const state = {
        messages: [row(1, reactions), row(2)], members: Object.entries(names).map(([id, name]) => ({ id, name, role: "", color: "" })), managed, changes: { "msg-1": "1", "msg-2": "1" },
        who: { [thumb]: [alice, bob], [heart]: [alice] }, fail: undefined, held: false, size: 100
    };
    let hook, dialog, restored = 0;
    const { useReactionDetails } = ui.load("ReactionsDialog.tsx", "useReactionDetails", {
        ReactionEmoji: () => null, MemberAvatar: () => null, ColoredName: ({ member }) => member.name, getIntlMessage: key => key,
        discordText: (_hash, text) => text, showToast: toast => toasts.push(toast.text),
        Modal: ({ title, notice, actions = [], children: inner }) => [title, notice?.message, ...actions.map(({ text, onClick }) => ui.element("button", { onClick }, text)), inner],
        openModal(draw, options) {
            dialog = { draw, options };
            return "key";
        },
        closeModal(key) {
            closed.push(key);
            const { options } = dialog;
            dialog = undefined;
            options.onCloseCallback();
        }
    });
    const reactors = async (_message, emoji, after) => {
        asked.push([emoji, after]);
        const { fail } = state;
        if (state.held) await new Promise(resolve => gates.push(resolve));
        if (fail) throw fail;
        const rest = state.who[emoji].filter(id => !after || id > after);
        return { members: rest.slice(0, state.size), ...rest.length > state.size && { next: rest[state.size - 1] } };
    };
    const remove = async (_message, ...target) => {
        removed.push(target);
        if (state.held) await new Promise(resolve => gates.push(resolve));
        if (state.fail) throw state.fail;
    };
    function Host() {
        const { messages, members, managed, changes } = state;
        hook = useReactionDetails({ messages, members, managed, changeOf: id => changes[id], reactors, remove });
        return null;
    }
    // The runtime's store hook does not subscribe, so draw the dialog once more after the update.
    const render = async () => {
        for (let i = 0; i < 2; i++) ui.render(() => [!state.left && ui.element(Host, {}), dialog?.draw({ onClose: () => { dialog?.options.onCloseCallback(); dialog = undefined; } })], {});
        await ui.settle();
    };
    return {
        ui, state, toasts, asked, removed, closed, render, release: () => gates.shift()(), restored: () => restored, isOpen: () => !!dialog, offers: id => hook.offers(id),
        async open(manages = false, id = "msg-1") {
            await render();
            hook.open(id, manages, () => { restored++; });
            await render();
        },
        people: () => ui.all(({ type }) => type === "li").map(node => ui.text(node).replace("×", "")),
        tabs: () => ui.all(({ props }) => props["aria-label"]?.match(/, \d+ reactions?$/)).map(({ props }) => [props["aria-label"], props["aria-current"] === "true"]),
        crosses: () => ui.all(({ props }) => props["aria-label"]?.startsWith("Remove ")).map(({ props }) => props["aria-label"])
    };
}

test("the dialog names who used the chosen emoji, also somebody who left", async () => {
    const gone = person(7), view = details();
    view.state.who[heart] = [gone];
    view.state.held = true;
    await view.open();
    assert.match(view.ui.text(), /Loading who reacted/);
    view.state.held = false;
    view.release();
    await view.ui.settle();
    assert.deepEqual(view.tabs(), [[thumb + ", 2 reactions", true], [heart + ", 1 reaction", false]]);
    assert.deepEqual([view.people(), view.crosses()], [["Alice", "Bob"], []]);
    view.ui.find(heart + ", 1 reaction").props.onClick();
    await view.ui.settle();
    assert.deepEqual(view.people(), ["Member " + gone.slice(2, 10)]);
    // A late answer for the first emoji must not show under the second.
    view.state.held = true;
    view.ui.find(thumb + ", 2 reactions").props.onClick();
    await view.ui.settle();
    view.state.held = false;
    view.ui.find(heart + ", 1 reaction").props.onClick();
    await view.ui.settle();
    view.release();
    await view.ui.settle();
    assert.deepEqual(view.people(), ["Member " + gone.slice(2, 10)]);
});

test("further pages come on demand, and a change reads all of them again", async () => {
    const view = details();
    view.state.size = 2;
    view.state.who[thumb] = [1, 2, 3, 4, 5].map(person);
    await view.open();
    assert.equal(view.people().length, 2);
    view.ui.button("Load more").props.onClick();
    await view.ui.settle();
    assert.equal(view.people().length, 4);
    // Another member, with the same count.
    view.state.who[thumb] = [1, 2, 3, 6, 7].map(person);
    view.state.changes = { "msg-1": "2" };
    view.asked.length = 0;
    await view.render();
    assert.deepEqual(view.asked, [[thumb, undefined], [thumb, person(2)]]);
    assert.equal(view.people().length, 4);
    view.state.fail = new Error("lost");
    view.ui.button("Load more").props.onClick();
    await view.ui.settle();
    assert.match(view.ui.text(), /Couldn’t load who reacted/);
    assert.equal(view.people().length, 4);
    view.state.fail = undefined;
    view.ui.button("Retry").props.onClick();
    await view.ui.settle();
    assert.equal(view.people().length, 5);
    assert.deepEqual([view.ui.button("Retry"), view.ui.button("Load more")], [undefined, undefined]);
});

test("only a change that names the message, or a reset, counts as its own", async t => {
    const view = await channel(t), marks = () => ["msg-1", "msg-2"].map(id => view.view().changeOf(id));
    assert.deepEqual(marks(), ["0", "0"]);
    view.touch("msg-2");
    await view.poll();
    assert.deepEqual(marks(), ["0", "1"]);
    await view.poll();
    assert.deepEqual(marks(), ["0", "1"]);
    view.touch("msg-1");
    await view.poll();
    assert.deepEqual(marks(), ["2", "1"]);
    view.touch();
    view.host.reset = true;
    await view.poll();
    assert.deepEqual(marks(), ["3", "3"]);
});

test("a change of another message does not read the open list again", async () => {
    const view = details();
    view.state.size = 1;
    await view.open();
    view.ui.button("Load more").props.onClick();
    await view.ui.settle();
    assert.equal(view.people().length, 2);
    view.asked.length = 0;
    view.state.changes = { "msg-1": "1", "msg-2": "2" };
    await view.render();
    assert.deepEqual(view.asked, []);
    view.state.changes = { "msg-1": "3", "msg-2": "2" };
    await view.render();
    assert.deepEqual(view.asked, [[thumb, undefined], [thumb, alice]]);
});

test("a failed reload keeps its Retry whatever becomes of a removal", async () => {
    const view = details({ managed: true });
    await view.open();
    view.state.fail = new Error("lost");
    view.state.changes = { "msg-1": "2" };
    await view.render();
    const remove = async () => {
        view.ui.find(`Remove ${thumb} reaction from Bob`).props.onClick();
        await view.ui.settle();
    };
    await remove();
    assert.match(view.ui.text(), /Couldn’t load who reacted.*INLINE_NOTICE_GENERIC_ERROR/);
    assert.ok(view.ui.button("Retry"));
    view.state.fail = undefined;
    await remove();
    assert.deepEqual(view.people(), ["Alice"]);
    assert.doesNotMatch(view.ui.text(), /INLINE_NOTICE_GENERIC_ERROR/);
    assert.ok(view.ui.button("Retry"), "The list is still old");
    view.state.who[thumb] = [alice, person(3)];
    view.ui.button("Retry").props.onClick();
    await view.ui.settle();
    assert.equal(view.people().length, 2);
    assert.equal(view.ui.button("Retry"), undefined);
});

test("a change during a read is read afterwards, and a first read that fails can be tried again", async () => {
    const view = details();
    view.state.fail = new modules["./rateLimit"].RateLimitedResponse({ retryAfterMs: 1, slowmode: false });
    await view.open();
    assert.match(view.ui.text(), /You are being rate limited/);
    view.state.fail = undefined;
    view.state.held = true;
    view.ui.button("Retry").props.onClick();
    view.state.changes = { "msg-1": "2" };
    await view.render();
    assert.equal(view.asked.length, 2);
    view.state.held = false;
    view.state.who[thumb] = [bob];
    view.release();
    await view.ui.settle();
    assert.equal(view.asked.length, 3);
    assert.deepEqual(view.people(), ["Bob"]);
});

test("only a moderator can remove a member's reaction, and a failure says so", async () => {
    const view = details({ managed: true });
    await view.open();
    const cross = name => view.ui.find(`Remove ${thumb} reaction from ${name}`);
    view.state.fail = new Error("Unexpected HTTP status 403");
    cross("Bob").props.onClick();
    // A second click while the first is on its way does nothing.
    cross("Alice").props.onClick();
    await view.ui.settle();
    assert.deepEqual([view.removed, view.people()], [[[thumb, bob]], ["Alice", "Bob"]]);
    assert.match(view.ui.text(), /INLINE_NOTICE_GENERIC_ERROR/);
    view.state.fail = undefined;
    cross("Bob").props.onClick();
    await view.ui.settle();
    assert.deepEqual([view.removed.length, view.people()], [2, ["Alice"]]);
    assert.doesNotMatch(view.ui.text(), /INLINE_NOTICE_GENERIC_ERROR/);
    // Losing the right leaves the list.
    view.state.managed = false;
    await view.render();
    assert.deepEqual([view.crosses(), view.people(), view.isOpen()], [[], ["Alice"], true]);
});

test("an emoji that goes gives way to the next, and the dialog closes with the last one or the message", async () => {
    for (const messages of [[row(1), row(2)], [row(2)], undefined]) {
        const view = details();
        await view.open();
        view.state.messages = [row(1, [seen(heart, 1)])];
        await view.render();
        assert.deepEqual([view.tabs(), view.people()], [[[heart + ", 1 reaction", true]], ["Alice"]]);
        view.state.messages = [row(1, [seen(thumb, 1), seen(heart, 1)])];
        await view.render();
        assert.equal(view.tabs()[1][1], true, "The view must not jump back");
        view.state.messages = messages;
        await view.render();
        assert.deepEqual([view.closed, view.restored(), view.isOpen()], [["key"], 1, false]);
    }
});

test("removing all asks first, can be tried again and closes when the right goes", async () => {
    const reader = details();
    await reader.open(true);
    assert.deepEqual([reader.isOpen(), reader.closed, reader.offers("msg-1"), reader.offers("msg-2")], [false, [], "view", undefined]);

    const view = details({ managed: true });
    await view.open(true);
    assert.deepEqual(view.removed, []);
    view.state.fail = new Error("lost");
    view.ui.button("Remove All Reactions").props.onClick();
    await view.ui.settle();
    assert.match(view.ui.text(), /INLINE_NOTICE_GENERIC_ERROR/);
    view.state.fail = undefined;
    view.ui.button("Remove All Reactions").props.onClick();
    await view.ui.settle();
    assert.deepEqual([view.removed, view.isOpen(), view.restored()], [[[], []], false, 1]);

    await view.open(true);
    view.state.managed = false;
    await view.render();
    assert.deepEqual([view.closed, view.isOpen()], [["key"], false]);
});

test("a menu that outlives the channel offers and opens nothing", async () => {
    const view = details({ managed: true });
    await view.open();
    view.state.left = true;
    await view.render();
    assert.deepEqual([view.closed, view.isOpen(), view.offers("msg-1")], [["key"], false, undefined]);
    view.asked.length = 0;
    for (const manages of [false, true]) await view.open(manages);
    assert.deepEqual([view.isOpen(), view.asked, view.removed], [false, [], []]);
});

test("a removal that fails says so even when its dialog closes or its list has gone", async () => {
    const refused = new Error("Unexpected HTTP status 403"), text = "INLINE_NOTICE_GENERIC_ERROR";
    const all = details({ managed: true });
    await all.open(true);
    Object.assign(all.state, { fail: new Error("lost"), held: true });
    all.ui.button("Remove All Reactions").props.onClick();
    all.state.managed = false;
    await all.render();
    assert.equal(all.isOpen(), false);
    all.release();
    await all.ui.settle();
    assert.deepEqual(all.toasts, [text]);

    // The refusal arrives first, and the page that closes the dialog follows.
    const late = details({ managed: true });
    await late.open(true);
    late.state.fail = refused;
    late.ui.button("Remove All Reactions").props.onClick();
    await late.ui.settle();
    assert.deepEqual([late.toasts, late.isOpen()], [[text], true]);

    const one = details({ managed: true });
    await one.open();
    Object.assign(one.state, { fail: refused, held: true });
    one.ui.find(`Remove ${thumb} reaction from Bob`).props.onClick();
    one.state.held = false;
    one.state.fail = undefined;
    one.ui.find(heart + ", 1 reaction").props.onClick();
    await one.ui.settle();
    one.state.fail = refused;
    one.release();
    await one.ui.settle();
    assert.deepEqual([one.toasts, one.people()], [[text], ["Alice"]]);
});

test("an open menu follows reactions, rights and pins, each also without the other", () => {
    const ui = createRuntime(), subscribed = [], subscribe = () => stub, pinned = () => stub;
    let draw, offers = "view";
    const { bindMessageMenu, openMessageMenu } = ui.load("MessageMenu.tsx", "", {
        React: {
            createElement: ui.element, cloneElement: (element, props, ...children) => ({ ...element, props: { ...element.props, ...props, children } }),
            useSyncExternalStore(watch, read) {
                subscribed.push(watch);
                return read();
            }
        },
        Menu: { MenuGroup: "group", MenuItem: "item" }, ContextMenuApi: { openContextMenu: (_event, render) => { draw = render; } },
        useModerationItems: () => null, discordText: (_hash, text) => text
    });
    bindMessageMenu("menu", actions => ui.element("menu", {}, actions.viewReactions, "Copy Text", actions.removeReactions));
    const reactions = { message: row(1), details: { subscribe, offers: () => offers, open: stub } };
    const pin = { message: row(1), actions: { subscribe: pinned, state: () => "Pin Message", choose: stub } };
    const open = actions => openMessageMenu({ preventDefault: stub, stopPropagation: stub }, actions, {});
    open({ reactions });
    const labels = () => {
        ui.render(draw, {});
        return ui.all(({ type }) => type === "item").map(({ props }) => props.label);
    };
    assert.deepEqual(labels(), ["View Reactions"]);
    assert.ok(subscribed.includes(subscribe));
    offers = "manage";
    assert.deepEqual(labels(), ["View Reactions", "Remove All Reactions"]);
    offers = undefined;
    assert.deepEqual(labels(), []);
    assert.equal(ui.text(), "Copy Text");

    offers = "manage";
    open({ pin, reactions });
    assert.deepEqual(labels(), ["View Reactions", "Remove All Reactions", "Pin Message"]);
    assert.ok(subscribed.includes(pinned));
    open({ pin });
    assert.deepEqual(labels(), ["Pin Message"]);
});

test("the message menu offers the list to everyone and the removal to moderators", () => {
    for (const [offers, expected] of [[undefined, []], ["view", ["View Reactions"]], ["manage", ["View Reactions", "Remove All Reactions"]]]) {
        const ui = createRuntime(), opened = [];
        const actions = offers && { reactions: { message: row(1), details: { subscribe: () => stub, offers: () => offers, open: (...args) => opened.push(args.slice(0, 2)) } } };
        const { useReactionItems } = ui.load("MessageMenu.tsx", "useReactionItems", {
            Menu: { MenuGroup: "group", MenuItem: "item" }, discordText: (_hash, text) => text
        });
        ui.render(() => Object.values(useReactionItems(actions?.reactions)), {});
        const items = ui.all(({ type }) => type === "item").map(({ props }) => props);
        assert.deepEqual(items.map(({ label }) => label), expected);
        for (const { action } of items) action();
        assert.deepEqual(opened, expected.map((_, index) => ["msg-1", index === 1]));
    }
});

test("a host without reactions and a member in a timeout get no removal", async () => {
    const offered = async server => {
        const ui = createRuntime();
        let given, view;
        const { Conversation } = ui.load("Conversation.tsx", "Conversation", {
            useHistory: () => ({ messages: [], authors: [], react: stub, canManage: true, changeOf: () => "1" }), Announcements: () => null, Composer: () => null,
            useReactionDetails: next => { view = next; return "details"; }, Transcript: props => { given = props.actions; return null; }
        });
        ui.render(Conversation, { room: {
            address, ids: {}, session: { visit: "visit", memberId: alice }, channel: { id: "general", name: "general", type: "text", canSend: true },
            server: { origin, id, members: [], canSend: true, memberMessageActions: { version: 1 }, memberMessageReactions: { version: 1 }, ...server }
        }, draft: { text: "" }, update: stub });
        await ui.settle();
        return [given.reactions, view.managed];
    };
    assert.deepEqual(await offered(), ["details", true]);
    assert.deepEqual(await offered({ timedOutUntil: 1 }), ["details", false]);
    assert.equal((await offered({ memberMessageReactions: undefined }))[0], undefined);
});
