import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

const gap = "\u200b";
// What Discord's parser needs before it makes a link: an unbroken scheme.
const linked = text => [...text.matchAll(/(?:https?|discord|steam):\/\/[^\s<>()]+|<?(?:mailto|tel|sms):[^\s<>()\u200b]+/gi)].map(([link]) => link);

function row(content, parent) {
    const records = [];
    let handled = 0;
    const ui = createRuntime({ globals: { Element: class { static [Symbol.hasInstance] = () => false; } } });
    const { DiscordMessage } = ui.load("DiscordMessage.tsx", "DiscordMessage", {
        DiscordMessage: undefined, getIntlMessage: key => key, getUserSettingLazy: () => ({ useSetting: () => false }),
        findByCodeLazy: code => code === "arguments[0]:window," ? () => false : record => records.push(record.content) && record,
        ChatMessage: ({ intercord }) => intercord.reply ?? null, IconUtils: { getDefaultAvatarURL: () => "" }, Popout: () => null
    });
    const post = (id, text) => ({ id, authorId: "ada", content: text, createdAt: "2026-01-01T10:00:00.000Z" });
    ui.render(DiscordMessage, {
        ids: { message: (_channel, id) => id, member: id => id }, channel: { id: "1" }, find() {}, groupId: "2",
        message: { ...post("2", content), ...parent && { replyTo: "1" } }, parent: parent && post("1", parent), member: { id: "ada", name: "Ada" }
    });
    const [{ props }] = ui.all(({ props }) => props.className === "ic-message");
    // An element inside a link, or inside a quote that holds one.
    const inside = (protocol, quoted) => ({
        closest: selector => selector === "a[href]" ? { protocol, closest: outer => quoted && outer === ".ic-quote" ? {} : null } : null
    });
    return {
        records,
        // Whether Discord's own handler gets this event.
        passes(name, protocol, { quoted = false, ...event } = {}) {
            handled = 0;
            props[name]({ type: name, target: inside(protocol, quoted), nativeEvent: {}, preventDefault() { handled++; }, stopPropagation() { handled++; }, ...event });
            return !handled;
        }
    };
}

test("web links reach Discord's parser, and no other address does", () => {
    const text = "See https://example.org/a?b=mailto:c, [text](http://example.org) and https://name@example.org/ too";
    assert.deepEqual(row(text).records, [text]);
    assert.deepEqual(row("<https://name@example.org/>").records, ["<https://name@example.org/>"]);
    for (const other of ["discord://-/settings", "steam://run/1", "<mailto:ada@example.org>", "[call](tel:123)", "sms:123"])
        assert.deepEqual(linked(row("A " + other).records[0]), [], other);
});

test("Discord's own objects stay text, and only an https invite is a link", () => {
    // An address in angle brackets becomes a mail link even without a scheme.
    for (const text of ["<mailto:ada@example.org>", "<ada@example.org>", "<sms:123>"]) assert.ok(row(text).records[0].startsWith("<" + gap), text);
    for (const text of ["<@123>", "<#123>", "<:smile:123>", "<a:smile:123>", "discord.gg/abc"])
        assert.ok(row(text).records[0].includes(gap), text);
    for (const link of ["https://discord.com/channels/1/2", "https://ptb.discord.com/channels/1/2/3", "http://discordapp.com/channels/@me/2"])
        assert.deepEqual(linked(row(link).records[0]), [], link);
    assert.deepEqual(linked(row("https://discord.gg/abc").records[0]), ["https://discord.gg/abc"]);
    // Two links without a space between them are one token.
    assert.deepEqual(linked(row("https://example.org,https://discord.com/channels/1/2").records[0]).length, 1);
});

test("a quoted message has no links", () => {
    const { records, passes } = row("Yes", "Look at https://example.org");
    assert.deepEqual(records.map(linked), [[], []]);
    assert.equal(passes("onClickCapture", "https:", { quoted: true }), false);
});

test("only clicks on web links reach Discord's handler with its warning", () => {
    const { passes } = row("https://example.org");
    for (const name of ["onClickCapture", "onAuxClickCapture"]) {
        assert.equal(passes(name, "https:"), true);
        assert.equal(passes(name, "http:"), true);
        for (const protocol of ["javascript:", "data:", "file:", "discord:", "blob:"]) assert.equal(passes(name, protocol), false, protocol);
    }
    assert.equal(passes("onKeyDownCapture", "https:", { key: "Enter" }), true);
    assert.equal(passes("onKeyDownCapture", "discord:", { key: "Enter" }), false);
});
