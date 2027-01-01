import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createRuntime } from "./componentRuntime.mjs";

const hooks = registerHooks({ resolve: (name, context, next) => next(/^\.\/\w+$/.test(name) ? name + ".ts" : name, context) });
const { createEmojiList } = await import("../plugin/emojiList.ts");
const { spoken } = await import("../plugin/announce.ts");
const { pictureSource } = await import("../plugin/expressionPictures.ts");
const { messageText } = await import("../plugin/mentions.ts");
hooks.deregister();

const settle = async () => { for (let i = 0; i < 5; i++) await setImmediate(); };
const cat = { id: "1", name: "Retro cat", tags: "🐱", description: "A cat that waves" }, dog = { id: "2", name: "Dog", tags: "🐶", description: null };
const src = "data:image/png;base64,AAAA";

// What a component made, as plain values of this realm.
const plain = value => JSON.parse(JSON.stringify(value));

function show(states, { list, ...more } = { list: [cat, dog] }) {
    const loads = [], failed = [], ui = createRuntime();
    const view = { list, byId: new Map(list?.map(sticker => [sticker.id, sticker])), ...more, pictures: {
        use(name) { loads.push(name.sticker); return () => {}; }, read: ({ sticker }) => states[sticker], broken: name => failed.push(name.sticker)
    } };
    const { MessageStickers } = ui.load("Stickers.tsx", "", {
        discordText: (_hash, english) => english, Tooltip: ({ text, children }) => ui.element("b", { title: text }, children[0]({}))
    });
    return { ui, loads, failed, draw: stickers => {
        ui.render(MessageStickers, { id: "ic-stickers-1", stickers, view });
        return ui.all(({ type, props }) => type === "img" || props.role === "img" || props.className === "ic-sticker-name");
    } };
}

test("a sticker has Discord's size, its name as a tooltip and its description for a screen reader", () => {
    const { ui, draw, failed } = show({ 1: { state: "ready", src }, 2: { state: "ready", src } });
    const [first, second] = draw([{ id: "1", name: "Old name" }, { id: "2", name: "Dog" }]);
    assert.deepEqual([first.props.src, first.props.alt, second.props.alt], [src, "Sticker, Retro cat, A cat that waves", "Sticker, Dog"]);
    assert.deepEqual(ui.all(({ type }) => type === "b").map(({ props }) => props.title), ["Retro cat", "Dog"], "as they are called now");
    assert.deepEqual(plain(ui.all(({ props }) => props.className === "ic-sticker").map(({ props }) => props.style)), Array(2).fill({ width: 160, height: 160 }));
    first.props.onError();
    assert.deepEqual(failed, ["1"]);
});

test("a sticker keeps its place while it loads, and its name stands in for a picture that is gone", () => {
    const { ui, draw } = show({ 1: { state: "waiting" }, 2: { state: "failed" } });
    const [waiting, lost] = draw([{ id: "1", name: "Retro cat" }, { id: "2", name: "Dog" }]);
    assert.deepEqual([waiting.props.role, waiting.props["aria-label"], waiting.props.style.height], ["img", "Sticker, Retro cat, A cat that waves", 160]);
    assert.equal(ui.text(lost), ":Dog:");
});

test("a deleted sticker is the name from the message, and its ID is never asked for", () => {
    const { ui, draw, loads } = show({ 77: { state: "ready", src } });
    draw([{ id: "77", name: "Old cat" }]);
    assert.deepEqual([ui.text(), loads, ui.all(({ type }) => type === "img").length], [":Old cat:", [], 0]);
});

test("before the list is here a sticker has its place, and a list that does not come leaves the names", () => {
    const waiting = show({}, {}), failed = show({}, { failed: true });
    assert.equal(waiting.draw([{ id: "1", name: "Cat" }])[0].props["aria-label"], "Sticker, Cat");
    failed.draw([{ id: "1", name: "Cat" }]);
    assert.equal(failed.ui.text(), ":Cat:");
    assert.deepEqual([waiting.loads, failed.loads], [[], []]);
});

const listed = (...stickers) => ({ state: "stickers", stickers });
function host(answer, { emoji = false, picture = async () => undefined } = {}) {
    const asked = [], views = [];
    const list = createEmojiList({
        expressions: async action => { asked.push(action.action); return action.action === "list" ? { state: "list", emojis: [] } : answer(action); }, expressionPicture: picture
    }, "9", emoji, true);
    list.stickers.subscribe(view => views.push(view));
    return { asked, views, list };
}

