import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createRuntime } from "./componentRuntime.mjs";

const hooks = registerHooks({ resolve: (name, context, next) => next(/^\.\/\w+$/.test(name) ? name + ".ts" : name, context) });
const { createPictures } = await import("../plugin/expressionPictures.ts");
const { emojiLabels } = await import("../plugin/emojiList.ts");
const { namedText } = await import("../plugin/mentions.ts");
const { plainMarkup } = await import("../plugin/links.ts");
hooks.deregister();

const settle = async () => { for (let i = 0; i < 5; i++) await setImmediate(); };
const image = (data = "AAAA") => ({ type: "image/png", data });
const frog = { id: "1", name: "frog", animated: false }, toad = { id: "2", name: "toad", animated: false };
const src = "data:image/png;base64,AAAA";

// Each load waits until the test answers it.
function loader(gone) {
    const asked = [], pictures = createPictures(name => new Promise((answer, fail) => asked.push({ name, answer, fail })), gone);
    return { asked, pictures, use: id => pictures.use({ emoji: id }, () => {}) };
}

test("what is not on the screen loads nothing, but shows a picture that is here", async () => {
    const { asked, pictures } = loader();
    let drawn = 0;
    const leave = pictures.use({ emoji: "1" }, () => { drawn++; }, false);
    assert.equal(asked.length, 0);
    pictures.use({ emoji: "1" }, () => {});
    asked[0].answer(image());
    await settle();
    assert.equal(drawn, 1);
    leave();

    const watchers = [], element = {}, loads = [];
    const ui = createRuntime({
        commit(_tree, all) { for (const { props } of all(({ props }) => props.ref)) props.ref.current ??= element; },
        globals: { IntersectionObserver: class { constructor(run) { watchers.push(this); this.run = run; } observe(node) { this.node = node; } disconnect() { this.ended = true; } } }
    });
    const waiting = { state: "waiting" };
    const view = { byId: new Map([["1", frog]]), pictures: { read: () => waiting, use(_name, _listener, onScreen) { loads.push(onScreen); return () => {}; } } };
    const { CustomEmoji } = ui.load("CustomEmoji.tsx", "", { React: { createElement: ui.element, useSyncExternalStore: (subscribe, read) => { subscribe(() => {}); return read(); } } });
    ui.render(CustomEmoji, { id: "1", name: "frog", view });
    assert.deepEqual([watchers.length, watchers[0].node === element], [1, true]);
    watchers[0].run([{ isIntersecting: false }]);
    await ui.settle();
    assert.deepEqual([watchers[0].ended, loads.includes(true)], [undefined, false]);
    watchers[0].run([{ isIntersecting: true }]);
    await ui.settle();
    assert.deepEqual([watchers[0].ended, loads.at(-1)], [true, true], "once in sight is enough");
});

test("a name in place of a failed picture still notices when it comes on the screen", async () => {
    const watchers = [], loads = [];
    const ui = createRuntime({
        commit(_tree, all) { for (const { props } of all(({ props }) => props.ref)) props.ref.current = {}; },
        globals: { IntersectionObserver: class { constructor(run) { watchers.push(this); this.run = run; } observe() {} disconnect() {} } }
    });
    const failed = { state: "failed" };
    const view = { byId: new Map([["1", frog]]), pictures: { read: () => failed, use(_name, _listener, onScreen) { loads.push(onScreen); return () => {}; } } };
    const { CustomEmoji } = ui.load("CustomEmoji.tsx", "", { React: { createElement: ui.element, useSyncExternalStore: (subscribe, read) => { subscribe(() => {}); return read(); } } });
    ui.render(CustomEmoji, { id: "1", name: "frog", view });
    assert.equal(ui.text(), ":frog:");
    assert.equal(watchers.length, 1);
    watchers[0].run([{ isIntersecting: true }]);
    await ui.settle();
    assert.equal(loads.at(-1), true);
});

