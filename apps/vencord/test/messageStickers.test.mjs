import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { address, alice, aliceVisit, base, fixture, id, native, origin } from "./desktopFixture.mjs";
import { directoryHost } from "./memberDirectoryHost.mjs";

const hooks = registerHooks({ resolve: (name, context, next) => next(/^\.\/\w+$/.test(name) ? name + ".ts" : name, context) });
const { parseMessagePage } = await import("../plugin/chat.ts");
const { parsePins } = await import("../plugin/membershipPins.ts");
const { searchPage, searchRequests } = await import("../plugin/membershipSearch.ts");
const { chatRequests } = await import("../plugin/membershipChat.ts");
const { refreshHistory } = await import("../plugin/historySync.ts");
hooks.deregister();

const time = "2026-12-01T12:00:00.000Z", later = "2026-12-01T12:05:00.000Z";
const cat = { id: "1", name: "Retro cat" }, dog = { id: "2", name: "Dog" };
const row = (number, more) => ({ id: "msg-" + number, authorId: alice, content: "text", createdAt: time, ...more });
const only = row(2, { content: "", stickers: [cat] }), both = row(3, { stickers: [cat, dog] });
const page = messages => ({ messages, authors: [alice], nextCursor: null, canManage: false, change: "0", updated: [], deleted: [], reset: false });

async function signedIn(t, options) {
    const host = directoryHost();
    host.members = [{ id: alice, roleIds: [], discordId: "11" }];
    host.head = { ...host.head, owner: alice };
    const served = fixture(t, {
        historyPagination: true, messageAttachments: () => assert.fail("old route"), memberMentions: true,
        directory: ({ path }) => [200, host.answer(new URL(path, origin).searchParams.get("known") ?? undefined)], ...options
    });
    const event = { sender: new EventEmitter() }, room = [address, origin, id, "general"];
    const wait = async state => {
        for (let i = 0; i < 40 && (await native.status(event, aliceVisit)).state !== state; i++) await setImmediate();
        assert.equal((await native.status(event, aliceVisit)).state, state);
    };
    await native.observe(event, aliceVisit, "101", address);
    await native.signIn(event, aliceVisit, origin, id);
    await wait("inactive");
    await native.join(event, aliceVisit, origin, id);
    await wait("active");
    const community = await native.community(event, address, aliceVisit), before = served.requests.length;
    return {
        community, sent: () => served.requests.slice(before).map(({ method, path, body }) => [method, path.replace(base + "/channels/general/", ""), body])
            .filter(([, path]) => !path.includes("/directory")),
        history: () => native.history(event, ...room, aliceVisit), pins: before => native.pins(event, ...room, aliceVisit, before),
        send: (content, stickers, files, reply) => native.send(event, ...room, content, "n", reply, undefined, aliceVisit, files, undefined, stickers),
        edit: content => native.edit(event, ...room, "msg-2", content, undefined, aliceVisit, "n")
    };
}

test("a page, pins and a search show stickers only if they were asked for", () => {
    const shown = doc => parseMessagePage(doc, undefined, undefined, false, false, false, false, undefined, true).messages;
    assert.deepEqual(shown(page([only, both])), [only, both]);
    assert.throws(() => parseMessagePage(page([both])), /Invalid/);
    const pins = { pins: [{ pinnedAt: later, by: alice, message: only }], more: false };
    assert.deepEqual(parsePins(pins, undefined, true).pins[0].message, only);
    assert.throws(() => parsePins(pins));
    const hits = { messages: [{ ...only, channel: "general" }], next: null, atLeast: false, total: 1 };
    assert.deepEqual(searchPage(hits, { with: ["stickers"] }).messages, [{ ...only, channel: "general" }]);
    assert.throws(() => searchPage(hits, {}));
    for (const bad of [row(2, { content: "" }), row(2, { stickers: [] }), row(2, { content: "", stickers: [{ ...cat, url: "https://x" }] }), row(2, { content: " ", stickers: [cat] }),
        row(2, { content: null, stickers: [cat] }), row(2, { stickers: [cat, cat] })]) assert.throws(() => shown(page([bad])), JSON.stringify(bad));
});

