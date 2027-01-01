import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

const [one, two] = ["1", "2"].map(digit => digit.repeat(32));
const stored = { revision: 4, name: "Retro Games", description: "Classic games", direct: true };
const plain = value => JSON.parse(JSON.stringify(value));
const src = hash => "data:image/png;base64,picture" + hash;
const png = Uint8Array.from(Buffer.from("89504e470d0a1a0a0000000049484452", "hex"));
const file = (name, { type = "image/png", sides = [1920, 1440], size = 1000 } = {}) => ({ name, type, size, sides, arrayBuffer: async () => png.buffer.slice(0) });

// The real settings window on its first page. `answer` says what the host does with a change.
async function open({ banner = one, change = true, answer = () => ({ state: "saved", banner: two }), large, saveSettings = async () => ({ state: "saved", revision: 5 }) } = {}) {
    const calls = [], drawn = [];
    const ui = createRuntime({
        globals: {
            Image: class { set src({ sides }) { [this.naturalWidth, this.naturalHeight] = sides; void Promise.resolve().then(sides[0] ? this.onload : this.onerror); } },
            URL: { createObjectURL: value => value, revokeObjectURL() {} }, document: { activeElement: null }, btoa, Uint8Array, DataView, String,
            createImageBitmap: async ({ sides: [width, height] }) => ({ width, height, close() {} }),
            OffscreenCanvas: class {
                constructor(width, height) { Object.assign(this, { width, height }); }
                getContext() { return { drawImage: (_picture, ...place) => { drawn.push(place); } }; }
                async convertToBlob({ type }) { const size = large && type === "image/png" ? 600_000 : 3; return { type, size, arrayBuffer: async () => new Uint8Array(size).fill(1).buffer }; }
            }
        },
        commit(_tree, all) { for (const { props } of all(({ props }) => props.ref && !props.ref.current)) props.ref.current = { focus() {}, click() {} }; }
    });
    const { createSettingsSource, SettingsScreen } = ui.load("SettingsScreen.tsx", "", { FormSwitch: () => null, TextInput: "input", Modal: ({ children }) => children });
    const pictures = { use: () => () => {}, read: ({ banner: hash }) => states[hash] ??= { state: "ready", src: src(hash) } }, states = {};
    const session = { readSettings: async () => stored, saveSettings: (...args) => { calls.push(["text", args[1].name]); return saveSettings(); } };
    const lists = { view: () => ({ pictures }), change: async action => { calls.push(plain(action)); return answer(action); } };
    const server = { name: stored.name, members: [], can: { manageCommunity: true }, banner, expressions: { guildId: "9", banner: { change } } };
    let reloads = 0;
    const source = createSettingsSource(session, server, () => { reloads++; }, undefined, () => lists);
    ui.render(SettingsScreen, { modal: {}, source, section: "overview", onLeave() {} });
    await ui.settle();
    const run = async work => { const result = work(); await ui.settle(); return result; };
    return {
        ui, calls, drawn, source, server, run, reloads: () => reloads,
        press: label => run(() => (ui.button(label) ?? ui.find(label)).props.onClick()),
        save: () => run(() => ui.all(({ type }) => type === "form")[0].props.onSubmit({ preventDefault() {} })),
        choose: chosen => run(() => ui.find("Banner file").props.onChange({ currentTarget: { files: [chosen], value: "x" } })),
        preview: () => { const node = ui.all(({ props }) => props.className === "ic-banner-preview")[0]; return [node.props["aria-label"], ui.all(({ type }) => type === "img", node)[0]?.props.src]; },
        dirty: () => !!ui.find("Unsaved changes"), status: () => ui.text(ui.all(({ props }) => props.className === "ic-settings-status")[0])
    };
}

