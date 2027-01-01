import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime, modules } from "./componentRuntime.mjs";
import { createDom } from "./fakeDom.mjs";

const { mentionDraft, mentionNames, mentionWire, suggestEmoji, withEmoji } = modules["./mentions"];
const row = (id, name) => ({ id, name, animated: false });
const list = [row("1", "frog"), row("2", "retro_arcade"), row("3", "frog"), row("4", "tree_frog"), row("5", "arcade")];
const waiting = { state: "waiting" };
const view = (emojis = list) => ({ list: emojis, byId: new Map(emojis.map(emoji => [emoji.id, emoji])), pictures: { use: () => () => {}, read: () => waiting } });
const bo = { id: "m_" + "b".repeat(43), discordId: "12", name: "Bo", role: "", color: "", roleIds: [] };
const names = emoji => mentionNames({ members: [bo] }, bo.id, emoji);
const wire = (text, picked) => mentionWire(text, withEmoji(text, picked, view()));

test("a typed name becomes Discord's form, except in code and where nobody has such an emoji", () => {
    assert.equal(wire("hi :frog: and:arcade:!"), "hi <:frog:1> and<:arcade:5>!");
    assert.equal(wire(":frog~1: :toad: :fro g: `:frog:` 12:30:45"), "<:frog:3> :toad: :fro g: `:frog:` 12:30:45");
    assert.equal(wire("<:frog:77>"), "<:frog:77>", "a token stays what it is");
    assert.equal(wire(":frog: @Bo", [{ label: "@Bo", token: "<@12>" }, { label: ":frog:", token: "<:frog:3>" }]), "<:frog:3> <@12>", "what was picked wins");
    const known = [{ label: ":frog:", token: "<:frog:1>" }];
    assert.equal(withEmoji(":frog:", known, view()), known, "nothing is added twice");
    assert.equal(wire(":frog:", [{ label: ":frog:", token: "<:frog:9>" }]), "<:frog:1>", "unless that one is gone");
    assert.equal(mentionWire(":frog:", withEmoji(":frog:", undefined, undefined)), ":frog:", "an older host gets plain text");
});

test("a link stays what it is, as in Discord", () => {
    for (const link of ["https://example.com/a:frog:b", "see http://[::1]/:arcade:?x=:frog: now", "<https://example.com/:frog:>"]) assert.equal(wire(link), link);
    assert.equal(wire(":frog: https://example.com :frog: https://example.com/x:frog:"), "<:frog:1> https://example.com <:frog:1> https://example.com/x:frog:");
    assert.equal(wire("http :frog: https:// :frog:"), "http <:frog:1> https:// <:frog:1>");
});

test("a name that a Unicode emoji has too gets a number, as in Discord, and is sent with its own name", () => {
    const { takeNames } = modules["./emojiList"];
    takeNames(name => name === "frog");
    try {
        assert.equal(wire(":frog: :frog~1: :frog~2: :arcade:"), ":frog: <:frog:1> <:frog:3> <:arcade:5>");
        assert.deepEqual(suggestEmoji("frog", view()).map(({ label }) => label), [":frog~1:", ":frog~2:", ":tree_frog:"]);
        assert.equal(mentionDraft("<:frog:1>", names(view())).text, ":frog~1:");
    } finally {
        takeNames(() => false);
    }
});

test("an edit begins with names and gives back exactly what was there", () => {
    for (const text of ["<:frog:1> <:old:3> <@12>", "`<:frog:1>` <:gone:77>", "<:frog:1> :frog:"]) {
        const draft = mentionDraft(text, names(view()));
        assert.equal(mentionWire(draft.text, draft.picked), text);
    }
    assert.equal(mentionDraft("<:old:3> <@12>", names(view())).text, ":frog~1: @Bo");
    assert.equal(mentionDraft("<:frog:1> :frog:", names(view())).text, "<:frog:1> :frog:", "two things that would look the same");
});

test("the completion needs two letters and puts names that begin with them first", () => {
    assert.deepEqual(suggestEmoji("ar", view()).map(({ label }) => label), [":arcade:", ":retro_arcade:"]);
    assert.deepEqual(suggestEmoji("FROG", view()).map(({ label }) => label), [":frog:", ":frog~1:", ":tree_frog:"]);
    assert.deepEqual(suggestEmoji("ar", view([row("1", "a_ar"), row("2", "arc")])).map(({ label }) => label), [":arc:", ":a_ar:"]);
    for (const query of ["f", "", "fr:", "zz"]) assert.equal(suggestEmoji(query, view()).length, 0);
    assert.equal(suggestEmoji("ab", view(Array.from({ length: 30 }, (_, n) => row(String(n + 1), "ab" + n)))).length, 10);
    assert.equal(suggestEmoji("fr", undefined).length, 0);
});

