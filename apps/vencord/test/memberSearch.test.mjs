import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const hooks = registerHooks({ resolve: (path, context, next) => next(/^\.\/\w+$/.test(path) ? path + ".ts" : path, context) });
const { createSearch, searchPage, SearchWordsResponse } = await import("../plugin/membershipSearch.ts");
const { UnauthorizedResponse } = await import("../plugin/chat.ts");
const { parseRateLimit, RateLimitedResponse } = await import("../plugin/rateLimit.ts");
const { canJumpToHit, searchQuery } = await import("../plugin/searchQuery.ts");
hooks.deregister();

const author = "m_" + "A".repeat(43);
const now = "2026-12-30T12:00:00.000Z", at = Date.parse(now);
const hit = (channel, id = "msg-2") => ({ channel, id, authorId: author, content: "Words", createdAt: now });
const cursor = { channel: "other", message: "msg-2", at };
const empty = { messages: [], next: null, atLeast: false, total: 0 };

test("search filters resolve local names and IDs, and only a loaded result in the open channel offers Jump", () => {
    const members = [{ id: author, name: "Alice F", discordId: "123", profile: { username: "alice_f" } },
        { id: "m_" + "B".repeat(43), name: "Alice" }];
    const channels = [{ id: "general", name: "General", type: "text" }, { id: "voice", name: "Voice", type: "voice" }];
    assert.deepEqual(searchQuery('words from:"Alice F" in:#General', members, channels), { content: "words", author, channel: "general" });
    assert.deepEqual(searchQuery("from:<@123>", members, channels), { author });
    assert.deepEqual(searchQuery("from:Alice F words", members, channels), { author, content: "words" });
    assert.deepEqual(searchQuery("from:@alice_f", members, channels), { author });
    assert.equal(searchQuery('from:Alice F', [...members, { id: "third", name: "Alice F" }], channels), undefined);
    assert.equal(searchQuery("from:Alice F from:Alice", members, channels), undefined);
    for (const input of ["from:nobody words", "in:#voice words", "in:#General", "words in:general in:general"]) {
        assert.equal(searchQuery(input, members, channels), undefined);
    }
    assert.equal(canJumpToHit(hit("general"), "general", [{ id: "msg-2" }]), true);
    assert.equal(canJumpToHit(hit("other"), "general", [{ id: "msg-2" }]), false);
    assert.equal(canJumpToHit(hit("general"), "general", [{ id: "msg-1" }]), false);
});

test("pages allow an empty continuation and refuse wrong channels, duplicate hits and backward cursors", () => {
    assert.deepEqual(searchPage({ ...empty, atLeast: true, next: cursor }, {}), { messages: [], next: cursor });
    const messages = [hit("general"), hit("other")];
    assert.deepEqual(searchPage({ ...empty, messages, total: 2 }, {}).messages.map(row => row.channel), ["general", "other"]);
    assert.throws(() => searchPage({ ...empty, messages: [...messages].reverse(), total: 2 }, {}));
    assert.throws(() => searchPage({ ...empty, messages, total: 2 }, { channel: "general" }));
    assert.throws(() => searchPage({ ...empty, messages: [messages[0], messages[0]], total: 2 }, {}));
    assert.throws(() => searchPage({ ...empty, messages, total: 2 }, { author: "m_" + "B".repeat(43) }));
    assert.throws(() => searchPage({ ...empty, messages, total: 3 }, {}));
    assert.throws(() => searchPage({ ...empty, atLeast: true, next: cursor }, { before: cursor }));
    const full = Array.from({ length: 25 }, (_, i) => hit("other", "msg-" + (26 - i)));
    assert.deepEqual(searchPage({ ...empty, messages: full, total: 26, next: cursor }, {}).next, cursor);
});

