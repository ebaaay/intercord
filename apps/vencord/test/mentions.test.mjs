import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";
import { directoryHost, everyone } from "./memberDirectoryHost.mjs";

const hooks = registerHooks({ resolve(name, context, next) { return next(/^\.\/\w+$/.test(name) ? name + ".ts" : name, context); } });
const { mentionDraft, mentionNames, mentionsReader, mentionWire, namedText, parseMentions, pickMention, suggestMentions } = await import("../plugin/mentions.ts");
const { parseMessagePage } = await import("../plugin/chat.ts");
const { changeDraft, deliverDraft } = await import("../plugin/draft.ts");
const { keepDrafts, keptDrafts } = await import("../plugin/draftStore.ts");
const { readMemberDirectory } = await import("../plugin/memberDirectory.ts");
const { refreshHistory } = await import("../plugin/historySync.ts");
hooks.deregister();

const [alice, bob] = ["m_" + "a".repeat(43), "m_" + "b".repeat(43)];
const ann = { id: alice, discordId: "11", name: "Ann", role: "", color: "", roleIds: ["mods"], profile: { username: "ann.reef", global_name: "Ann" } };
const bo = { id: bob, discordId: "12", name: "Bó Marsh", role: "", color: "", roleIds: [], profile: { username: "tide" } };
const role = (id, discordId, name, color = null) => ({ id, discordId, name, color, position: 1, hoist: false });
const roles = [role("mods", "21", "Reef Guard", "#ff8800"), role("other", "22", "Reef Guard"), role("everyone", "23", "@everyone")];
const names = mentionNames({ members: [ann, bo], roles }, alice);

test("plain text shows names, neutral ones for whoever is unknown, and leaves code alone", () => {
    assert.equal(namedText("<@11> <@!12> <@&21> <@99> <@&99> <@&23>", names), "@Ann @Bó Marsh @Reef Guard @Unknown member @Unknown role @Unknown role");
    for (const code of ["`<@11>`", "```\n<@11>```", "``<@11> ` x``", "`a```<@11>```"]) assert.ok(namedText(code, names).includes("<@11>"), code);
    // Without its other half, or after a backslash, a backtick hides nothing.
    for (const [text, shown] of [["` <@11>", "` @Ann"], ["\\`<@11>`", "\\`@Ann`"], ["`a` <@11> `b`", "`a` @Ann `b`"]]) assert.equal(namedText(text, names), shown);
    assert.equal(namedText("<@11>", undefined), "<@11>", "an older host stays as it was");
    // A name is never read as a mention or replaced again.
    const odd = mentionNames({ members: [{ ...ann, name: "<@12>" }, bo] });
    assert.equal(namedText("<@11>", odd), "@<@12>");
});

test("only what the host says mentions the reader", () => {
    const mentions = more => ({ everyone: false, members: [], roles: [], ...more });
    for (const [value, expected] of [[undefined, false], [mentions({ everyone: true }), true], [mentions({ members: [alice] }), true], [mentions({ members: [bob] }), false],
        [mentions({ roles: ["mods"] }), true], [mentions({ roles: ["other"] }), false]]) assert.equal(mentionsReader(value, names), expected);
    assert.equal(mentionsReader(mentions({ everyone: true }), mentionNames({ members: [ann] }, bob)), false, "whoever is not in the directory is nobody");
});

test("a picked name is sent as its ID, and a text that only looks like it is not", () => {
    const picked = [];
    assert.equal(pickMention(picked, "Ann", "<@11>").label, "@Ann");
    assert.equal(pickMention(picked, "Ann", "<@11>").label, "@Ann");
    assert.equal(pickMention(picked, "Reef Guard", "<@&21>").label, "@Reef Guard");
    assert.equal(pickMention(picked, "Reef Guard", "<@&22>").label, "@Reef Guard (2)", "another role with the same name");
    assert.equal(pickMention(picked, "a`b\\c", "<@13>").label, "@abc");
    assert.equal(picked.length, 4);
    assert.equal(mentionWire("@Ann, @Reef Guard (2) and @Reef Guard: `@Ann` @Anna @annex @Ann's @Ann好", picked),
        "<@11>, <@&22> and <@&21>: `@Ann` @Anna @annex <@11>'s <@11>好");
    assert.equal(mentionWire("@Ann"), "@Ann", "nobody picked anybody");
    // Endings of a language that writes them without a space.
    assert.equal(mentionWire("@민수님 @민수", [{ label: "@민수", token: "<@14>" }]), "<@14>님 <@14>");
    // A role with the name of everyone does not take the text for everyone.
    const reserved = [];
    assert.equal(pickMention(reserved, "everyone", "<@&24>").label, "@everyone (2)");
    assert.equal(pickMention(reserved, "here", "<@&25>").label, "@here (2)");
    assert.equal(mentionWire("@everyone @everyone (2) @here", reserved), "@everyone <@&24> @here");
});