// The composer with its plain text box, which stands in for Discord's editor.
function composer(emoji = view(), draft = {}) {
    const dom = createDom(), sent = [], calls = [];
    const ui = createRuntime({ commit(tree) {
        dom.commit(tree);
        const box = shown.box(), { value } = box?.props ?? {};
        if (box && box.value !== value) Object.assign(box, { value, selectionStart: value.length, selectionEnd: value.length });
    }, globals: { document: dom.document, requestAnimationFrame: dom.requestAnimationFrame } });
    const { Composer } = ui.load("Composer.tsx", "Composer", {
        Tooltip: ({ children }) => children[0]({}), findExportedComponentLazy: () => "i", MemberAvatar: () => null, discordText: (_hash, english) => english,
        i18n: { t: {}, intl: { formatToPlainString: () => "" } }, getIntlMessageFromHash: hash => hash, Clickable: ({ innerRef, ...props }) => ui.element("button", { ...props, ref: innerRef }),
        Popout: Object.assign(({ children, shouldShow, renderPopout }) => [children[0]({}), shouldShow && renderPopout()], { Animation: {} }),
        UnicodePicker: ({ choose }) => ui.element("button", { "aria-label": "pizza", onClick: () => choose("🍕") })
    });
    const shown = {
        ui, dom, sent, calls, draft: { text: "", plain: true, ...draft }, fail: false, box: () => dom.body.querySelector("textarea"),
        options: () => dom.body.querySelectorAll('[role="option"]').map(option => ui.text(ui.all(({ props }) => props.id === option.id)[0])),
        render(next = emoji) {
            emoji = next;
            ui.render(Composer, {
                room: { channel: { id: "general", name: "general", type: "text" }, server: { name: "Retro", canSend: true, members: [bo] }, session: { memberId: bo.id, visit: "v" }, names: names(emoji) },
                messages: [], people: [bo], draft: shown.draft, sent() {},
                async send(next) { sent.push(mentionWire(next.text, next.picked)); if (shown.fail) throw new Error("offline"); },
                update(change) { shown.draft = typeof change === "function" ? change(shown.draft) : change; }
            });
        },
        async type(text) {
            const box = shown.box();
            box.focus();
            Object.assign(box, { value: text, selectionStart: text.length, selectionEnd: text.length, setSelectionRange: (from, to) => Object.assign(box, { selectionStart: from, selectionEnd: to }) });
            box.props.onChange({ target: box });
            await shown.draw();
        },
        async draw(next) { shown.render(next); await ui.settle(); dom.frame(); },
        async press(key) {
            const target = shown.box(), event = { key, target, nativeEvent: { isComposing: false }, preventDefault() {}, stopPropagation: () => calls.push(key) };
            const before = calls.length;
            dom.body.querySelector(".ic-composer").props.onKeyDownCapture(event);
            if (calls.length === before) target.props.onKeyDown(event);
            await ui.settle();
            await shown.draw();
        },
        async click(label) { ui.find(label).props.onClick({ shiftKey: shown.shift }); await ui.settle(); await shown.draw(); }
    };
    shown.render();
    return shown;
}

test("the completion inserts the name, and the emoji's token is what is sent", async () => {
    const shown = composer();
    await shown.type("look :ar");
    assert.deepEqual(shown.options(), [":arcade:", ":retro_arcade:"]);
    await shown.press("Tab");
    assert.equal(shown.draft.text, "look :arcade: ");
    await shown.press("Enter");
    assert.deepEqual(shown.sent, ["look <:arcade:5> "]);
    const older = composer(null);
    await older.type(":arc");
    assert.equal(older.options().length, 0);
    assert.equal(older.ui.find("Open Emoji Picker"), undefined, "an older host has no button");
});

test("the picker puts an emoji at the caret and closes, and Shift keeps it open", async () => {
    const shown = composer();
    await shown.type("ab");
    Object.assign(shown.box(), { selectionStart: 1, selectionEnd: 1 });
    await shown.click("Open Emoji Picker");
    assert.ok(shown.ui.find("Emoji Picker"));
    await shown.click(":arcade:");
    assert.equal(shown.draft.text, "a:arcade:b");
    assert.equal(shown.ui.find("Emoji Picker"), undefined);
    assert.equal(shown.dom.document.activeElement === shown.box(), true, "the focus is back in the text box");
    await shown.click("Open Emoji Picker");
    shown.shift = true;
    await shown.click(":frog~1:");
    assert.ok(shown.ui.find("Emoji Picker"));
    await shown.press("Enter");
    assert.deepEqual(shown.sent, ["a<:arcade:5><:frog:3>b"]);
});

test("the community's emoji have one Tab stop and the arrow keys", async () => {
    const shown = composer();
    await shown.click("Open Emoji Picker");
    const stops = () => shown.ui.all(({ type, props }) => type === "button" && /^:/.test(props["aria-label"] ?? "")).filter(({ props }) => props.tabIndex === 0).map(({ props }) => props["aria-label"]);
    const press = async key => {
        shown.ui.all(({ props }) => props.role === "group" && props["aria-labelledby"] === "ic-emoji-part")[0].props.onKeyDown({ key, preventDefault() {}, stopPropagation() {} });
        await shown.ui.settle();
    };
    assert.deepEqual(stops(), [":frog:"]);
    await press("ArrowRight");
    assert.deepEqual(stops(), [":retro_arcade:"]);
    await press("End");
    await press("ArrowRight");
    assert.deepEqual(stops(), [":arcade:"]);
    await press("ArrowLeft");
    assert.deepEqual(stops(), [":tree_frog:"], "a key at the end does not count");
});

test("a retry sends the same text, whatever became of the emoji meanwhile", async () => {
    const shown = composer();
    shown.fail = true;
    await shown.type(":frog: :toad:");
    await shown.press("Enter");
    await shown.draw(view([row("9", "toad")]));
    shown.fail = false;
    await shown.press("Enter");
    assert.deepEqual(shown.sent, ["<:frog:1> :toad:", "<:frog:1> :toad:"]);
});

test("the limit counts what is sent", async () => {
    const shown = composer(view(), { text: ":frog:" + "x".repeat(1992) });
    await shown.press("Enter");
    assert.equal(shown.sent.length, 0, "2,001 characters with the ID");
});
