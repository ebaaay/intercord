import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { address, alice, aliceVisit, base, fixture, id, native, origin } from "./desktopFixture.mjs";

// Its hooks would catch the imports of the fixture above.
const { createRuntime } = await import("./componentRuntime.mjs");
const hooks = registerHooks({
    resolve: (specifier, context, next) => next(context.parentURL?.includes("/vencord/plugin/") && /^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context)
});
const { keptCards, parseLinkCards, shortened } = await import("../plugin/linkCards.ts");
const { parseMessagePage } = await import("../plugin/chat.ts");
const { refreshHistory } = await import("../plugin/historySync.ts");
const { plainMarkup } = await import("../plugin/links.ts");
const { picturePath } = await import("../plugin/expressions.ts");
hooks.deregister();

const url = "https://one.example/a?b=c", time = "2026-12-01T12:00:00.000Z";
const embed = more => ({ type: "link", url, title: "Title", description: "Words", provider: { name: "One" }, ...more });
const thumbnail = { hash: "a".repeat(32), width: 128, height: 64 };
const card = { url, title: "Title", description: "Words", site: "One" };
const row = (number, more) => ({ id: "msg-" + number, authorId: alice, content: "See " + url, createdAt: time, ...more });
const page = (messages, more) => ({
    messages, authors: messages.length || more?.updated ? [alice] : [], nextCursor: null, canManage: false, change: "0", updated: [], deleted: [], reset: false, ...more
});

test("a card is one https link with plain text, and everything else is refused", () => {
    assert.deepEqual(parseLinkCards([embed()]), [card]);
    assert.deepEqual(parseLinkCards([{ type: "link", url, title: "<b>x</b>" }]), [{ url, title: "<b>x</b>" }]);
    assert.deepEqual(parseLinkCards([embed({ thumbnail })]), [{ ...card, picture: thumbnail }]);
    assert.deepEqual(parseLinkCards([embed({ title: "😀".repeat(256) })])[0].title.length, 512);
    for (const bad of [
        undefined, null, {}, [], [embed(), embed()], [null], [embed({ type: "rich" })], [embed({ extra: 1 })], [{ type: "link", url }],
        ...["http://one.example/", "javascript:alert(1)", "https://one/", "https://a@one.example/", "https://one.example:8/", "https://one.example/ b",
            "//one.example/", "https://one.example/" + "a".repeat(2029), 1].map(url => [embed({ url })]),
        ...["", " ", "a\nb", "a\u202eb", "a".repeat(257), 1, null].map(title => [embed({ title })]),
        [embed({ description: "a".repeat(513) })], [embed({ provider: "One" })], [embed({ provider: { name: "One", url } })], [embed({ provider: { name: "a".repeat(101) } })],
        ...[{ url: "https://one.example/a.png" }, null, { ...thumbnail, url }, { ...thumbnail, hash: "https://one.example/a.png" }, { ...thumbnail, width: 129 }, { ...thumbnail, height: 0.5 }]
            .map(thumbnail => [embed({ thumbnail })]), [{ type: "link", url, thumbnail }]
    ]) assert.throws(() => parseLinkCards(bad), /Invalid/, JSON.stringify(bad)?.slice(0, 200));
});

async function signedIn(t, memberMessages, previews) {
    const host = fixture(t, { historyPagination: true, memberMessages });
    if (previews) host.metadata.linkPreviews = previews;
    const event = { sender: new EventEmitter() };
    const wait = async wanted => {
        for (let i = 0; i < 40 && (await native.status(event, aliceVisit)).state !== wanted; i++) await setImmediate();
    };
    await native.observe(event, aliceVisit, "101", address);
    await native.signIn(event, aliceVisit, origin, id);
    await wait("inactive");
    await native.join(event, aliceVisit, origin, id);
    await wait("active");
    const community = await native.community(event, address, aliceVisit), before = host.requests.length;
    return {
        community, sent: () => host.requests.slice(before).map(({ path }) => path.replace(base + "/channels/general/", "")),
        history: since => native.history(event, address, origin, id, "general", aliceVisit, undefined, since)
    };
}

