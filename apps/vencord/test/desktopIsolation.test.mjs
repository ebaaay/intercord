import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import * as directory from "../plugin/directoryRefresh.ts";
import * as drafts from "../plugin/draft.ts";
import * as history from "../plugin/historySync.ts";
import { createViewIds } from "../plugin/viewIds.ts";
import { createLoader } from "./pluginLoader.mjs";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { createChat, canAttach, canPost } = await import("../plugin/chat.ts");
hooks.deregister();

const channel = { id: "general", discordId: "9007199254740993", name: "general", type: "text", category: "Games", topic: "" };
const guest = { id: "guest", discordId: "10", name: "Lab guest", role: "Guest", color: "#123456" };
const parent = {
    id: "9007199254740995", intercord_id: "parent", channel_id: channel.discordId,
    author: { id: guest.discordId, username: guest.id, global_name: guest.name, discriminator: "0", avatar: null },
    flags: 0, mentions: [], mention_roles: [], attachments: [], embeds: [], mention_everyone: false,
    timestamp: "2026-01-01T00:00:00Z", edited_timestamp: null, content: "First page", type: 0
};
const path = "/api/v10/channels/" + channel.discordId + "/messages";

// Both synthetic operators reuse every ID. Local accounts select views; neither
// authenticates a member. The real chat adapter still expects a Lab guest ack.
function fixture() {
    const pages = [], writes = [], watches = [], stopped = [];
    const api = createChat(() => ({
        canSend: true,
        async request(host, route, limit, write) {
            if (route === "/.well-known/communities") {
                return { version: 1, origin: "https://" + host, default: "games", communities: { games: "retro" } };
            }
            if (route === "/v1/communities/retro") {
                return { id: "retro", name: "Games", messageActions: { version: 1 }, liveDelivery: { version: 1 } };
            }
            if (route === "/v1/communities/retro/channels") return { channels: [channel], members: [guest] };
            const response = Promise.withResolvers();
            (write ? writes : pages).push({ host, route, write, ...response });
            return response.promise;
        }
    }));
    // With a visit the directory also names the member, as the native bridge does.
    const community = api.community;
    api.community = async (address, visit) => ({ ...await community(address), ...visit && { memberId: guest.id } });
    const live = {
        watch(key, ...scope) {
            const notice = Promise.withResolvers();
            watches.push({ key, ...api.liveTarget(...scope), ...notice });
            return notice.promise;
        },
        nextUpdate: () => new Promise(() => {}),
        async unwatch(key) { stopped.push(key); }
    };

    // Like conversationMenu.test.mjs, stop at the props sent to the host.
    // Keep hooks per component, commit effects and run their real cleanup on
    // key changes. No filtering of delayed responses or writes in this shim.
    let state, cursor;
    const effects = [];
    const stub = () => {};
    const slot = () => state[cursor++] ??= {};
    function useEffect(setup, deps) {
        const cell = slot();
        if (deps && cell.deps && deps.every((value, i) => Object.is(value, cell.deps[i]))) return;
        cell.deps = deps;
        effects.push(() => {
            cell.cleanup?.();
            cell.cleanup = setup();
        });
    }
    const host = {
        ...directory, ...drafts, ...history, canAttach, canPost, createViewIds, api, live,
        findByCodeLazy: () => stub, findCssClassesLazy: () => ({}), findByPropsLazy: stub, findStoreLazy: () => ({}), getUserSettingLazy: () => ({}),
        findExportedComponentLazy: stub, findComponentByCodeLazy: stub, classes: stub,
        ReplyBar: "reply", useChannelRecord: stub, useReadState: () => ({}), ReactDOM: { createPortal: stub },
        trackLastChannel(key, load) { load(); return { stop: stub }; },
        React: { useSyncExternalStore: (_subscribe, read) => read() },
        useEffect, useLayoutEffect: useEffect,
        useRef(initial) { return slot().ref ??= { current: initial }; },
        useMemo(make, deps) {
            const cell = slot();
            if (!cell.deps || deps.some((value, i) => !Object.is(value, cell.deps[i]))) cell.value = make();
            cell.deps = deps;
            return cell.value;
        },
        useState(initial) {
            const cell = slot();
            if (!("value" in cell)) cell.value = typeof initial === "function" ? initial() : initial;
            return [cell.value, next => { cell.value = typeof next === "function" ? next(cell.value) : next; }];
        }
    };
    const React = { createElement: (type, props, ...children) => ({ ...props, type, children }) };
    const globals = {
        React, crypto, window: { innerWidth: 1200, document: {}, addEventListener: stub, removeEventListener: stub },
        document: { addEventListener: stub, removeEventListener: stub, getElementById: stub },
        performance, setTimeout: stub, clearTimeout: stub, setInterval: stub, clearInterval: stub
    };
    const { Community } = createLoader({ host, globals })("Community.tsx");
    function draw(element, slots) {
        state = slots;
        cursor = 0;
        const result = element.type(element);
        for (const effect of effects.splice(0)) effect();
        return result;
    }
    function find(element, prop) {
        if (!element?.children) return;
        if (prop in element) return element;
        for (const child of element.children) {
            const match = find(child, prop);
            if (match) return match;
        }
    }
    function desktop() {
        const reads = new Map();
        let root;
        const session = [], channel = [], conversation = [], composer = [];
        function unmount(...components) {
            for (const slots of components) for (const cell of slots.splice(0)) cell.cleanup?.();
        }
        function view() {
            const room = find(draw(root, session), "room");
            if (!room) return unmount(composer, conversation, channel);
            // The channel, which a thread could cover, and the conversation in it.
            const { chat } = draw(draw(room, channel), conversation);
            const transcript = find(chat, "messages");
            const form = find(chat, "draft");
            const footer = draw(form, composer);
            const editor = find(footer, "submit");
            const retry = footer.children.find(child => child?.role === "alert")?.children.find(child => child?.onClick);
            return { ...editor, retry: retry?.onClick, messages: transcript?.messages, reply: transcript?.actions?.reply, ids: room.room.ids };
        }
        async function open(accountId, address = "one.example", member) {
            const next = Community({ accountId, address, reads, session: member });
            if (root && next.key !== root.key) unmount(composer, conversation, channel, session);
            root = next;
            assert.equal(view(), undefined, "new scope must start without a conversation");
            await settle(); // Resolve discovery and directory before mounting Conversation.
            const current = view();
            await settle(); // Leave the resulting history request and watch pending.
            return current;
        }
        return { open, view, close: () => unmount(composer, conversation, channel, session) };
    }
    return { desktop, pages, writes, watches, stopped };
}