test("member transport sends search as a body and returns fixed, serializable refusals", async () => {
    const waits = parseRateLimit({ message: "You are being rate limited.", global: false, retry_after: 1.101 });
    assert.deepEqual(waits, { retryAfterMs: 1101, slowmode: false });
    let response = empty;
    const requests = [];
    let active = true, stopped;
    const { search } = createSearch({
        base: "/v1/communities/retro", currentMember: id => active && id === author, stop: reason => { stopped = reason; },
        async send(request) {
            requests.push(request);
            if (response instanceof Error) throw response;
            return response;
        }
    });
    const fields = { content: "private fixture words", before: cursor };
    assert.deepEqual(await search(author, fields), { messages: [], next: null });
    assert.deepEqual(requests.map(({ method, path, body }) => ({ method, path, body })), [
        { method: "POST", path: "/v1/communities/retro/search", body: fields }
    ]);
    await assert.rejects(search("other", fields));
    await assert.rejects(search(author, { ...fields, before: null }));
    assert.equal(requests.length, 1);
    response = new SearchWordsResponse("The host may send arbitrary text");
    assert.deepEqual(await search(author, fields), { error: "words" });
    response = new RateLimitedResponse(waits);
    assert.deepEqual(await search(author, fields), { wait: 2 });
    response = new UnauthorizedResponse();
    await assert.rejects(search(author, fields));
    assert.equal(stopped, "disconnected");
    response = empty;
    const pending = search(author, fields);
    active = false;
    await assert.rejects(pending);
});

