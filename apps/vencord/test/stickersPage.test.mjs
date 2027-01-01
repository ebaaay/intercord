import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

const me = "m_" + "a".repeat(43), other = "m_" + "b".repeat(43);
const mine = { id: "11", name: "ann.reef" }, theirs = { id: "12", name: "tide" };
const row = (id, name, user, more) => ({ id, name, tags: "cat", description: null, ...user && { user }, ...more });
const png = Uint8Array.from(Buffer.from("89504e470d0a1a0a0000000049484452", "hex"));
const file = (name, { type = "image/png", bytes = png, size = 1000, sides = [640, 320] } = {}) => ({ name, type, size, sides, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) });
const plain = value => JSON.parse(JSON.stringify(value));

// The real settings window, list and dialog. `answer` says what the host does with a change.
async function open(stickers, { can = { createExpressions: true, manageExpressions: true }, change = true, answer = () => ({ state: "saved" }) } = {}) {
    const calls = [], drawn = [], dialogs = new Map();
    let list = stickers, nextKey = 0;
    const ui = createRuntime({
        globals: {
            Image: class { set src({ sides }) { [this.naturalWidth, this.naturalHeight] = sides; void Promise.resolve().then(sides[0] ? this.onload : this.onerror); } },
            URL: { createObjectURL: value => value, revokeObjectURL() {} }, document: { activeElement: null }, btoa, Uint8Array, DataView, String,
            createImageBitmap: async ({ sides: [width, height] }) => ({ width, height, close() {} }),
            OffscreenCanvas: class {
                constructor(...size) { drawn.push(size); }
                getContext() { return { drawImage() {} }; }
                async convertToBlob({ type }) { return { type, size: 3, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }; }
            }
        },
        commit(_tree, all) { for (const { props } of all(({ props }) => props.ref && !props.ref.current)) props.ref.current = { focus() {}, click() {} }; }
    });
    const { createSettingsSource, SettingsScreen } = ui.load("SettingsScreen.tsx", "", {
        discordText: (_hash, english) => english, TextInput: "input", findByPropsLazy: () => ({ convertNameToSurrogate: name => name === "cat" ? "🐱" : "", convertSurrogateToName: emoji => emoji === "🐶" ? "dog" : "" }),
        ReactionPicker: ({ choose, close }) => ui.element("button", { onClick() { choose("🐶"); close(); } }, "pick a dog"),
        openModal(render, { onCloseCallback } = {}) { const key = String(nextKey++); dialogs.set(key, { render, gone: onCloseCallback }); return key; },
        closeModal(key) { const dialog = dialogs.get(key); dialogs.delete(key); dialog?.gone?.(); },
        Modal: ({ title, actions, notice, children }) => ui.element("section", { "aria-label": title }, notice?.message, children, ...actions?.map(({ text, onClick, disabled }) => ui.element("button", { onClick, disabled }, text)) ?? [])
    });
    const { createEmojiList } = ui.load("emojiList.ts", "", {});
    const session = { memberId: me, expressionPicture: async () => undefined, async expressions(action) {
        if (action.action === "stickers") return list ? { state: "stickers", stickers: list } : { state: "unclear" };
        calls.push(plain(action));
        return answer(action, next => { list = next; });
    } };
    const members = [{ id: me, discordId: "11", name: "Ann" }, { id: other, discordId: "12", name: "Bo" }];
    const server = { name: "Retro", members, can, expressions: { guildId: "9", stickers: { change } } }, all = createEmojiList(session, "9", false, true);
    const source = createSettingsSource(session, server, () => {}, undefined, () => all);
    const draw = () => ui.render(() => [
        ui.element(SettingsScreen, { key: "page", modal: {}, source, section: "stickers", onLeave() {} }),
        ...Array.from(dialogs, ([key, { render, gone }]) => ui.element("dialog", { key }, render({ onClose() { dialogs.delete(key); gone?.(); } })))
    ], {});
    const run = async work => { const result = work(); await ui.settle(); draw(); await ui.settle(); return result; };
    await run(() => {});
    const dialog = () => ui.all(({ type }) => type === "dialog")[0];
    const inside = name => ui.all(({ props }) => props["aria-label"] === name, dialog())[0], button = label => ui.all(({ type }) => type === "button", dialog()).find(node => ui.text(node) === label);
    return {
        ui, calls, drawn, run, source, server, all, dialog, inside, button,
        set: next => { list = next; },
        press: label => run(() => (ui.button(label) ?? ui.find(label)).props.onClick()),
        confirm: label => run(() => button(label).props.onClick()),
        type: (name, text) => run(() => inside(name).props.onChange(text)),
        choose: chosen => run(() => ui.all(({ props }) => props.type === "file")[0].props.onChange({ currentTarget: { files: [chosen], value: "x" } })),
        status: () => ui.text(ui.all(({ props }) => props.className === "ic-settings-status")[0]),
        rows: () => ui.all(({ props }) => props.className === "ic-sticker-row").map(node => ui.text(node))
    };
}