test("an edit shows names and gives back exactly the text it started with", () => {
    for (const [text, shown] of [
        ["hi <@11> and <@&21>, @everyone", "hi @Ann and @Reef Guard, @everyone"], ["<@11> `<@11>`", "@Ann `<@11>`"], ["<@99> <@11>", "<@99> @Ann"],
        ["<@&21> <@&22>", "@Reef Guard @Reef Guard (2)"],
        // The written name would become a mention, or the older form would be lost.
        ["@Ann <@11>", "@Ann <@11>"], ["<@11>s", "<@11>s"], ["<@11> <@!11>", "@Ann @Ann (2)"]
    ]) {
        const draft = mentionDraft(text, names);
        assert.equal(draft.text, shown);
        assert.equal(mentionWire(draft.text, draft.picked), text);
    }
    assert.deepEqual(mentionDraft("<@11>", undefined), { text: "<@11>", picked: [] });
});

test("suggestions follow the right to mention everyone, the last writers and the start of a name", () => {
    const list = (query, all, recent) => suggestMentions(query, names, all, recent).map(({ name, token }) => token ?? name);
    assert.deepEqual(list("", false), ["<@11>", "<@12>"]);
    assert.deepEqual(list("", false, [bob]), ["<@12>", "<@11>"]);
    assert.deepEqual(list("", true), ["<@11>", "<@12>", "everyone", "<@&21>", "<@&22>"]);
    assert.deepEqual(list("reef", false), ["<@11>"], "a user name matches from its second word");
    assert.deepEqual(list("reef", true), ["<@11>", "<@&21>", "<@&22>"]);
    assert.deepEqual([list("BO", true), list("mar", true), list("ev", true), list("ev", false), list("guard", true)], [["<@12>"], ["<@12>"], ["everyone"], [], []]);
    const crowd = Array.from({ length: 30 }, (_, i) => ({ ...ann, id: "m" + i, discordId: String(100 + i), name: "Crab " + i }));
    assert.equal(suggestMentions("", mentionNames({ members: [...crowd, { ...bo, discordId: undefined }], roles }), true).length, 10);
    assert.deepEqual(suggestMentions("b", mentionNames({ members: [{ ...bo, discordId: undefined }] }), true), [], "without an ID nobody can be mentioned");
});

test("a page carries mentions only in their exact form and only if asked for", () => {
    const good = { everyone: true, members: [alice, bob].sort(), roles: ["mods"] };
    const row = { id: "msg-1", authorId: alice, content: "x", createdAt: "2026-12-01T12:00:00.000Z", mentions: good };
    const page = message => ({ messages: [message], authors: [alice], nextCursor: null, canManage: false, change: "0", updated: [], deleted: [], reset: false });
    assert.deepEqual(parseMessagePage(page(row), undefined, undefined, false, false, true).messages, [row]);
    assert.throws(() => parseMessagePage(page(row)));
    for (const bad of [null, [], {}, { ...good, here: true }, { ...good, everyone: 1 }, { ...good, members: [bob, alice].sort().reverse() }, { ...good, members: [alice, alice] },
        { ...good, members: ["11"] }, { ...good, roles: ["everyone"] }, { ...good, roles: ["a b"] }, { everyone: false, members: [], roles: [] }]) {
        assert.throws(() => parseMentions(bad), /Invalid mentions/, JSON.stringify(bad));
    }
    const plain = { ...row, mentions: undefined };
    assert.equal(refreshHistory([plain], [row], false)[0], row, "a row that only gained a mention is drawn again");
});