test("cards come with a page and with what changed, only from a host that offers them", async t => {
    const wrong = [embed({ url: "http://x.example" })], right = [embed()];
    const pages = [
        page([row(1, { embeds: right })]), page([row(1)], { change: "1.0a", updated: [row(1)] }),
        // A wrong card goes alone, also among the changes.
        page([row(2, { embeds: wrong }), row(3, { embeds: right })], { change: "1.0b", updated: [row(1, { embeds: wrong })] })
    ];
    const member = await signedIn(t, () => [200, pages.shift()], { version: 1 });
    assert.deepEqual(member.community.linkPreviews, { version: 1 });
    assert.deepEqual((await member.history()).messages, [row(1, { embeds: [card] })]);
    assert.equal("embeds" in (await member.history("0")).changes.updated[0], false);
    const last = await member.history("0");
    assert.deepEqual([last.messages, last.changes.updated], [[row(2), row(3, { embeds: [card] })], [row(1)]]);
    assert.deepEqual(member.sent(), ["messages?with=embeds", "messages?since=0&with=embeds", "messages?since=0&with=embeds"]);

    for (const previews of [undefined, { version: 2 }, { version: 1, more: true }]) {
        const old = await signedIn(t, () => [200, page([row(1, { embeds: [embed()] })])], previews);
        assert.equal(old.community.linkPreviews, undefined);
        assert.deepEqual((await old.history()).messages, [row(1)], "Only who asks gets a card");
        assert.deepEqual(old.sent(), ["messages"]);
    }
});

test("a new, changed or removed card replaces the message on screen", () => {
    const old = [row(1, { embeds: [card] })];
    assert.equal(refreshHistory(old, [row(1, { embeds: [{ ...card }] })], false), old);
    for (const next of [row(1), row(1, { embeds: [{ ...card, title: "Other" }] })]) assert.deepEqual(refreshHistory(old, [next], false), [next]);
    assert.deepEqual(keptCards([card], "Look: " + url), { embeds: [card] });
    for (const [cards, text] of [[[card], "https://two.example/"], [undefined, url]]) assert.equal(keptCards(cards, text), undefined);
});

function shown(cards, setting = true, more = {}) {
    const ui = createRuntime();
    const { LinkCards } = ui.load("LinkCard.tsx", "LinkCards", {
        getUserSettingLazy: (group, name) => ({ useSetting: () => {
            assert.deepEqual([group, name], ["textAndImages", "renderEmbeds"]);
            if (more.setting) return more.setting();
            if (setting === "gone") throw new Error("no such setting");
            return setting;
        } }),
        ErrorBoundary: ({ children }) => children, MaskedLink: "discord-link",
        useOnScreen: () => more.onScreen ?? true, useExpressionPicture: (pictures, name, onScreen) => pictures.show(name, onScreen)
    });
    const draw = () => ui.render(LinkCards, { cards, channel: "general", message: "msg-7", ...more });
    draw();
    return Object.assign(ui, { draw });
}

test("the card is text with Discord's own link, and never loads anything", () => {
    const text = "<img src=https://one.example/x> " + "w".repeat(400), right = "\u05d0\u05d1";
    const ui = shown([{ ...card, title: text, description: text, site: right }]);
    const [link] = ui.all(({ type }) => type === "discord-link");
    assert.equal(link.props.href, url);
    assert.equal("trusted" in link.props || "onClick" in link.props, false, "Discord decides whether to ask");
    assert.equal(ui.text(link), text);
    assert.equal(ui.all(({ type }) => ["img", "a", "iframe", "video", "script"].includes(type)).length, 0);
    assert.equal(ui.all(({ props }) => "dangerouslySetInnerHTML" in props || "src" in props).length, 0);
    // Each text stands alone, so a direction in one cannot turn the others.
    assert.equal(ui.all(({ type }) => type === "bdi").length, 3);
    const [words] = ui.all(({ props }) => props.className === "ic-link-text");
    assert.equal(ui.text(words).length, 350);
    assert.equal(shortened("a".repeat(350)), "a".repeat(350));

    const bare = shown([{ url, description: "Words" }]);
    assert.equal(bare.text(bare.all(({ type }) => type === "discord-link")[0]), "one.example");
});