test("the banner is chosen like the other fields: cut to Discord's shape, previewed, and sent only by Save", async () => {
    const page = await open();
    assert.deepEqual(page.preview(), ["Current server banner", src(one)]);
    await page.choose(file("wide.png"));
    assert.deepEqual(page.drawn[0], [0, 180, 1920, 1080, 0, 0, 512, 288], "the middle, small enough for the host");
    assert.deepEqual([page.preview(), page.calls.length, page.dirty()], [["Preview of the new server banner", "data:image/png;base64,AQEB"], 0, true]);
    await page.save();
    assert.deepEqual(page.calls, [{ action: "banner", picture: { type: "image/png", data: "AQEB" } }]);
    assert.deepEqual([page.status(), page.dirty(), page.reloads()], ["Saved.", false, 1]);
    assert.deepEqual(page.preview(), ["Current server banner", src(two)], "before the directory says so");
    await page.run(() => page.source.update({ ...page.server, banner: null }));
    assert.deepEqual(page.preview(), ["No server banner", undefined], "what the directory says later counts");
});

test("a banner that somebody else removes after this member's change is gone here too", async () => {
    const page = await open({ banner: null });
    await page.choose(file("wide.png"));
    await page.save();
    assert.deepEqual(page.preview(), ["Current server banner", src(two)]);
    await page.run(() => page.source.update({ ...page.server, banner: two }));
    await page.run(() => page.source.update({ ...page.server, banner: null }));
    assert.deepEqual(page.preview(), ["No server banner", undefined]);
});

test("a large photo goes out as a JPEG, and a wrong file is refused before anything is sent", async () => {
    const page = await open({ large: true });
    await page.choose(file("photo.jpg", { type: "image/jpeg" }));
    await page.save();
    assert.equal(page.calls[0].picture.type, "image/jpeg");
    for (const [chosen, said] of [[file("a.gif", { type: "image/gif" }), /Animated pictures and GIFs/], [file("a.png", { size: 21 * 1024 * 1024 }), /20 MB/], [file("a.png", { sides: [0, 0] }), /couldn’t be opened/]]) {
        await page.choose(chosen);
        assert.match(page.status(), said);
    }
    assert.deepEqual([page.calls.length, page.dirty()], [1, false]);
});

test("the banner is removed by Save, Reset takes it back, and removing one that was never saved leaves nothing to save", async () => {
    const page = await open({ answer: () => ({ state: "saved", banner: null }) });
    await page.press("Remove server banner");
    assert.deepEqual([page.preview()[0], page.dirty()], ["No server banner", true]);
    await page.press("Reset");
    assert.deepEqual([page.preview()[0], page.dirty(), page.calls.length], ["Current server banner", false, 0]);
    await page.press("Remove server banner");
    await page.save();
    assert.deepEqual(page.calls, [{ action: "banner", picture: null }]);
    const none = await open({ banner: null });
    await none.choose(file("wide.png"));
    await none.press("Remove server banner");
    assert.equal(none.dirty(), false);
});

test("a refused banner stays and has its own words, and a lost answer can be saved again", async () => {
    const results = [{ state: "busy" }, { state: "large" }, { state: "invalid" }, { state: "limited", seconds: 7 }, { state: "unclear" }, { state: "saved", banner: two }];
    const page = await open({ answer: () => results.shift() });
    await page.choose(file("wide.png"));
    for (const said of [/still working/, /too large/, /couldn’t use this banner/, /in 7 seconds/, /Couldn’t confirm whether the banner was saved/, /^Saved\.$/]) {
        assert.equal(page.dirty(), true);
        await page.save();
        assert.match(page.status(), said);
    }
    assert.equal(page.dirty(), false);
    assert.deepEqual(new Set(page.calls.map(call => JSON.stringify(call))).size, 1, "the same every time");
});