test("the directory asks for role IDs only for a host with mentions", async () => {
    const host = directoryHost(), asked = [];
    host.members = [{ id: alice, roleIds: [], discordId: "11" }];
    host.head = { ...host.head, owner: alice, roles: [{ ...everyone, discordId: "23" }, { id: "mods", name: "Mods", position: 1, color: null, hoist: false, discordId: "21" }] };
    host.head.channels = [{ ...host.head.channels[0], canMentionAll: true }];
    const read = (held, on) => readMemberDirectory(held, query => {
        asked.push(query);
        return host.answer(new URLSearchParams(query).get("known") ?? undefined);
    }, undefined, on);
    const { state, directory } = await read(undefined, true);
    assert.equal(directory.roles[0].discordId, "21");
    assert.equal(directory.channels[0].canMentionAll, true);
    await read(state, true);
    await read(undefined, false);
    assert.match(asked.join(" "), /^\?roleIds=true \?known=[\w-]{1056}&roleIds=true $/);
    host.head.roles[0].discordId = "21";
    await assert.rejects(read(undefined, true), /duplicate/);
});

test("a draft keeps its mentions after a refused send, a lost session and a change of channel", async () => {
    const picked = [{ label: "@Ann", token: "<@11>" }], reply = { id: "msg-1", authorId: bob };
    let draft = { text: "@Ann", picked, reply, quiet: true };
    const update = change => { draft = typeof change === "function" ? change(draft) : change; };
    assert.equal(await deliverDraft(draft, update, async () => { throw new Error("Unexpected HTTP status 403"); }), false);
    assert.deepEqual([draft.picked, draft.quiet, draft.refused], [picked, true, true]);
    draft = changeDraft(draft, "@Ann!", reply);
    assert.deepEqual([draft.picked, draft.quiet], [picked, true]);
    assert.equal(changeDraft(draft, "@Ann!", { ...reply, id: "msg-2" }).quiet, undefined, "the next reply starts with the mention on");
    assert.equal(changeDraft(draft, "@Ann!", reply, false).quiet, undefined);
    const place = { accountId: "1", address: "c.test", origin: "https://c.test", id: "r" };
    keepDrafts(place, new Map([["general", { text: "@Ann", picked }]]));
    assert.deepEqual(keptDrafts(place).get("general"), { text: "@Ann", picked });
});

// As much of Discord's parser as these rules need: code first, then one rule after another.
function parser(rules) {
    const order = [["inlineCode", { match: text => /^`([^`]+)`/.exec(text), parse: ([, content]) => ({ type: "inlineCode", content }), react: ({ content }) => "[" + content + "]" }],
        ["roleMention", rules.roleMention], ["mention", rules.mention],
        ["text", { match: text => /^[^<@`]+|^./su.exec(text), parse: ([content]) => ({ type: "text", content }), react: ({ content }) => content }]];
    return (text, _inline, state) => {
        const out = [];
        while (text) {
            const [name, rule, found] = order.map(([name, rule]) => [name, rule, rule.match(text)]).find(([, , found]) => found);
            const node = rule.parse(found, undefined, state);
            out.push(node.type === name ? rule.react(node, undefined, { ...state, key: out.length }) : node.content);
            text = text.slice(found[0].length);
        }
        return out;
    };
}

test("a row draws pills for what takes effect, plain names for the rest, and never asks Discord's rules", () => {
    const ui = createRuntime();
    const fail = () => assert.fail("Discord's rule ran");
    const defaultRules = { mention: { match: fail, parse: fail, react: fail }, roleMention: { match: fail, parse: fail, react: fail } };
    const { mentionContent } = ui.load("MentionText.tsx", "mentionContent", { Parser: { defaultRules, reactParserFor: parser } });
    const show = (text, mentions) => {
        ui.render(() => ui.element("p", {}, ...mentionContent(text, text, names, mentions, { channelId: "1", messageId: "2" })), {});
        return [ui.text(), ui.all(({ type }) => type === "span").map(node => ui.text(node))];
    };
    const text = "<@11> <@99> <@&21> @everyone @here `<@11>`";
    const shown = "@Ann @Unknown member @Reef Guard @everyone @here [<@11>]";
    assert.deepEqual(show(text), [shown, ["@Ann", "@Unknown member"]]);
    assert.deepEqual(show(text, { everyone: true, members: [], roles: ["mods"] }), [shown, ["@Ann", "@Unknown member", "@Reef Guard", "@everyone"]]);
    assert.equal(ui.all(({ type }) => type === "span")[2].props.style["--ic-mention"], "#ff8800");
    // Somebody writes the name of another as text: it is no pill.
    assert.deepEqual(show("@Ann"), ["@Ann", []]);

    const broken = createRuntime().load("MentionText.tsx", "mentionContent", { Parser: { get defaultRules() { throw new Error("changed"); } } });
    assert.equal(broken.mentionContent("x", "<@11> <@99>", names, undefined, {}), "@Ann @Unknown member");
});

