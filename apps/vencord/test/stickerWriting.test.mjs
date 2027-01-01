import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { createRuntime, modules } from "./componentRuntime.mjs";
import { createDom } from "./fakeDom.mjs";
import { keepDrafts, keptDrafts } from "../plugin/draftStore.ts";

const { changeDraft, changeDraftSticker, stickerRefused } = modules["./draft"];
const sticker = (id, name, tags = "🐱", description = null) => ({ id, name, tags, description });
const cat = sticker("1", "Retro cat"), dog = sticker("2", "Dog", "🐶"), owl = sticker("3", "Catch", "owl", "An owl at night"), fox = sticker("4", "Fox", "fox", "No cát"), ant = sticker("5", "Ant");
const waiting = { state: "waiting" }, view = (list = [cat, dog, owl, fox, ant]) => ({ list, byId: new Map(list?.map(item => [item.id, item])), pictures: { use: () => () => {}, read: () => waiting } });
const bo = { id: "m_" + "b".repeat(43), name: "Bo", role: "", color: "" };
const plain = value => JSON.parse(JSON.stringify(value));

// The composer with its plain text box, which stands in for Discord's editor.
function composer({ stickers = view(), canSend = true, ...draft } = {}) {
    const dom = createDom(), sent = [];
    const ui = createRuntime({ commit: tree => dom.commit(tree), globals: { document: dom.document, requestAnimationFrame: dom.requestAnimationFrame } });
    const { Composer } = ui.load("Composer.tsx", "Composer", {
        Tooltip: ({ children }) => children[0]({}), findExportedComponentLazy: () => "i", MemberAvatar: () => null, discordText: (_hash, english) => english,
        i18n: { t: {}, intl: { formatToPlainString: () => "" } }, getIntlMessageFromHash: hash => hash, Clickable: ({ innerRef, ...props }) => ui.element("button", { ...props, ref: innerRef }),
        Popout: Object.assign(({ children, shouldShow, renderPopout }) => [children[0]({}), shouldShow && renderPopout()], { Animation: {} })
    });
    const room = { channel: { id: "general", name: "general", type: "text", canSend }, server: { name: "Retro", canSend: true, members: [bo] }, session: { memberId: bo.id, visit: "v" } };
    const shown = {
        ui, dom, sent, stickers, draft: { text: "", plain: true, ...draft }, fail: undefined, box: () => dom.body.querySelector("textarea"),
        async draw() {
            ui.render(Composer, {
                room, stickers: shown.stickers, messages: [], people: [bo], draft: shown.draft, sent() {},
                async send(next, nonce) { sent.push({ ...plain({ text: next.text, stickers: next.stickers?.map(({ id }) => id) }), nonce }); if (shown.fail) throw shown.fail; },
                update(change) { shown.draft = typeof change === "function" ? change(shown.draft) : change; }
            });
            await ui.settle();
        },
        async run(work) { work(); await ui.settle(); await shown.draw(); },
        pick: async name => {
            await shown.run(() => ui.find("Open Sticker Picker").props.onClick());
            await shown.run(() => ui.find(name).props.onClick());
        },
        enter: () => shown.run(() => {
            const target = shown.box(), event = { key: "Enter", target, nativeEvent: { isComposing: false }, stopped: false, defaultPrevented: false,
                preventDefault() { event.defaultPrevented = true; }, stopPropagation() { event.stopped = true; } };
            dom.body.querySelector(".ic-composer").props.onKeyDownCapture(event);
            if (!event.stopped) target.props.onKeyDown(event);
        }),
        preview: () => ui.all(({ props }) => props.className === "ic-sticker-draft")[0]
    };
    return shown;
}