test("the text is saved first, and if only the banner fails the page says so and keeps it", async () => {
    const page = await open({ answer: () => ({ state: "busy" }) });
    await page.choose(file("wide.png"));
    await page.run(() => page.ui.find("Server name").props.onChange("Arcade"));
    await page.save();
    assert.deepEqual(page.calls.map(call => call.action ?? call.join()), ["text,Arcade", "banner"]);
    assert.match(page.status(), /still working on other pictures.*Your other changes were saved\.$/);
    await page.save();
    assert.deepEqual(page.calls.map(call => call.action ?? call.join()), ["text,Arcade", "banner", "banner"]);
});

test("only the last choice counts, and one that came while the banner was sent stays to be saved", async () => {
    let finish;
    const page = await open({ answer: () => new Promise(resolve => { finish = resolve; }) });
    const slow = { ...file("first.png"), arrayBuffer: () => new Promise(resolve => { slow.ready = () => resolve(png.buffer.slice(0)); }) };
    await page.choose(slow);
    await page.choose(file("second.png", { sides: [160, 90] }));
    await page.run(() => slow.ready());
    assert.deepEqual(page.drawn.map(([, , width]) => width), [160, 1920]);
    const late = { ...file("late.png"), arrayBuffer: () => new Promise(resolve => { late.ready = () => resolve(png.buffer.slice(0)); }) };
    await page.choose(late);
    await page.press("Remove server banner");
    await page.run(() => late.ready());
    assert.equal(page.preview()[0], "No server banner", "a picture that was ready too late is not taken");
    await page.choose(late);
    await page.save();
    await page.run(() => late.ready());
    await page.run(() => finish({ state: "saved", banner: null }));
    assert.deepEqual([page.preview()[0], page.dirty()], ["Preview of the new server banner", true]);
});

test("without the right to the text the banner is not sent either", async () => {
    const page = await open({ saveSettings: async () => ({ state: "denied" }) });
    await page.choose(file("wide.png"));
    await page.run(() => page.ui.find("Server name").props.onChange("Arcade"));
    await page.save();
    assert.deepEqual(page.calls.map(call => call.action ?? call.join()), ["text,Arcade"]);
});

test("a banner that somebody else set meanwhile is named, and a host without the capability shows no field", async () => {
    const page = await open();
    await page.choose(file("wide.png"));
    await page.run(() => page.source.update({ ...page.server, banner: two }));
    assert.match(page.ui.text(), /Someone else changed the banner in the meantime/);
    await page.press("Reset");
    await page.run(() => page.source.update({ ...page.server, expressions: undefined }));
    assert.doesNotMatch(page.ui.text(), /Server banner/);
    const waiting = await open({ change: false });
    assert.equal(waiting.ui.button("Upload Banner").props.disabled, true);
    assert.match(waiting.ui.text(), /can’t take new pictures yet/);
});

// Reads the hook as the channel list does.
function watch() {
    const ui = createRuntime(), { useBanner } = ui.load("useBanner.tsx", "useBanner", {});
    return (states, hash) => {
        const pictures = states && (states.pictures ??= { use: () => () => {}, read: ({ banner }) => states[banner] ?? (states[banner] = { state: "waiting" }) });
        let shown;
        ui.render(() => { shown = useBanner(pictures, hash); return null; }, {});
        return shown?.src;
    };
}

test("the old banner stays until the new one is here, and nothing stays of another community or after a removal", () => {
    const read = watch(), here = { [one]: { state: "ready", src: "one" } }, there = {};
    assert.equal(read(here, one), "one");
    assert.equal(read(here, two), "one", "the new one is still on its way");
    here[two] = { state: "ready", src: "two" };
    assert.equal(read(here, two), "two");
    assert.equal(read(there, one), undefined, "another community, which has not answered yet");
    assert.equal(read(here, two), "two");
    assert.equal(read(here, null), undefined);
    assert.equal(read(here, two), "two");
    here[one] = { state: "failed" };
    assert.equal(read(here, one), undefined, "a wrong picture would be worse than none");
    assert.equal(read(undefined, one), undefined, "signed out");
});