test("plain text shows an emoji's name, as the community calls it now", () => {
    const names = { members: new Map(), roles: new Map(), emoji: { byId: new Map([["1", { ...frog, name: "prince" }]]) } };
    assert.equal(namedText("a <:frog:1> <a:toad:2> `<:frog:1>` <:x:3>", names), "a :prince: :toad: `<:frog:1>` <:x:3>");
    assert.equal(namedText("<:frog:1>", { ...names, emoji: undefined }), "<:frog:1>", "an older host keeps its text");
    assert.deepEqual(emojiLabels([frog, { ...toad, name: "frog" }, { ...toad, id: "3", animated: true }]).map(({ label, token }) => label + token),
        [":frog:<:frog:1>", ":frog~1:<:frog:2>", ":toad:<a:toad:3>"]);
    assert.equal(plainMarkup("<:frog:1> <#5>", true, true), "<:frog:1> <\u200b#5>");
    assert.equal(plainMarkup("<:frog:1>", true), "<\u200b:frog:1>", "without names nothing of Discord's may see the ID");
});

// As much of Discord's parser as the rule for emoji needs.
function parser(rules) {
    return (text, _inline, state, change) => {
        const parts = [];
        while (text) {
            const found = rules.customEmoji.match(text), plain = found ? undefined : /^[^<]+|^./su.exec(text);
            parts.push(found ? rules.customEmoji.parse(found) : plain[0] === "👍" ? { type: "emoji" } : { type: "text", content: plain[0] });
            text = text.slice((found ?? plain)[0].length);
        }
        return change(parts).map((part, key) => part.type === "customEmoji" ? rules.customEmoji.react(part, undefined, { ...state, key }) : part.content ?? "👍");
    };
}

test("a message draws only the community's own emoji, large if it has nothing else", () => {
    const ui = createRuntime(), fail = () => assert.fail("Discord's rule ran"), loads = [], failed = [];
    const states = { 1: { state: "ready", src }, 2: { state: "waiting" }, 3: { state: "failed" } };
    const pictures = { use(name) { loads.push(name.emoji); return () => {}; }, read: ({ emoji }) => states[emoji], broken: name => failed.push(name.emoji) };
    const view = { pictures, byId: new Map([frog, toad, { ...frog, id: "3", name: "fish" }].map(emoji => [emoji.id, emoji])) };
    const { mentionContent } = ui.load("MentionText.tsx", "mentionContent", {
        Parser: { defaultRules: { customEmoji: { match: fail, parse: fail, react: fail } }, reactParserFor: parser }, Tooltip: ({ text, children }) => ui.element("b", { title: text }, children[0]({}))
    });
    const show = (text, emoji = view) => {
        ui.render(() => ui.element("p", {}, ...mentionContent(text, text, { members: new Map(), roles: new Map(), emoji }, undefined, { channelId: "1", messageId: "2" })), {});
        return ui.all(({ type }) => type === "img" || type === "span");
    };
    const [large] = show("<:old:1> ");
    assert.deepEqual([large.props.src, large.props.alt, large.props.className], [src, ":frog:", "emoji ic-emoji jumboable"]);
    assert.equal(ui.all(({ type }) => type === "b")[0].props.title, ":frog:", "the tooltip has the name of today");
    assert.equal(show("hi <:frog:1>")[0].props.className, "emoji ic-emoji");
    assert.equal(show("<:frog:1>👍")[0].props.className, "emoji ic-emoji jumboable");
    assert.ok(show("<:frog:1>".repeat(30)).every(node => node.props.className.includes("jumboable")));
    assert.ok(show("<:frog:1>".repeat(31)).every(node => !node.props.className.includes("jumboable")));

    const [place] = show("<:toad:2>");
    assert.deepEqual([place.type, place.props.role, place.props["aria-label"]], ["span", "img", ":toad:"]);
    large.props.onError();
    assert.deepEqual(failed, ["1"]);
    const [word] = show("<:fish:3>");
    assert.deepEqual([word.type, word.props.role, word.props.className, ui.text()], ["span", undefined, undefined, ":fish:"], "plain text");
    assert.equal(show("gone: <:gone:77>").length, 0);
    assert.equal(ui.text(), "gone: :gone:");
    assert.ok(!loads.includes("77"), "an unknown ID is never asked for");
    assert.equal(show("<:frog:1>", null).length, 0);
});