test("a sticker alone goes out at once, and the focus is back in the text box", async () => {
    const shown = composer();
    await shown.draw();
    await shown.pick("Sticker, Retro cat");
    assert.deepEqual(shown.sent.map(({ text, stickers }) => [text, stickers]), [["", ["1"]]]);
    assert.deepEqual(plain(shown.draft), { text: "", plain: true });
    assert.equal(shown.ui.find("Sticker Picker"), undefined);
    assert.equal(shown.dom.document.activeElement === shown.box(), true);
    assert.match(shown.ui.text(), /Sticker sent\./);
});

test("beside a text the sticker waits with it, another one takes its place, and both go out together", async () => {
    const shown = composer({ text: "Look" });
    await shown.draw();
    await shown.pick("Sticker, Retro cat");
    await shown.pick("Sticker, Dog");
    assert.equal(shown.sent.length, 0);
    assert.equal(shown.dom.document.activeElement === shown.box(), true, "the writing goes on");
    assert.ok(shown.preview());
    await shown.run(() => shown.ui.find("Remove attached Dog sticker from message").props.onClick());
    assert.equal(shown.preview(), undefined);
    assert.equal(shown.draft.text, "Look");
    await shown.pick("Sticker, Dog");
    await shown.enter();
    assert.deepEqual(shown.sent.map(({ text, stickers }) => [text, stickers]), [["Look", ["2"]]]);
});

test("a lost answer keeps the sticker, and Retry sends exactly the same message", async () => {
    const shown = composer();
    shown.fail = new Error("offline");
    await shown.draw();
    await shown.pick("Sticker, Retro cat");
    assert.ok(shown.preview());
    assert.match(shown.ui.text(), /Couldn’t confirm delivery/);
    shown.fail = undefined;
    await shown.run(() => shown.ui.button("Retry").props.onClick({}));
    assert.deepEqual(shown.sent[1], shown.sent[0]);
    shown.fail = new Error("offline");
    await shown.pick("Sticker, Dog");
    shown.fail = undefined;
    await shown.enter();
    assert.equal(shown.sent[2].nonce, shown.sent[3].nonce, "Enter in an empty box sends it again");
    assert.notEqual(shown.sent[2].nonce, shown.sent[0].nonce);
});

test("slowmode keeps the sticker and the text until the wait is over", async () => {
    const shown = composer({ limited: { until: Infinity, seconds: 9 } });
    await shown.draw();
    await shown.pick("Sticker, Retro cat");
    await shown.enter();
    assert.equal(shown.sent.length, 0);
    assert.deepEqual(plain(shown.draft.stickers), [{ id: "1", name: "Retro cat" }]);
});

test("a deleted sticker and a refused right have their own words, and nothing typed is lost", async () => {
    const gone = new Error("Error invoking remote method: Unexpected HTTP status 422"), refused = new Error("Unexpected HTTP status 403");
    assert.ok(stickerRefused(gone) && !stickerRefused(refused) && !stickerRefused(new Error("offline")));
    const shown = composer({ text: "Look", stickers: view([cat, dog]), failedNonce: undefined });
    await shown.draw();
    await shown.pick("Sticker, Dog");
    shown.fail = gone;
    await shown.enter();
    assert.match(shown.ui.text(), /its sticker was deleted\. Remove it or choose another one/);
    assert.equal(shown.ui.button("Retry"), undefined);
    assert.deepEqual([shown.draft.text, plain(shown.draft.stickers)], ["Look", [{ id: "2", name: "Dog" }]]);
    shown.fail = refused;
    await shown.pick("Sticker, Retro cat");
    await shown.enter();
    assert.match(shown.ui.text(), /wasn’t sent\. The community refused it/);
    assert.equal(shown.draft.text, "Look");
});

test("a sticker that was deleted after a lost answer has its own words too", async () => {
    const shown = composer();
    shown.fail = new Error("offline");
    await shown.draw();
    await shown.pick("Sticker, Dog");
    shown.fail = new Error("Unexpected HTTP status 422");
    assert.ok(stickerRefused(shown.fail));
    await shown.run(() => shown.ui.button("Retry").props.onClick({}));
    assert.match(shown.ui.text(), /its sticker was deleted/);
});