test("a local account or pin change retires the old history and live subscription even when all IDs match", async () => {
    for (const [account, address] of [["202", "one.example"], ["101", "two.example"]]) {
        const { desktop, pages, writes, watches, stopped } = fixture();
        const { open, view } = desktop();
        const first = await open("101");
        assert.equal(first.messages, undefined);
        const second = await open(account, address);
        assert.notEqual(first.ids.message("general", "parent"), second.ids.message("general", "parent"));
        assert.deepEqual(pages.map(p => [p.host, p.route]), [["one.example", path + "?limit=50"], [address, path + "?limit=50"]]);
        assert.deepEqual(watches.map(w => w.host), ["one.example", address]);
        assert.notEqual(watches[0].key, watches[1].key);
        assert.deepEqual(stopped, [watches[0].key]);
        pages[1].resolve([{ ...parent, content: "Current page" }]);
        await settle();
        const current = view().messages;
        assert.equal(current[0].content, "Current page");
        view().reply(current[0]);
        view().change("Current draft");
        pages[0].resolve([parent]);
        watches[0].resolve("revoked");
        await settle();
        const latest = view();
        assert.equal(latest.messages, current);
        assert.equal(latest.draft.reply, current[0]);
        assert.equal(latest.draft.text, "Current draft");
        assert.deepEqual(stopped, [watches[0].key]);
        assert.equal(pages.length, 2);
        assert.equal(writes.length, 0);
    }
});

