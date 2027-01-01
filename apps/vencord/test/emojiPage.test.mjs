import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

const me = "m_" + "a".repeat(43), other = "m_" + "b".repeat(43);
const row = (id, name, user) => ({ id, name, animated: false, ...user && { user } });
const mine = { id: "11", name: "ann.reef" }, theirs = { id: "12", name: "tide" }, left = { id: "13", name: "Gone Member" };
const png = Uint8Array.from(Buffer.from("89504e470d0a1a0a0000000049484452", "hex"));
const file = (name, { type = "image/png", bytes = png, size = 1000, sides = [640, 320] } = {}) => ({ name, type, size, sides, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) });

// The real settings window and list. `host` answers what is not the list.
async function open(emojis, { can = { createExpressions: true, manageExpressions: true }, change = true, answer = () => ({ state: "saved" }) } = {}) {
    const calls = [], drawn = [], dialogs = [], focused = [];
    let list = emojis;
    const ui = createRuntime({
        globals: {
            Image: class { set src({ sides }) { [this.naturalWidth, this.naturalHeight] = sides; void Promise.resolve().then(sides[0] ? this.onload : this.onerror); } },
            URL: { createObjectURL: value => value, revokeObjectURL() {} }, document: { activeElement: null }, btoa, Uint8Array, DataView, String, AbortSignal,
            createImageBitmap: async ({ sides: [width, height] }) => ({ width, height, close() {} }),
            OffscreenCanvas: class {
                constructor(...size) { drawn.push(size); }
                getContext() { return { drawImage() {} }; }
                async convertToBlob({ type }) { return { type, size: 3, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }; }
            }
        },
        commit(_tree, all) { for (const { props } of all(({ props }) => props.ref && !props.ref.current)) props.ref.current = { focus: () => focused.push(props.className), click() {} }; }
    });
    const { createSettingsSource, SettingsScreen } = ui.load("SettingsScreen.tsx", "", {
        discordText: (_hash, english) => english, openModal: render => dialogs.push(render), TextInput: "input",
        Modal: ({ title, actions, children }) => ui.element("section", { "aria-label": title }, children, ...actions?.map(({ text, onClick }) => ui.element("button", { onClick }, text)) ?? [])
    });
    const { createEmojiList } = ui.load("emojiList.ts", "", {});
    const expressions = async action => {
        if (action.action === "list") return list ? { state: "list", emojis: list } : { state: "unclear" };
        calls.push(structuredClone(action));
        return answer(action, next => { list = next; });
    };
    const session = { memberId: me, expressions, expressionPicture: async () => undefined };
    const members = [{ id: me, discordId: "11", name: "Ann" }, { id: other, discordId: "12", name: "Bo" }];
    const server = { name: "Retro", members, can, expressions: { guildId: "9", emoji: { change } } }, all = createEmojiList(session, "9");
    const source = createSettingsSource(session, server, () => {}, undefined, () => all);
    const close = () => { dialogs.length = 0; draw(); };
    const draw = () => ui.render(() => [ui.element(SettingsScreen, { key: "page", modal: {}, source, section: "emoji", onLeave() {} }), ...dialogs.map(render => render({ onClose: close }))], {});
    draw();
    await ui.settle();
    const run = async work => { const result = work(); await ui.settle(); return result; };
    const named = name => ui.find(`Name of :${name}:`);
    return {
        ui, calls, drawn, focused, run, named, source, server,
        set: next => { list = next; }, refresh: () => run(() => all.refresh()),
        rows: () => ui.all(({ props }) => props.className === "ic-emoji-row").map(node => ui.text(node)),
        choose: (...files) => run(() => ui.all(({ props }) => props.type === "file")[0].props.onChange({ currentTarget: { files, value: "x" } })),
        async rename(name, next, key = "Enter") {
            await run(() => named(name).props.onChange(next));
            const event = { key, stopped: false, preventDefault() {}, stopPropagation() { this.stopped = true; } };
            await run(() => key === "blur" ? named(name).props.onBlur() : named(name).props.onKeyDown(event));
            return event;
        },
        async remove(name) {
            await run(() => ui.find(`Remove :${name}:`).props.onClick());
            draw();
            const question = ui.find("Delete Emoji");
            return { text: ui.text(question), confirm: () => run(() => ui.all(({ type }) => type === "button", question).at(-1).props.onClick()) };
        },
        status: () => ui.text(ui.all(({ props }) => props.className === "ic-settings-status")[0]),
        enabled: () => !ui.button("Upload Emoji")?.props.disabled
    };
}