test("a message shows its text, files, card and stickers in Discord's order", () => {
    const both = { embeds: [embed()], stickers: [{ id: "5", name: "Cat" }] };
    const { messages: [message] } = parseMessagePage(page([row(1, both)]), undefined, undefined, false, false, false, false, undefined, true, true);
    assert.deepEqual([message.embeds, message.stickers], [[card], both.stickers]);

    const ui = createRuntime(), seen = [], part = name => () => { seen.push(name); return null; };
    const { Transcript } = ui.load("Transcript.tsx", "Transcript", {
        DiscordMessage: part("text"), MessageAttachments: part("files"), LinkCards: part("card"), MessageStickers: part("stickers"), Reactions: part("reactions"), AccessibilityStore: {}
    });
    ui.render(Transcript, { ids: { message: (_channel, id) => id }, record: { id: "1" }, channel: { id: "general", name: "general" }, people: [{ id: alice, name: "Ann", role: "", color: "" }],
        filter: "", stickers: { byId: new Map() }, loadAttachment() {}, actions: {}, find() {}, markRead() {},
        messages: [{ ...message, attachments: [{ id: "att" }], reactions: [{}] }] });
    assert.deepEqual(seen, ["text", "files", "card", "stickers", "reactions"]);
});

test("the picture comes from the community's host under the message's name, and leaves the text when it is gone", () => {
    const asked = [], hash = thumbnail.hash, src = "data:image/png;base64,AAAA";
    const view = (state, onScreen = true) => shown([{ ...card, picture: thumbnail }], true, { onScreen, pictures: { show: (...args) => { asked.push(args); return state; } } });
    const images = ui => ui.all(({ type }) => type === "img");
    const [image] = images(view({ state: "ready", src }));
    assert.deepEqual([image.props.src, image.props.alt], [src, ""]);
    assert.deepEqual(JSON.parse(JSON.stringify(asked[0])), [{ channel: "general", message: "msg-7", hash }, true]);
    assert.equal(picturePath({ channel: "general", message: "msg-7", hash }), "/card-pictures/general/msg-7/" + hash);
    for (const bad of [{ channel: "a/b", message: "msg-7", hash }, { channel: "a", message: "msg-0", hash }, { channel: "a", message: "msg-7", hash: "x" }, { channel: "a", message: "msg-7", hash, more: 1 }])
        assert.equal(picturePath(bad), undefined, JSON.stringify(bad));
    const box = ui => ui.all(({ props }) => props.className === "ic-link-picture").map(({ props }) => JSON.stringify(props.style));
    const size = '{"inlineSize":80,"blockSize":40}';
    for (const [state, sizes] of [["waiting", [size]], ["missing", []], ["failed", []]]) {
        const ui = view({ state }, false);
        assert.deepEqual([images(ui).length, box(ui)], [0, sizes], state);
        assert.equal(ui.all(({ type }) => type === "discord-link").length, 1);
    }
    // A host without emoji pictures, or an older view of it.
    assert.equal(images(shown([{ ...card, picture: thumbnail }])).length, 0);
});

test("Discord's setting for previews of links hides the card", () => {
    const cards = setting => shown([card], setting).all(({ type }) => type === "discord-link").length;
    assert.deepEqual([true, undefined, "gone", false].map(cards), [1, 1, 1, 0]);

    // The list has one stop for Tab, also when the setting brings cards back.
    let setting = false, limited = 0;
    const ui = shown([card], undefined, { limitTabs: () => { limited++; }, setting: () => setting });
    const before = limited;
    setting = true;
    ui.draw();
    assert.equal(limited, before + 1);
});

test("a link that gets a card is one that members can click", async () => {
    const cases = JSON.parse(await readFile(new URL("../../../packages/protocol/link-vectors.json", import.meta.url), "utf8"));
    const linked = cases.filter(({ link }) => link);
    assert.ok(linked.length > 10);
    for (const { text, link } of linked) {
        assert.ok(plainMarkup(text, true).includes(link), text);
        assert.deepEqual(parseLinkCards([embed({ url: link })])[0].url, link);
    }
});