test("a message goes out with its stickers, with or without a text and with a reply", async t => {
    const answers = [only, both, row(4, { content: "", stickers: [cat] }), row(5, { content: "", stickers: [cat], replyTo: "msg-2" })];
    const member = await signedIn(t, { stickers: true, memberMessages: ({ method }) => [200, method === "GET" ? page([only]) : answers.shift()] });
    assert.deepEqual(member.community.memberMessageStickers, { version: 1 });
    assert.deepEqual((await member.history()).messages, [only]);
    assert.deepEqual(await member.send("", ["1"]), only);
    assert.deepEqual(await member.send("text", ["1", "2"]), both);
    assert.equal((await member.send(":Retro cat:", ["1"])).content, "", "the names alone count as no text");
    assert.equal((await member.send("", ["1"], undefined, "msg-2")).replyTo, "msg-2");
    assert.deepEqual(member.sent(), [
        ["GET", "messages?with=mentions,stickers", undefined], ["POST", "messages", { content: "", nonce: "n", stickers: ["1"] }],
        ["POST", "messages", { content: "text", nonce: "n", stickers: ["1", "2"] }], ["POST", "messages", { content: ":Retro cat:", nonce: "n", stickers: ["1"] }],
        ["POST", "messages", { content: "", nonce: "n", stickers: ["1"], replyTo: "msg-2" }]
    ]);
});

test("an answer with other stickers or none is no delivery", async t => {
    let answer;
    const member = await signedIn(t, { stickers: true, memberMessages: () => [200, answer] });
    for (answer of [row(2, { stickers: [dog] }), row(2), row(2, { stickers: [cat, dog] }), row(2, { content: "", stickers: [cat] })]) {
        await assert.rejects(member.send("text", ["1"]), /acknowledgement/, JSON.stringify(answer));
    }
    answer = only;
    await assert.rejects(member.send("text"), /acknowledgement/);
});

test("an edit asks for the stickers and may leave only them", async t => {
    const member = await signedIn(t, { stickers: true, memberMessages: () => [200, { ...only, editedAt: later }] });
    assert.deepEqual((await member.edit("")).stickers, [cat]);
    assert.deepEqual(member.sent(), [["PATCH", "messages/msg-2", { content: "", nonce: "n", with: ["stickers"] }]]);
});

test("the pins are asked for with their stickers, also the older ones", async t => {
    const member = await signedIn(t, { stickers: true, memberMessages: () => [200, page([])], memberPins: () => [200, { pins: [{ message: only, pinnedAt: time, by: alice }], more: false }] });
    assert.deepEqual((await member.pins()).pins[0].message.stickers, [cat]);
    await member.pins(later);
    assert.deepEqual(member.sent().map(([, path]) => path.split("?")[1]), ["with=stickers", "with=stickers&before=" + encodeURIComponent(later)]);
});

test("without the capability nothing asks for stickers and none is sent", async t => {
    const member = await signedIn(t, { memberMessages: ({ method }) => [200, method === "GET" ? page([row(2)]) : row(2, { editedAt: later })] });
    assert.equal(member.community.memberMessageStickers, undefined);
    await member.history();
    await member.edit("text");
    await assert.rejects(member.send("text", ["1"]), /unavailable/);
    assert.deepEqual(member.sent(), [["GET", "messages?with=mentions", undefined], ["PATCH", "messages/msg-2", { content: "text", nonce: "n" }]]);
});

test("only sound sticker IDs may leave with a member's session", () => {
    const allowed = (method, path, body) => chatRequests.some(rule => rule.method === method && rule.allows(id, path, body)), messages = base + "/channels/general/messages";
    const post = stickers => allowed("POST", messages, { content: "", nonce: "n", stickers });
    assert.ok(post(["1", "2", "3"]));
    for (const bad of [[], ["1", "1"], ["1", "2", "3", "4"], ["x"], "1", undefined]) assert.equal(post(bad), false, JSON.stringify(bad));
    for (const asked of [["polls"], ["stickers", "polls"], "stickers", []]) assert.equal(allowed("PATCH", messages + "/msg-1", { content: "", nonce: "n", with: asked }), false);
    const search = body => searchRequests.some(rule => rule.allows(id, base + "/search", body));
    assert.ok(search({ content: "cat", with: ["stickers"] }));
    assert.equal(search({ content: "cat", with: ["polls"] }), false);
});

test("a page that brings the stickers of a known message draws it again", () => {
    const old = [row(2, { content: "" })], next = refreshHistory(old, [only], false);
    assert.deepEqual(next, [only]);
    assert.equal(refreshHistory(next, [structuredClone(only)], false), next);
});
