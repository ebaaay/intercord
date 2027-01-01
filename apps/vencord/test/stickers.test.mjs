import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
    alice, answering, BadRequestResponse, base, encodeBody, expressions, fail, FullResponse, guild, guildId, id, NotFoundResponse, origin, picture, readMemberDirectory,
    resolveCommunity, send, signedIn
} from "./expressionsFixture.mjs";
import { directoryHost } from "./memberDirectoryHost.mjs";

const { parseSent, parseStickerIds, stickerNames } = expressions;
const data = picture(320).toString("base64"), hash = "b".repeat(32);
const words = { name: "Retro cat", tags: "🐱", description: "A cat that waves" };
const row = (sticker, more) => ({ id: sticker, type: 2, format_type: 1, available: true, guild_id: guildId, ...words, ...more });

test("stickers and the banner use Discord's requests, and only an upload may take long", async () => {
    const answers = [[row("1", { user: { id: "11", username: "ann.reef", global_name: "Ann" } }), row("2", { description: null })], row("3"), row("4", { description: null }),
        row("3"), undefined, { id: guildId, banner: hash }, { id: guildId, banner: null }];
    const { act, requests } = await signedIn(() => answers.shift());
    assert.deepEqual(await act({ action: "stickers" }), { state: "stickers", stickers: [
        { id: "1", ...words, user: { id: "11", name: "Ann" } }, { id: "2", ...words, description: null }
    ] });
    assert.deepEqual(await act({ action: "addSticker", words, data }), { state: "saved", sticker: { id: "3", ...words } });
    assert.equal((await act({ action: "addSticker", words: { ...words, description: null }, data })).sticker.id, "4");
    assert.equal((await act({ action: "editSticker", id: "3", words })).state, "saved");
    assert.deepEqual(await act({ action: "deleteSticker", id: "3" }), { state: "saved" });
    assert.deepEqual(await act({ action: "banner", picture: { type: "image/png", data } }), { state: "saved", banner: hash });
    assert.deepEqual(await act({ action: "banner", picture: null }), { state: "saved", banner: null });
    const { description, ...rest } = words;
    assert.deepEqual(requests, [
        ["GET", guild + "/stickers", undefined, false],
        ["POST", guild + "/stickers", { ...rest, description, file: data }, true],
        ["POST", guild + "/stickers", { ...rest, file: data }, true],
        ["PATCH", guild + "/stickers/3", words, false],
        ["DELETE", guild + "/stickers/3", undefined, false],
        ["PATCH", guild, { banner: "data:image/png;base64," + data }, true],
        ["PATCH", guild, { banner: null }, false]
    ]);
});

test("nothing wrong is sent as a sticker or a banner", async () => {
    const { act, requests, state, picture: load } = await signedIn(assert.fail);
    const add = change => ({ action: "addSticker", words: { ...words, ...change }, data });
    for (const bad of [
        add({ name: "a" }), add({ name: "a".repeat(31) }), add({ name: " cat" }), add({ name: "a\r\nb" }), add({ tags: "" }), add({ tags: "a".repeat(201) }),
        add({ description: "" }), add({ description: "a" }), add({ description: "a".repeat(101) }), add({ description: undefined }), add({ more: "x" }),
        { action: "addSticker", words, data: picture(321).toString("base64") }, { action: "addSticker", words, data: picture(64, 64, { size: 524_288 }).toString("base64") },
        { action: "addSticker", words, data: picture(64, 64, { animated: true }).toString("base64") }, { action: "addSticker", words },
        { action: "editSticker", id: "../1", words }, { action: "editSticker", id: "1", words: { name: "ab" } }, { action: "deleteSticker", id: "0" },
        { action: "banner" }, { action: "banner", picture: { type: "image/gif", data } }, { action: "banner", picture: { type: "image/jpeg", data } },
        { action: "banner", picture: { type: "image/png", data: picture(513).toString("base64") } }
    ]) assert.deepEqual(await act(bad), { state: "invalid" }, JSON.stringify(bad).slice(0, 90));
    for (const bad of [{ sticker: "01" }, { sticker: "1/.." }, { sticker: "1", emoji: "1" }, { banner: "a" }, { banner: "../" + "a".repeat(29) }]) assert.equal(await load(bad), undefined);
    assert.deepEqual([requests.length, state()], [0, "active"]);
});