test("the page lists the stickers with their emoji, words and who added them, and counts the free places", async () => {
    const page = await open([row("1", "Retro cat", mine, { description: "It waves" }), row("2", "Dog", theirs, { tags: "a dog" })]);
    assert.match(page.ui.text(), /3 slots available/);
    const [cat, dog] = page.rows();
    assert.match(cat, /Retro cat 🐱It wavesUploaded By Ann/);
    assert.match(dog, /Dog a dogUploaded By Bo/);
    const own = await open([row("1", "Cat", mine), row("2", "Dog", theirs)], { can: { createExpressions: true, manageExpressions: false } });
    assert.ok(own.ui.find("Edit Cat") && own.ui.find("Remove Cat"));
    assert.equal(own.ui.find("Edit Dog") ?? own.ui.find("Remove Dog"), undefined);
    const manager = await open([row("2", "Dog", theirs)], { can: { createExpressions: false, manageExpressions: true } });
    assert.ok(manager.ui.find("Edit Dog"));
    assert.equal(manager.ui.button("Upload Sticker"), undefined);
});

test("a new sticker needs a picture, a name and an emoji, and goes out small with its words", async () => {
    const page = await open([], { answer: ({ words }, set) => { set([row("1", words.name, mine)]); return { state: "saved" }; } });
    await page.press("Upload Sticker");
    assert.equal(page.button("Upload").props.disabled, true);
    await page.choose(file("retro_cat-1.png"));
    assert.deepEqual(page.drawn, [[320, 160]], "the whole picture, in its form");
    assert.deepEqual([page.inside("Sticker Name").props.value, page.button("Upload").props.disabled], ["retro cat 1", true]);
    assert.equal(page.ui.all(({ type }) => type === "img", page.dialog()).length, 2, "a preview on dark and on light");
    await page.confirm("Choose emoji");
    await page.confirm("pick a dog");
    await page.type("Sticker Name", "a");
    assert.match(page.inside("Sticker Name").props.error, /2 to 30/);
    assert.equal(page.button("Upload").props.disabled, true);
    await page.type("Sticker Name", " Retro cat ");
    await page.type("Description", "It");
    await page.confirm("Upload");
    assert.deepEqual(page.calls, [{ action: "addSticker", words: { name: "Retro cat", tags: "dog", description: "It" }, data: "AQID", guildId: "9" }]);
    assert.deepEqual([page.dialog(), page.status()], [undefined, "Added “Retro cat”."]);
    assert.match(page.ui.text(), /4 slots available/);
});

test("a refused picture or change stays in the dialog with everything that was written", async () => {
    const results = [{ state: "busy" }, { state: "limited", seconds: 7 }, { state: "full" }, { state: "invalid" }, { state: "large" }, { state: "denied" }];
    const page = await open([], { answer: () => results.shift() });
    await page.press("Upload Sticker");
    for (const [chosen, said] of [[file("a.gif", { type: "image/gif" }), /Animated pictures and GIFs/], [file("a.svg", { type: "image/svg+xml" }), /PNG, JPEG or WebP/], [file("a.png", { sides: [0, 0] }), /couldn’t be opened/]]) {
        await page.choose(chosen);
        assert.match(page.ui.text(page.dialog()), said);
    }
    await page.choose(file("cat.png"));
    await page.confirm("Choose emoji");
    await page.confirm("pick a dog");
    await page.type("Description", "It waves");
    for (const said of [/still working on other pictures/, /in 7 seconds/, /no free places/, /couldn’t use these words/, /too large/]) {
        await page.confirm("Upload");
        assert.match(page.ui.text(page.dialog()), said);
        assert.deepEqual([page.inside("Sticker Name").props.value, page.inside("Description").props.value], ["cat", "It waves"]);
    }
    await page.confirm("Upload");
    assert.equal(page.dialog(), undefined);
    assert.match(page.status(), /don’t have permission/);
});