test("the header draws the banner from this community only and moves it with the list", async () => {
    const ui = createRuntime({ commit(_tree, all) { for (const { props } of all(({ props }) => props.ref && !props.ref.current)) props.ref.current = { style: {} }; } }), headers = [], values = [];
    const { ServerHeader } = ui.load("ServerHeader.tsx", "ServerHeader", {
        findComponentByCodeLazy: () => props => { headers.push(props); return null; }, findCssClassesLazy: (...names) => Object.fromEntries(names.map(name => [name, name])),
        findByPropsLazy: name => name === "Controller" ? { Controller: class { update({ value }) { values.push(value); return { start() {} }; } dispose() {} } } : { dangerouslyConstructGuildRecordFromUntypedObject: guild => guild }
    });
    const scrolled = { current: () => {} }, broken = [], props = { guildId: "1", name: "Retro", onMenu() {}, onInvite() {} };
    const draw = banner => { ui.render(ServerHeader, { ...props, banner }); return headers.at(-1); };
    assert.deepEqual([draw().bannerVisible, draw().className], [false, undefined]);
    const shown = draw({ src: "picture", scrolled, broken: () => broken.push(1) });
    assert.deepEqual([shown.bannerVisible, shown.className, shown.renderBanner, "guildBanner" in shown], [true, "hasBanner", false, false], "Discord must not ask its servers for a picture");
    const image = ui.all(({ type }) => type === "img")[0];
    assert.deepEqual([image.props.src, image.props.alt], ["picture", ""]);
    image.props.onError();
    assert.equal(broken.length, 1);
    scrolled.current(44);
    await ui.settle();
    assert.deepEqual([values.at(-1), headers.at(-1).bannerVisible], [0.5, true]);
    scrolled.current(88);
    await ui.settle();
    assert.deepEqual([values.at(-1), headers.at(-1).bannerVisible, headers.at(-1).className], [0, false, undefined]);
    draw();
    await ui.settle();
    assert.equal(values.at(-1), 1, "without the banner the header is as before");
});

test("the channel list begins below the banner and says how far it is scrolled, and without one it is as before", () => {
    const ui = createRuntime(), tops = [], heights = [], listeners = new Set();
    const node = { scrollTop: 0, scrollHeight: 0, clientHeight: 0, contains: () => false, addEventListener: (kind, run) => { if (kind === "scroll") listeners.add(run); }, removeEventListener: (_kind, run) => listeners.delete(run) };
    const { bindList, GuildChannels } = ui.load("GuildChannels.tsx", "GuildChannels", { findComponentByCodeLazy: () => "row", Category: "category" });
    bindList(function () {
        this.setListRef({ getScrollerNode: () => node });
        heights.push([0, 1].map(section => this.getSectionHeight(section)));
        return { type: ({ children }) => children({}), props: { children: () => ({ type: "scroller", props: { children: [0, 1].map(section => this.renderSection({ section })) } }) } };
    });
    const say = top => { tops.push(top); }, show = banner => ui.render(GuildChannels, {
        banner, ids: { category: key => key }, read: { muted: new Set(), unread: new Set(), pinned: new Set() }, selected: "general", select: assert.fail,
        channels: [["general", "Talk"], ["news", "More"]].map(([id, category]) => ({ id, type: "text", name: id, category }))
    });
    const spaces = () => ui.all(({ type, props }) => type === "div" && props.style?.paddingTop).map(({ props }) => [props.style.paddingTop, props.role].join());
    show();
    assert.deepEqual([heights.at(-1), spaces(), listeners.size], [[40, 40], [], 0]);
    show(say);
    assert.deepEqual([heights.at(-1), spaces(), listeners.size, tops], [[130, 40], ["90,presentation"], 1, [0]]);
    node.scrollTop = 30;
    for (const run of listeners) run();
    assert.deepEqual(tops, [0, 30]);
    show();
    assert.deepEqual([heights.at(-1), listeners.size], [[40, 40], 0]);
});