test("the page lists who added what, counts the free places and locks the emoji of others", async () => {
    const list = [row("1", "frog", mine), row("2", "toad", theirs), row("3", "newt", left)];
    const all = await open(list);
    assert.match(all.ui.text(), /47 slots available/);
    assert.deepEqual(all.rows().map(text => text.replace(/Remove$/, "")), ["Uploaded By Ann", "Uploaded By Bo", "Uploaded By Gone Member"]);
    assert.ok(all.named("toad") && all.ui.find("Remove :toad:"));
    const buttons = all.ui.all(({ type, props }) => type === "button" && /:\w+:/.test(props["aria-label"] ?? ""));
    assert.equal(buttons.length, 3);
    for (const button of buttons) assert.ok(button.props["aria-label"].includes(all.ui.text(button)), "whoever says the visible word must reach the button");

    const own = await open(list, { can: { createExpressions: true, manageExpressions: false } });
    assert.ok(own.named("frog") && own.enabled());
    assert.equal(own.named("toad"), undefined);
    assert.equal(own.ui.find("Remove :toad:"), undefined);
    const manager = await open(list, { can: { createExpressions: false, manageExpressions: true } });
    assert.ok(manager.named("toad"));
    assert.equal(manager.ui.button("Upload Emoji"), undefined, "managing alone adds nothing");
});

test("a picture is made small, named after its file and added at once", async () => {
    const page = await open([row("1", "frog", mine)], { answer: (_action, set) => { set([row("1", "frog", mine), row("2", "partyfrog_1", mine)]); return { state: "saved" }; } });
    await page.choose(file("party frog_1!.png"));
    assert.deepEqual(page.calls, [{ action: "add", name: "partyfrog_1", data: "AQID", guildId: "9" }]);
    assert.deepEqual(page.drawn, [[128, 64]], "the whole picture, in its form");
    assert.equal(page.status(), "Added :partyfrog_1:.");
    assert.ok(page.named("partyfrog_1") && page.focused.includes("ic-settings-status"));
    await page.choose(file("x.png", { sides: [20, 10] }));
    assert.deepEqual([page.drawn[1], page.calls[1].name], [[20, 10], "x_"], "a small one is not made larger");
});