test("the list of stickers is read with each notice and after an own change, and the same one draws nothing again", async () => {
    let now = [cat];
    const { asked, views, list } = host(({ action }) => action === "stickers" ? listed(...now.map(sticker => ({ ...sticker }))) : { state: "unclear" }, { emoji: true });
    await list.refresh();
    await settle();
    await list.refresh();
    await settle();
    assert.deepEqual([asked.filter(action => action === "stickers").length, asked.filter(action => action === "list").length, views.length], [2, 2, 1]);
    now = [cat, dog];
    asked.length = 0;
    assert.deepEqual(await list.change({ action: "addSticker", words: dog, data: "AAAA" }), { state: "unclear" });
    assert.deepEqual(asked, ["addSticker", "stickers"], "the emoji are not read for it");
    assert.equal(views[1].byId.get("2").name, "Dog", "the unclear change had been made");
    asked.length = 0;
    await list.change({ action: "banner", picture: null });
    assert.deepEqual(asked, ["banner"]);
});

test("a missing picture of a sticker reads only the stickers again, and a missing banner reads none", async () => {
    const { asked, list } = host(() => listed(cat), { emoji: true, picture: async () => "missing" }), { pictures } = list.view();
    pictures.use({ sticker: "1" }, () => {});
    await settle();
    assert.deepEqual(asked, ["stickers"]);
    pictures.use({ banner: "a".repeat(32) }, () => {});
    await settle();
    assert.deepEqual(asked, ["stickers"]);
});

test("a list that does not come says so once, and after the end nothing is shown or asked", async () => {
    const { asked, views, list } = host(() => ({ state: "unclear" }));
    await list.stickers.refresh();
    await list.stickers.refresh();
    assert.deepEqual(views.map(({ list, failed }) => [list, failed]), [[undefined, true]]);
    const late = host(() => listed(cat)), reading = late.list.stickers.refresh();
    late.list.stop();
    await reading;
    assert.deepEqual([late.views.length, late.list.stickers.view().list], [0, undefined]);
    assert.deepEqual(await late.list.change({ action: "deleteSticker", id: "1" }), { state: "unauthorized" });
    assert.equal(late.asked.length, 1);
    list.stop();
    assert.equal(asked.length, 2);
});

test("places without pictures name the stickers", () => {
    const names = { members: new Map(), roles: new Map() }, sent = [{ id: "1", name: "Retro cat" }, { id: "2", name: "Dog" }];
    assert.equal(messageText({ content: "", stickers: sent }, names), ":Retro cat: :Dog:");
    assert.equal(messageText({ content: "Look", stickers: sent }, names), "Look");
    assert.equal(spoken({ content: "", stickers: sent }), "sticker Retro cat, sticker Dog");
    assert.equal(spoken({ content: "Look", stickers: [sent[1]] }), "Look, sticker Dog");
});

test("the page takes a picture as large as the host may keep, and no larger one", () => {
    const most = 4 * Math.ceil(512 * 1024 / 3);
    assert.ok(pictureSource({ type: "image/png", data: "A".repeat(most) }));
    assert.equal(pictureSource({ type: "image/png", data: "A".repeat(most + 4) }), undefined);
});

test("a notice about a sticker alone says so", () => {
    const { noticeText } = createRuntime().load("mentionNotice.tsx", "noticeText", { discordText: (_hash, english) => english });
    const names = { members: new Map(), roles: new Map() }, stickers = [{ id: "1", name: "Retro cat" }];
    assert.equal(noticeText({ content: "", stickers }, names), "Sent a sticker: Retro cat");
    assert.equal(noticeText({ content: "Look", stickers }, names), "Look");
});

const message = { id: "msg-1", authorId: "m_a", content: "", createdAt: "2026-12-01T12:00:00.000Z", stickers: [{ id: "1", name: "Retro cat" }] };
const view = { list: [cat], byId: new Map([["1", cat]]), pictures: { use: () => () => {}, read: () => ready } }, ready = { state: "ready", src };
const words = { discordText: (_hash, english) => english, Tooltip: ({ children }) => children[0]({}) };