test("late reply results and retained controls cannot write or settle a new account or pin's draft", async () => {
    for (const [account, address, replay] of [["202", "one.example", false], ["202", "one.example", true], ["101", "two.example", true]]) {
        for (const lost of [true, false]) {
            const { desktop, pages, writes } = fixture();
            const { open, view } = desktop();
            await open("101");
            pages[0].resolve([parent]);
            await settle();
            const old = view();
            old.reply(old.messages[0]);
            view().change("Reply A");
            let retained = view().submit;
            let pending = retained();
            await settle();
            if (replay) {
                writes[0].reject(new Error("offline"));
                assert.equal(await pending, false);
                retained = view().retry;
                pending = retained();
                await settle();
                assert.deepEqual(writes[1].write, writes[0].write);
            }
            const attempt = writes.at(-1);
            const reference = { channel_id: channel.discordId, message_id: parent.id };
            assert.deepEqual(attempt.write.body.message_reference, reference);

            const fresh = await open(account, address);
            assert.equal(fresh.draft.text, "");
            assert.equal(fresh.draft.reply, undefined);
            assert.equal(fresh.retry, undefined);
            pages[1].resolve([{ ...parent, content: "Page B" }]);
            await settle();
            view().change("Post B");
            old.reply(old.messages[0]);
            assert.equal(view().draft.reply, undefined);
            const current = view().submit();
            await settle();
            const sending = view().draft;
            const post = writes.at(-1);
            assert.equal(sending.sending.nonce, post.write.body.nonce);
            assert.notEqual(sending.sending.nonce, attempt.write.body.nonce);
            assert.equal(post.write.body.message_reference, undefined);
            if (lost) attempt.reject(new Error("offline"));
            else attempt.resolve({
                ...parent, id: "9007199254740996", intercord_id: "reply", type: 19, content: "Reply A",
                message_reference: { ...reference, intercord_id: "parent" }
            });
            assert.equal(await pending, !lost);
            const denied = retained();
            await settle();
            assert.deepEqual(writes.map(r => [r.host, r.route, r.write.body.content]), [
                ...Array(replay ? 2 : 1).fill(["one.example", path, "Reply A"]), [address, path, "Post B"]
            ]);
            assert.equal(await denied, false);
            assert.equal(view().draft, sending);
            assert.equal(view().retry, undefined);
            assert.deepEqual(Array.from(view().messages, m => m.content), ["Page B"]);
            post.resolve({ ...parent, id: "9007199254740997", intercord_id: "post", content: "Post B" });
            assert.equal(await current, true);
            assert.equal(view().draft.text, "");
            assert.deepEqual(Array.from(view().messages, m => m.content), ["Page B", "Post B"]);
            assert.equal(pages.length, 2);
        }
    }
});

test("revoking only one synthetic live view stops its actions while the other view can still post and refresh", async () => {
    const { desktop, pages, writes, watches, stopped } = fixture();
    const a = desktop(), b = desktop();
    await Promise.all([a.open("101"), b.open("202")]);
    for (const page of pages) page.resolve([parent]);
    await settle();
    a.view().change("Unsent A");
    const retained = a.view().submit;
    b.view().change("Post B");
    watches[0].resolve("revoked");
    await settle();
    assert.equal(a.view(), undefined);
    const denied = retained();
    await settle();
    assert.equal(writes.length, 0);
    assert.equal(await denied, false);
    assert.deepEqual(stopped, [watches[0].key]);
    assert.equal(b.view().draft.text, "Post B");
    const sent = b.view().submit();
    await settle();
    assert.deepEqual(writes.map(r => r.write.body.content), ["Post B"]);
    const ack = { ...parent, id: "9007199254740997", intercord_id: "post", content: "Post B" };
    writes[0].resolve(ack);
    assert.equal(await sent, true);
    watches[1].resolve("refresh");
    await settle();
    assert.equal(pages.length, 3);
    pages[2].resolve([{ ...ack, content: "Edited B" }, parent]);
    await settle();
    assert.deepEqual(Array.from(b.view().messages, m => m.content), ["First page", "Edited B"]);
    assert.equal(a.view(), undefined);
    assert.deepEqual(stopped, [watches[0].key]);
});

test("unsent text comes back after an ended session or a closed view, only for the same account and community", async () => {
    const { desktop } = fixture();
    const text = async (account, address, member, change) => {
        const { open, view, close } = desktop();
        const room = await open(account, address, member);
        const before = room.draft.text;
        if (change !== undefined) view().change(change);
        view();
        close();
        return before;
    };
    let visits = 0;
    // The view reads only these from a member session here.
    const member = address => ({
        visit: "visit-" + ++visits, domain: address, origin: "https://" + address, id: "retro", memberId: guest.id,
        check() {}, renamed() {}, disconnect: assert.fail, ownership: async () => undefined, ownerChannels: async () => undefined
    });
    assert.equal(await text("101", "one.example", member("one.example"), "Not sent yet"), "");
    assert.equal(await text("101", "one.example", member("one.example")), "Not sent yet");
    assert.equal(await text("202", "one.example", member("one.example")), "");
    assert.equal(await text("101", "two.example", member("two.example")), "");
    assert.equal(await text("101", "one.example", member("one.example"), ""), "Not sent yet");
    assert.equal(await text("101", "one.example", member("one.example")), "");
    // Without a member session nothing is kept.
    assert.equal(await text("101", "one.example", undefined, "As a guest"), "");
    assert.equal(await text("101", "one.example"), "");
});