test("the panel follows an empty continuation, shows refusals, and drops results on a directory change", async t => {
    const { createRuntime, modules } = await import("./componentRuntime.mjs");
    const keyboard = modules["./messageKeys"];
    t.after(() => { modules["./messageKeys"] = keyboard; });
    let now = 0, timer, escape, focused = 0, jumped = 0;
    modules["./messageKeys"] = { ...keyboard, escapeFirst(kind, close) {
        assert.equal(kind, "search");
        escape = close;
        return () => { escape = undefined; };
    } };
    const ui = createRuntime({ globals: {
        performance: { now: () => now },
        setTimeout: call => (timer = call),
        clearTimeout: () => { timer = undefined; },
        document: { getElementById(id) { assert.equal(id, "ic-post-msg-1"); return {
            scrollIntoView() { jumped++; }, querySelector() { return null; }
        }; } }
    } });
    const calls = [];
    const responses = [
        { messages: [], next: cursor },
        { messages: [hit("general", "msg-1"), hit("other", "msg-1")], next: cursor },
        { messages: [hit("general", "msg-1")], next: null },
        { messages: [], next: null }, { error: "words" }, { wait: 3 }
    ];
    const { useMemberSearch } = ui.load("SearchPanel.tsx", "useMemberSearch", {
        memberSearch: async (visit, fields) => {
            calls.push({ visit, fields });
            return responses.shift();
        },
        ScrollerAuto: "aside"
    });
    let model;
    const room = {
        session: { visit: "visit" }, channel: { id: "general" },
        server: { origin: "https://intercord.test", id: "retro", catalogRevision: 1, memberSearch: { version: 1 },
            channels: [{ id: "general", name: "general", type: "text" }, { id: "other", name: "other", type: "text" }],
            members: [{ id: author, name: "Alice" }] }
    };
    const Panel = () => (model = useMemberSearch(room, [{ id: "msg-1" }])).panel;
    ui.render(Panel);
    model.submit({ content: "words" });
    await ui.settle();
    assert.match(ui.text(), /No results on this page/);
    assert.match(ui.text(ui.find("Search query")), /words/);
    ui.button("Load more").props.onClick();
    await ui.settle();
    assert.equal(calls[1].visit, "visit");
    assert.deepEqual({ ...calls[1].fields }, { content: "words", before: cursor });
    assert.equal(ui.all(node => node.type === "article").length, 2);
    assert.equal(ui.all(node => node.type === "button" && ui.text(node) === "Jump").length, 1);
    ui.button("Jump").props.onClick();
    assert.equal(jumped, 1);
    ui.button("Load more").props.onClick();
    await ui.settle();
    assert.equal(ui.all(node => node.type === "article").length, 2);
    room.server.catalogRevision++;
    room.server.channels = room.server.channels.slice(0, 1);
    ui.render(Panel);
    assert.equal(ui.all(node => node.type === "article").length, 1);
    model.field.current = { focus() { focused++; } };
    escape();
    await ui.settle();
    assert.equal(ui.find("Search Results"), undefined);
    assert.equal(focused, 1);

    model.submit({ content: "absent" });
    await ui.settle();
    assert.match(ui.text(), /No results found/);
    model.submit({ content: "a b c d e f g h i j k" });
    await ui.settle();
    assert.match(ui.text(), /ten different words/);
    model.submit({ content: "words" });
    await ui.settle();
    assert.match(ui.text(), /Try again in 3 seconds/);
    ui.button("Close").props.onClick();
    await ui.settle();
    assert.equal(focused, 2);
    responses.push({ messages: [], next: null });
    model.submit({ content: "newest", author, channel: "general" });
    await ui.settle();
    assert.equal(calls.length, 6);
    assert.match(ui.text(ui.find("Search query")), /newestFrom AliceIn #general/);
    now = 3000;
    timer();
    await ui.settle();
    assert.equal(calls[6].fields.content, "newest");
    for (const [content, notice] of [["???", /searchable word/], ["あ".repeat(1025), /1,024 characters/]]) {
        model.submit({ content });
        await ui.settle();
        assert.match(ui.text(), notice);
    }
    assert.equal(calls.length, 7);
    responses.push({ wait: 3 });
    model.submit({ content: "limited again" });
    await ui.settle();
    model.submit({ content: "queued before unmount" });
    await ui.settle();
    assert.equal(typeof timer, "function");
    ui.render(() => null);
    assert.equal(timer, undefined);
});

test("only the newest Enter is queued, and a lost channel cannot bring back old work", async () => {
    const { createRuntime } = await import("./componentRuntime.mjs");
    const replies = [];
    const ui = createRuntime();
    const { useMemberSearch } = ui.load("SearchPanel.tsx", "useMemberSearch", {
        memberSearch: (_visit, query) => new Promise(resolve => replies.push({ query, resolve })),
        ScrollerAuto: "aside"
    });
    const general = { id: "general", type: "text" }, other = { id: "other", type: "text" };
    const room = { session: { visit: "visit" }, channel: general,
        server: { memberSearch: { version: 1 }, channels: [general, other], members: [] } };
    let model;
    const Panel = () => (model = useMemberSearch(room, [])).panel;
    ui.render(Panel);
    for (const content of ["first", "second", "newest"]) model.submit({ content });
    await ui.settle();
    assert.equal(replies.length, 1);
    replies[0].resolve({ messages: [{ ...hit("general"), content: "stale hit" }], next: null });
    await ui.settle();
    assert.doesNotMatch(ui.text(), /stale hit/);
    assert.deepEqual(replies.map(row => row.query.content), ["first", "newest"]);
    room.server.channels = [general];
    ui.render(Panel);
    room.server.channels = [general, other];
    ui.render(Panel);
    replies[1].resolve({ messages: [{ ...hit("other"), content: "hidden hit" }], next: null });
    await ui.settle();
    assert.equal(ui.find("Search Results"), undefined);
    model.submit({ content: "fresh" });
    replies[2].resolve({ messages: [hit("missing"), hit("general")], next: null });
    await ui.settle();
    assert.equal(ui.all(node => node.type === "article").length, 1);
    room.server.channels = [general, other, { id: "missing", type: "text" }];
    ui.render(Panel);
    assert.equal(ui.all(node => node.type === "article").length, 1);
    room.session = { visit: "next" };
    ui.render(Panel);
    assert.equal(ui.find("Search Results"), undefined);
    room.server.memberSearch = undefined;
    ui.render(Panel);
    assert.equal(model.enabled, false);
});