test("a refused file keeps its own reason beside a sticker, and Retry stays", async () => {
    const { uploadDraftAttachments } = modules["./draft"], gone = new Error("Unexpected HTTP status 422");
    await assert.rejects(uploadDraftAttachments([{}], new WeakMap(), () => true, async () => { throw gone; }));
    assert.equal(stickerRefused(gone), false);
    const shown = composer({ text: "Look", stickers: view([cat]) });
    await shown.draw();
    await shown.pick("Sticker, Retro cat");
    shown.fail = gone;
    await shown.enter();
    assert.match(shown.ui.text(), /A file couldn’t be uploaded/);
    assert.ok(shown.ui.button("Retry"));
});

test("without the capability or the right there is no button, and a kept sticker says why nothing is sent", async () => {
    const older = composer({ text: "Look", draftSticker: true });
    older.stickers = undefined;
    older.draft.stickers = [{ id: "1", name: "Retro cat" }];
    await older.draw();
    assert.equal(older.ui.find("Open Sticker Picker"), undefined);
    assert.match(older.ui.text(), /:Retro cat:.*can’t send stickers in this channel/);
    await older.enter();
    assert.equal(older.sent.length, 0);
    const reader = composer({ canSend: false });
    await reader.draw();
    assert.equal(reader.ui.find("Open Sticker Picker"), undefined);
});

test("the search finds names first, then the related emoji and the description", async () => {
    const { findStickers } = createRuntime().load("StickerPicker.tsx", "findStickers", {});
    const names = query => plain(findStickers(query, view().list).map(({ name }) => name));
    assert.deepEqual(names("CAT"), ["Catch", "Retro cat", "Fox"]);
    assert.deepEqual(names("🐶"), ["Dog"]);
    assert.deepEqual(names(" "), ["Retro cat", "Dog", "Catch", "Fox", "Ant"]);
    assert.deepEqual(names("zebra"), []);
});

test("the picker is used with the keyboard alone: search, arrows, Enter and Escape", async () => {
    const shown = composer({ text: "Hi" }), { ui } = shown;
    await shown.draw();
    await shown.run(() => ui.find("Open Sticker Picker").props.onClick());
    const field = () => ui.find("Search for a sticker"), key = (name, more) => ({ key: name, nativeEvent: { isComposing: false }, preventDefault() {}, stopPropagation() {}, ...more });
    const stops = () => ui.all(({ type, props }) => type === "button" && /^Sticker, /.test(props["aria-label"] ?? "") && props.tabIndex === 0).map(({ props }) => props["aria-label"]);
    assert.equal(shown.dom.document.activeElement.getAttribute("aria-label"), "Search for a sticker");
    await shown.run(() => field().props.onKeyDown(key("Enter")));
    assert.equal(shown.draft.stickers, undefined, "nothing was searched for, so Enter chooses nothing");
    const press = name => shown.run(() => ui.all(({ props }) => props.className === "ic-sticker-grid")[0].props.onKeyDown(key(name)));
    await shown.run(() => field().props.onKeyDown(key("ArrowDown")));
    await press("ArrowRight");
    assert.deepEqual(stops(), ["Sticker, Dog"]);
    await press("End");
    await press("ArrowDown");
    assert.deepEqual(stops(), ["Sticker, Ant"], "a key at the end does not count");
    await press("ArrowUp");
    await press("ArrowUp");
    assert.equal(shown.dom.document.activeElement.getAttribute("aria-label"), "Search for a sticker");
    await shown.run(() => field().props.onChange({ currentTarget: { value: "zebra" } }));
    assert.match(ui.text(), /No stickers match your search/);
    await shown.run(() => field().props.onChange({ currentTarget: { value: "dog" } }));
    assert.match(ui.text(), /1 sticker found/);
    await shown.run(() => field().props.onKeyDown(key("Enter")));
    assert.deepEqual(plain(shown.draft.stickers), [{ id: "2", name: "Dog" }]);
    await shown.run(() => ui.find("Open Sticker Picker").props.onClick());
    await shown.run(() => ui.find("Sticker Picker").props.onKeyDown(key("Escape")));
    assert.equal(ui.find("Sticker Picker"), undefined);
});