test("the row marks a mention of the reader, and an older host keeps its row", () => {
    const ui = createRuntime(), records = [];
    const { useRecord } = ui.load("DiscordMessage.tsx", "useRecord", {
        findByCodeLazy: code => code === ".createFromServer(" ? fields => { const record = { ...fields }; records.push(record); return record; } : () => ({}),
        getUserSettingLazy: () => ({}), getIntlMessage: key => key, mentionContent: text => "drawn " + text
    });
    const ids = { message: () => "9", member: () => "8" }, message = { id: "msg-1", authorId: bob, content: "<@11> <#5>", mentions: { everyone: false, members: [alice], roles: [] } };
    const record = (...args) => {
        ui.render(() => { useRecord(ids, { id: "1" }, message, bo, ...args); return null; }, {});
        return records.pop();
    };
    const row = record(names, "row");
    assert.equal(row.mentioned, true);
    assert.equal(row.customRenderedContent.content, "drawn <@11> <\u200b#5>", "only mentions reach the rule");
    assert.doesNotMatch(row.content, /<@/);
    assert.equal(record(mentionNames({ members: [ann, bo], roles }, bob), "row").mentioned, false);
    const quote = record(names, "quote");
    assert.deepEqual([quote.content, quote.mentioned, quote.customRenderedContent], ["@Ann <\u200b#5>", undefined, undefined]);
    const old = record(undefined, "row");
    assert.deepEqual(Object.keys(old).filter(key => key === "mentioned" || key === "customRenderedContent"), []);
});

test("pins and search results show names", async () => {
    const ui = createRuntime();
    const { Preview } = ui.load("PinsPopout.tsx", "Preview", { MemberAvatar: () => null });
    ui.render(Preview, { message: { id: "msg-1", authorId: bob, content: "<@11>", createdAt: "2026-12-01T12:00:00.000Z" }, people: [bo], names });
    assert.match(ui.text(), /@Ann$/);

    const search = createRuntime();
    let result;
    const { useMemberSearch } = search.load("SearchPanel.tsx", "useMemberSearch", {
        memberSearch: async () => ({ messages: [{ id: "msg-1", channel: "general", authorId: bob, content: "to <@11>", createdAt: "2026-12-01T12:00:00.000Z" }], next: null })
    });
    const room = { names, session: { visit: "v" }, channel: { id: "general" }, server: { origin: "o", id: "r", memberSearch: { version: 1 }, members: [bo], channels: [{ id: "general", name: "general", type: "text" }] } };
    search.render(() => { result = useMemberSearch(room, []); return result.panel; }, {});
    result.submit({ content: "to" });
    await search.settle();
    assert.match(search.text(), /to @Ann/);
});

test("the inline editor shows names, saves IDs and keeps an untouched text", async () => {
    const ui = createRuntime(), saved = [];
    let closed = 0;
    const { InlineEdit } = ui.load("DiscordMessage.tsx", "InlineEdit", { getUserSettingLazy: () => ({}), getIntlMessage: key => key, TextArea: "textarea", escapeFirst: () => () => {} });
    const message = { id: "msg-1", authorId: alice, content: "hi <@12> and <@99>" };
    const show = shown => ui.render(InlineEdit, { message, names: shown, close() { closed++; }, async save(_message, text) { saved.push(text); } });
    const box = () => ui.all(({ type }) => type === "textarea")[0].props;
    show(names);
    assert.equal(box().value, "hi @B\u00f3 Marsh and <@99>");
    await ui.button("SAVE").props.onClick();
    assert.deepEqual([saved, closed], [[], 1]);
    box().onChange(box().value + "!");
    // Somebody is renamed meanwhile. What the text began with stays.
    show(mentionNames({ members: [ann, { ...bo, name: "Tide" }] }));
    await ui.settle();
    await ui.button("SAVE").props.onClick();
    assert.deepEqual(saved, ["hi <@12> and <@99>!"]);
});