test("an answer about another sticker or banner stays unclear", async () => {
    const edit = { action: "editSticker", id: "1", words }, list = { action: "stickers" };
    for (const [action, answer] of [
        [list, {}], [list, [row("1"), row("1")]], [list, [row("1", { type: 1 })]], [list, [row("1", { format_type: 3 })]], [list, [row("1", { available: false })]],
        [list, [row("1", { name: "a\u202eb" })]], [list, [row("1", { tags: "" })]], [list, [row("1", { description: "" })]], [list, [row("1", { user: { id: "x", username: "a" } })]],
        [list, Array.from({ length: 61 }, (_, n) => row(String(n + 1)))], [edit, row("2")], [edit, row("1", { name: "Other" })], [{ action: "addSticker", words, data }, row("1", { description: null })],
        [{ action: "deleteSticker", id: "1" }, {}], [{ action: "banner", picture: null }, { id: guildId, banner: hash }], [{ action: "banner", picture: null }, { id: "1", banner: null }],
        [{ action: "banner", picture: { type: "image/png", data } }, { id: guildId, banner: null }], [{ action: "banner", picture: { type: "image/png", data } }, { id: guildId, banner: "x" }]
    ]) assert.deepEqual(await (await signedIn(() => answer)).act(action), { state: "unclear" }, JSON.stringify([action, answer]).slice(0, 120));
});

test("a new sticker leaves as Discord's form, and everything else as JSON", () => {
    const { type, content } = encodeBody({ method: "POST", path: guild + "/stickers", body: { ...words, file: data } });
    const boundary = /^multipart\/form-data; boundary=([\w-]{1,70})$/.exec(type)[1];
    const parts = content.toString("latin1").split("--" + boundary);
    assert.deepEqual([parts.length, parts[0], parts.at(-1)], [6, "", "--\r\n"]);
    const fields = Object.fromEntries(parts.slice(1, -1).map(part => {
        const [head, ...body] = part.slice(2, -2).split("\r\n\r\n");
        return [/name="(\w+)"/.exec(head)[1], Buffer.from(body.join("\r\n\r\n"), "latin1")];
    }));
    assert.deepEqual(Object.keys(fields), ["name", "tags", "description", "file"]);
    assert.deepEqual(["name", "tags", "description"].map(name => fields[name].toString()), Object.values(words));
    assert.ok(fields.file.equals(picture(320)));
    assert.deepEqual(encodeBody({ method: "PATCH", path: guild + "/stickers/1", body: words }), { type: "application/json", content: JSON.stringify(words) });
    assert.equal(encodeBody({ method: "GET", path: guild + "/stickers" }), undefined);
});

test("the transport takes a sticker and a banner within their own limits, a banner only with its hash", async t => {
    const type = { "content-type": "image/png" }, large = picture(320, 320, { size: 400_000 }), name = createHash("sha256").update(large).digest("hex").slice(0, 32);
    answering(t, 200, type, large);
    for (const path of ["/stickers/1", "/banner/" + name]) assert.equal((await send("GET", base + path)).data, large.toString("base64"));
    for (const path of ["/emojis/1", "/banner/" + hash, "/stickers", "/banner"]) await assert.rejects(send("GET", base + path));
    answering(t, 200, type, picture(321));
    await assert.rejects(send("GET", base + "/stickers/1"));
    answering(t, 200, type, picture(64, 64, { size: 524_288 }));
    await assert.rejects(send("GET", base + "/stickers/1"));
});

test("a new sticker is an answer of 201, and only Discord's number for a full list says full", async t => {
    const json = { "content-type": "application/json" };
    answering(t, 201, json, Buffer.from(JSON.stringify(row("1"))));
    assert.equal((await send("POST", guild + "/stickers")).id, "1");
    answering(t, 400, json, Buffer.from('{"code":30039}'));
    await assert.rejects(send("POST", guild + "/stickers"), FullResponse);
    await assert.rejects(send("POST", guild + "/emojis"), error => error.constructor === BadRequestResponse);
    answering(t, 400, json, Buffer.from('{"code":30008}'));
    await assert.rejects(send("POST", guild + "/stickers"), error => error.constructor === BadRequestResponse);
});