test("a GIF, a moving picture and other files are refused in plain words before anything is sent", async () => {
    const chunk = (type, size) => Buffer.concat([Buffer.from([0, 0, 0, size]), Buffer.from(type), Buffer.alloc(size + 4)]);
    const apng = Uint8Array.from(Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", 13), chunk("acTL", 8), chunk("IDAT", 1)]));
    const webp = Uint8Array.from(Buffer.concat([Buffer.from("RIFF....WEBPVP8X"), Buffer.from([10, 0, 0, 0, 2]), Buffer.alloc(9)]));
    const page = await open([]);
    for (const [chosen, said] of [
        [file("a.gif", { type: "image/gif" }), /Animated pictures and GIFs/], [file("a.png", { bytes: Uint8Array.from(Buffer.from("GIF89a....")) }), /Animated/],
        [file("a.png", { bytes: apng }), /Animated/], [file("a.webp", { type: "image/webp", bytes: webp }), /Animated/],
        [file("a.svg", { type: "image/svg+xml" }), /PNG, JPEG or WebP/], [file("a.png", { size: 21 * 1024 * 1024 }), /20 MB/],
        [file("a.png", { sides: [20_000, 20_000] }), /too many pixels/], [file("a.png", { sides: [0, 0] }), /couldn’t be opened/]
    ]) {
        await page.choose(chosen);
        assert.match(page.status(), said, chosen.name);
    }
    assert.deepEqual([page.calls.length, page.drawn.length], [0, 0]);
});

test("several files stop at the first refusal, and say what was added", async () => {
    let count = 0;
    const page = await open([], { answer: () => ++count === 2 ? { state: "full" } : { state: "saved" } });
    await page.choose(file("one.png"), file("two.png"), file("three.png"));
    assert.equal(page.calls.length, 2);
    assert.match(page.status(), /^Added :one:\. This server has no free places/);
});

test("a name is changed with Enter or by leaving the field, and a wrong one is never sent", async () => {
    const page = await open([row("1", "frog", mine)], { answer: ({ name }, set) => { set([row("1", name, mine)]); return { state: "saved" }; } });
    await page.rename("frog", "prince");
    assert.equal(page.status(), "Renamed :frog: to :prince:.");
    await page.rename("prince", "king", "blur");
    assert.deepEqual(page.calls.map(({ action, id, name }) => [action, id, name]), [["rename", "1", "prince"], ["rename", "1", "king"]]);
    await page.run(() => page.named("king").props.onChange("no spaces"));
    assert.match(page.named("king").props.error, /letters, digits or underscores/);
    await page.rename("king", "a");
    const escape = await page.rename("king", "queen", "Escape");
    assert.ok(escape.stopped, "the window stays open");
    await page.rename("king", "king");
    assert.equal(page.calls.length, 2);
    assert.equal(page.named("king").props.value, "king");
});

test("deleting asks first, and each refusal and an unclear answer has its own words", async () => {
    const results = [{ state: "denied" }, { state: "gone" }, { state: "limited", seconds: 7 }, { state: "unclear" }, { state: "saved" }];
    const page = await open([row("1", "frog", mine)], { answer: () => results.shift() });
    const question = await page.remove("frog");
    assert.match(question.text, /Messages that have it will show its name/);
    assert.equal(page.calls.length, 0);
    for (const said of [/don’t have permission/, /already deleted/, /in 7 seconds/, /Couldn’t confirm.*The list shows what the community has now/, /^Deleted :frog:/]) {
        await (await page.remove("frog")).confirm();
        assert.match(page.status(), said);
    }
});

test("an unclear answer does not call an old list the present one", async () => {
    const page = await open([row("1", "frog", mine)], { answer: (_action, set) => { set(undefined); return { state: "unclear" }; } });
    await page.choose(file("coin.png"));
    assert.match(page.status(), /Couldn’t confirm the change to :coin:\. The list couldn’t be read again either/);
    assert.doesNotMatch(page.status(), /has now/);
});

test("a full list, a host without its picture service and a lost right offer no upload", async () => {
    const full = await open(Array.from({ length: 50 }, (_, n) => row(String(n + 1), "frog", mine)));
    assert.match(full.ui.text(), /0 slots available/);
    assert.equal(full.enabled(), false);
    const waiting = await open([], { change: false });
    assert.equal(waiting.enabled(), false);
    assert.match(waiting.ui.text(), /can’t take new pictures yet/);
    await waiting.run(() => waiting.source.update({ ...waiting.server, can: { createExpressions: false, manageExpressions: false } }));
    assert.equal(waiting.ui.button("Upload Emoji"), undefined);
    assert.match(waiting.ui.text(), /no longer change these settings/);
});

test("a list that did not load can be asked for again, and a change of another member shows", async () => {
    const page = await open(undefined);
    assert.match(page.status(), /Couldn’t load the emoji/);
    page.set([row("1", "frog", theirs)]);
    await page.run(() => page.ui.button("Reload emoji").props.onClick());
    assert.ok(page.named("frog"));
    page.set([row("1", "prince", theirs)]);
    await page.refresh();
    assert.equal(page.named("prince").props.value, "prince");
});