test("a quote of a sticker without a text lets Discord say so, and only the quote has Discord's field", () => {
    const records = [], ui = createRuntime();
    const { DiscordMessage } = ui.load("DiscordMessage.tsx", "DiscordMessage", {
        ...words, ChatMessage: ({ message, intercord }) => { records.push(["row", message]); return [intercord.reply, intercord.buttons]; },
        getUserSettingLazy: () => ({ useSetting: () => false }), findByPropsLazy: () => ({ LOADED: 0, DELETED: 1 }), findByCodeLazy: () => record => record,
        findComponentByCodeLazy: code => code === "isReplyAuthorBlocked:" ? props => { records.push(["quote", props.referencedMessage.message, props.content]); return null; } : () => null,
        IconUtils: { getDefaultAvatarURL: () => "avatar" }, getIntlMessage: name => name
    });
    const names = { members: new Map(), roles: new Map() }, ids = { message: (_channel, id) => id, member: id => id };
    ui.render(DiscordMessage, { ids, names, stickers: view, channel: { id: "1" }, message: { ...message, id: "msg-2", replyTo: "msg-1" }, parent: message, groupId: "msg-2", find() {} });
    const [, quote, content] = records.find(([kind]) => kind === "quote"), [, row] = records.find(([kind]) => kind === "row");
    assert.deepEqual(plain([content, quote.sticker_items]), ["", [{ id: "1", name: "Retro cat", format_type: 1 }]]);
    assert.deepEqual([row.content, "sticker_items" in row], ["", false], "Discord would load the picture of the row");
});

test("only the text of a message with a sticker may be taken away", () => {
    for (const [shown, free] of [[{ ...message, content: "Look" }, true], [{ ...message, content: "Look", stickers: undefined }, false]]) {
        const ui = createRuntime(), saved = [];
        const { InlineEdit } = ui.load("DiscordMessage.tsx", "InlineEdit", { ...words, getIntlMessage: name => name, TextArea: "textarea", escapeFirst: () => () => {} });
        ui.render(InlineEdit, { message: shown, save: async (_message, text) => { saved.push(text); }, close() {} });
        ui.all(({ type }) => type === "textarea")[0].props.onChange("");
        ui.render(InlineEdit, { message: shown, save: async (_message, text) => { saved.push(text); }, close() {} });
        ui.button("SAVE").props.onClick();
        assert.deepEqual(saved, free ? [""] : []);
    }
});

const person = { id: "m_a", name: "Ann", role: "", color: "" };
const room = {
    address: "a", session: { visit: "v" }, channel: { id: "general", name: "general" }, names: { members: new Map(), roles: new Map() }, stickers: view,
    server: { origin: "https://intercord.test", id: "retro", members: [person], channels: [{ id: "general", name: "general", type: "text" }], memberSearch: { version: 1 }, memberMessageStickers: { version: 1 } }
};
const alts = ui => ui.all(({ type }) => type === "img").map(({ props }) => props.alt);

test("pins and search results show the stickers, and a search asks for them only where the host has them", async () => {
    const pins = createRuntime();
    const { PinList } = pins.load("PinsPopout.tsx", "PinList", { ...words, MemberAvatar: () => null, memberPins: { pins: async () => ({ pins: [{ message }] }) } });
    pins.render(PinList, { room, visit: "v", allowed: false, reading: {}, position: { pages: 1, scroll: 0 }, close() {} });
    await pins.settle();
    assert.deepEqual(alts(pins), ["Sticker, Retro cat, A cat that waves"]);

    for (const [server, asked] of [[room.server, { content: "cat", with: ["stickers"] }], [{ ...room.server, memberMessageStickers: undefined }, { content: "cat" }]]) {
        const ui = createRuntime({ globals: { performance: { now: () => 0 } } }), calls = [];
        let model;
        const { useMemberSearch } = ui.load("SearchPanel.tsx", "useMemberSearch", {
            ...words, memberSearch: async (_visit, fields) => { calls.push({ ...fields }); return { messages: asked.with ? [{ ...message, channel: "general" }] : [], next: null }; }, ScrollerAuto: "aside"
        });
        ui.render(() => (model = useMemberSearch({ ...room, server }, [])).panel);
        model.submit({ content: "cat" });
        await ui.settle();
        assert.deepEqual(plain(calls), [asked]);
        assert.equal(alts(ui).length, asked.with ? 1 : 0);
    }
});

test("only a sticker with nothing else in its message closes the empty line above it", () => {
    const ui = createRuntime(), rows = [];
    const { Transcript } = ui.load("Transcript.tsx", "Transcript", { DiscordMessage: () => null, MessageStickers: props => { rows.push(props.alone); return null; }, MessageAttachments: () => null, AccessibilityStore: {} });
    const more = [{}, { content: "Look" }, { editedAt: "2026-12-01T12:05:00.000Z" }, { attachments: [{ id: "att" }] }];
    ui.render(Transcript, { ids: { message: (_channel, id) => id }, record: { id: "1" }, channel: { id: "general", name: "general" }, people: [person], filter: "", stickers: view, actions: {}, find() {}, markRead() {},
        messages: more.map((change, n) => ({ ...message, id: "msg-" + (n + 1), ...change })) });
    assert.deepEqual(rows, [true, false, false, false]);
});