test("pictures of stickers and the banner come from this community only", async () => {
    const image = { type: "image/png", data }, loaded = await signedIn(() => image);
    for (const name of [{ sticker: "1" }, { banner: hash }]) assert.equal(await loaded.picture(name), image);
    assert.deepEqual(loaded.requests.map(([method, path]) => method + " " + path), ["GET " + base + "/stickers/1", "GET " + base + "/banner/" + hash]);
    await loaded.picture({ emoji: "1" });
    assert.deepEqual(loaded.limits, [524_288, 524_288, 262_144], "each kind has its own limit");
    assert.equal(await (await signedIn(fail(new NotFoundResponse()))).picture({ sticker: "1" }), "missing");
});

test("the stickers of a message are one to three different ones with sound names", () => {
    const cat = { id: "1", name: "Retro cat" }, dog = { id: "2", name: "Dog" };
    assert.deepEqual(parseSent([cat, dog]), [cat, dog]);
    assert.equal(stickerNames([cat, dog]), ":Retro cat: :Dog:");
    for (const bad of [undefined, {}, [], [cat, cat], [cat, dog, { id: "3", name: "Owl" }, { id: "4", name: "Fox" }], [{ ...cat, url: "https://x" }], [{ id: "1" }],
        [{ id: "x", name: "Cat" }], [{ id: "1", name: "a\nb" }], [{ id: "1", name: "a" }]]) assert.throws(() => parseSent(bad), JSON.stringify(bad));
    for (const bad of ["1", [], ["1", "1"], ["1", "2", "3", "4"], [1], ["0"]]) assert.throws(() => parseStickerIds(bad));
});

// Rust and Elixir do not count U+FEFF as a space, so a host can store it at either end.
test("a name that the host takes never hides the messages beside it", () => {
    for (const name of ["\u{feff}Cat", "Cat\u{feff}"]) assert.deepEqual(parseSent([{ id: "1", name }]), [{ id: "1", name }]);
    for (const name of [" Cat", "Cat ", "\u{a0}Cat", "Cat\u{3000}", "\u{feff}\u{feff}"]) assert.throws(() => parseSent([{ id: "1", name }]));
});

test("the metadata offers stickers and the banner each with its exact capability", async () => {
    const one = { version: 1 }, full = {
        id, name: "Retro", membership: { version: 1, direct: true }, historyPagination: one, memberMessageActions: one, memberDirectory: one, memberMentions: one,
        memberDiscordApi: { version: 1, guildId }, memberStickers: { version: 1, change: true }, memberBanner: { version: 1, change: false }
    };
    const offered = async change => (await resolveCommunity("intercord.test/retro", async (_host, path) =>
        path.startsWith("/.well-known") ? { version: 1, origin, default: "retro", communities: { retro: id } } : { ...full, ...change })).expressions;
    assert.deepEqual(await offered({}), { guildId, stickers: { change: true }, banner: { change: false } });
    assert.deepEqual(await offered({ memberStickers: { version: 1 } }), { guildId, banner: { change: false } });
    assert.deepEqual(await offered({ memberBanner: { version: 1, change: true, size: 1 } }), { guildId, stickers: { change: true } });
    assert.equal(await offered({ memberStickers: undefined, memberBanner: undefined }), undefined);
});

test("the directory names the banner, and a wrong name refuses it", async () => {
    const host = directoryHost();
    host.members = [{ id: alice, roleIds: [] }];
    host.head.owner = alice;
    const read = async banner => {
        host.head = { ...host.head, banner };
        return (await readMemberDirectory(undefined, async () => host.answer())).directory;
    };
    assert.equal((await read(hash)).banner, hash);
    assert.equal((await read(null)).banner, null);
    assert.ok(!("banner" in await read(undefined)));
    for (const bad of ["", "../x", 1, hash + "0"]) await assert.rejects(read(bad), /banner/);
});