test("the words of a sticker change together, and nothing is sent without a change", async () => {
    const page = await open([row("1", "Cat", mine, { description: "It waves" })], { answer: ({ words }, set) => { set([row("1", words.name, mine, words)]); return { state: "saved" }; } });
    await page.press("Edit Cat");
    assert.equal(page.button("Save").props.disabled, true);
    await page.type("Description", "a");
    assert.match(page.inside("Description").props.error, /2 to 100/);
    await page.type("Description", " ");
    await page.type("Sticker Name", "Lynx");
    await page.confirm("Save");
    assert.deepEqual(page.calls, [{ action: "editSticker", id: "1", words: { name: "Lynx", tags: "cat", description: null }, guildId: "9" }]);
    assert.equal(page.status(), "Saved “Lynx”.");
    assert.match(page.rows()[0], /^Lynx/);
});

test("a change keeps what another manager changed while the dialog was open", async () => {
    const page = await open([row("1", "Cat", mine)], { answer: ({ words }, set) => { set([row("1", words.name, mine, words)]); return { state: "saved" }; } });
    await page.press("Edit Cat");
    page.set([row("1", "Lynx", mine)]);
    await page.run(() => page.all.stickers.refresh());
    await page.type("Description", "It waves");
    await page.confirm("Save");
    assert.deepEqual(page.calls[0].words, { name: "Lynx", tags: "cat", description: "It waves" });
});

test("after an unclear answer the dialog closes, and the page says what its list is worth", async () => {
    const page = await open([row("1", "Cat", mine)], { answer: () => ({ state: "unclear" }) });
    await page.press("Edit Cat");
    await page.type("Sticker Name", "Lynx");
    await page.confirm("Save");
    assert.equal(page.dialog(), undefined);
    assert.match(page.status(), /Couldn’t confirm the change to “Lynx”\. The list shows what the community has now/);
    await page.press("Edit Cat");
    await page.type("Sticker Name", "Lynx");
    page.set(undefined);
    await page.confirm("Save");
    assert.match(page.status(), /couldn’t be read again either/);
});

test("deleting asks first, and a sticker that was gone already is no failure", async () => {
    const results = [{ state: "gone" }, { state: "saved" }], page = await open([row("1", "Cat", mine)], { answer: () => results.shift() });
    await page.press("Remove Cat");
    assert.match(page.ui.text(page.dialog()), /Messages that have it will show its name/);
    await page.confirm("Cancel");
    assert.equal(page.calls.length, 0);
    for (const said of [/already deleted/, /^Deleted “Cat”/]) {
        await page.press("Remove Cat");
        await page.confirm("Remove");
        assert.match(page.status(), said);
    }
    assert.deepEqual(page.calls.map(({ action, id }) => [action, id]), Array(2).fill(["deleteSticker", "1"]));
});

test("an open dialog goes with the right and with the session", async () => {
    for (const end of [page => page.source.update({ ...page.server, can: { createExpressions: false, manageExpressions: false } }), page => page.source.end()]) {
        const page = await open([row("1", "Cat", mine)]);
        await page.press("Edit Cat");
        assert.ok(page.dialog());
        await page.run(() => end(page));
        assert.equal(page.dialog(), undefined);
    }
});

test("a full list and a host without its picture service offer no upload, and a list that did not load can be asked for again", async () => {
    const full = await open(Array.from({ length: 5 }, (_, n) => row(String(n + 1), "Cat", mine)));
    assert.equal(full.ui.button("Upload Sticker").props.disabled, true);
    assert.match(full.ui.text(), /No sticker slots available.*0 slots available/);
    const waiting = await open([], { change: false });
    assert.equal(waiting.ui.button("Upload Sticker").props.disabled, true);
    assert.match(waiting.ui.text(), /can’t take new pictures yet/);
    const lost = await open(undefined);
    assert.match(lost.status(), /Couldn’t load the stickers/);
    lost.set([row("1", "Cat", mine)]);
    await lost.press("Reload stickers");
    assert.ok(lost.ui.find("Edit Cat"));
});