test("the sticker that has the focus has a visible ring", () => {
    const css = readFileSync(new URL("../plugin/community.css", import.meta.url), "utf8");
    assert.match(css, /\.ic-sticker-grid button:focus-visible \{\s*outline: 2px solid/);
});

test("an empty, a loading and a failed list say so", async () => {
    for (const [stickers, said] of [[view([]), /no stickers yet/], [{ ...view(), list: undefined, byId: new Map() }, /Loading stickers/], [{ ...view(), list: undefined, byId: new Map(), failed: true }, /Couldn’t load the stickers/]]) {
        const shown = composer({ stickers });
        await shown.draw();
        await shown.run(() => shown.ui.find("Open Sticker Picker").props.onClick());
        assert.match(shown.ui.text(), said);
    }
});

test("the draft keeps its sticker while the text changes, and another sticker is another message", () => {
    const draft = { text: "a", failedNonce: "n", refused: true, unsent: "sticker", stickers: [{ id: "1", name: "Cat" }] };
    assert.deepEqual(changeDraft(draft, "b").stickers, draft.stickers);
    assert.equal(changeDraft(draft, "b").failedNonce, undefined);
    assert.deepEqual(changeDraftSticker(draft, dog), { text: "a", stickers: [{ id: "2", name: "Dog" }] });
    assert.deepEqual(changeDraftSticker(draft), { text: "a" });
    const sending = { ...draft, sending: { nonce: "n" } };
    assert.equal(changeDraftSticker(sending, dog), sending);
    const place = { accountId: "1", address: "a", origin: "o", id: "i" };
    keepDrafts(place, new Map([["general:", { text: "", stickers: draft.stickers, failedNonce: "n" }]]));
    assert.deepEqual(keptDrafts(place).get("general:"), { text: "", stickers: draft.stickers, failedNonce: "n" });
    assert.equal(keptDrafts({ ...place, accountId: "2" }).size, 0, "another account sees nothing of it");
});

test("the post names the stickers, sends no text of spaces only, and a refused sticker reads the directory again", async () => {
    const ui = createRuntime(), calls = [];
    let history, answer, refreshed = 0;
    const { useHistory } = ui.load("history.ts", "useHistory", { api: {
        history: async () => ({ messages: [], authors: [], nextCursor: null, changes: { latest: "0", updated: [], deleted: [], reset: false, canManage: false } }),
        send: async (...args) => { calls.push(args.slice(4)); return answer(); }
    } });
    const props = { address: "a", session: { visit: "v", memberId: bo.id, check() {} }, channel: { id: "general", type: "text" }, revoked() {}, refreshDirectory: { current() { refreshed++; } }, beginDelete: () => () => {},
        server: { origin: "o", id: "i", members: [bo], memberMessageActions: { version: 1 }, memberMentions: { version: 1 } } };
    ui.render(() => { history = useHistory(props); return null; }, {});
    await ui.settle();
    answer = () => ({ id: "msg-1", authorId: bo.id, content: "", createdAt: "2026-12-01T12:00:00.000Z" });
    await history.send({ text: " \n", stickers: [{ id: "1", name: "Cat" }] }, "n");
    await history.send({ text: "Hi" }, "n");
    assert.deepEqual(plain(calls.map(args => args.map(value => value ?? null))), [["", "n", null, null, "v", null, null, ["1"]], ["Hi", "n", null, null, "v"]]);
    answer = () => { throw new Error("Unexpected HTTP status 422"); };
    const before = refreshed;
    await assert.rejects(history.send({ text: "", stickers: [{ id: "1", name: "Cat" }] }, "n"));
    assert.equal(refreshed, before + 1);
});
