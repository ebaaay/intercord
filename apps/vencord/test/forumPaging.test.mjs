import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import example from "../../../packages/protocol/examples/discovery.json" with { type: "json" };
import { createRuntime, modules } from "./componentRuntime.mjs";

const { BadRequestResponse, createChat, NotFoundResponse, UnauthorizedResponse } = modules["./chat"];
const { parseForumThreadPage, parseMemberForumRequest } = modules["./forum"];
const { prependReplies, refreshThread } = modules["./forumThreadPages"];

const alice = "m_" + "A".repeat(43), at = "2026-01-02T03:04:05.000Z";
const id = example.communities.retro, address = "games.example/retro", path = `/v1/communities/${id}/threads/thread-1`;
const cursor = sequence => {
    const payload = Buffer.alloc(8);
    payload.writeBigUInt64BE(BigInt(sequence));
    return "ftc1." + payload.toString("base64url") + "." + "A".repeat(43);
};
const thread = {
    id: "thread-1", channelId: "help", title: "Long", authorId: alice, tags: [], starterId: "fmsg-2",
    pinned: false, locked: false, archived: false, visibility: "public", createdAt: at, activityAt: at
};
const message = number => ({ id: "fmsg-" + number, authorId: alice, content: "Text " + number, createdAt: at });
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => message(from + index));

// The host's side: the newest 50 below `before`, from replies 3 to `last`.
function serve(last, before = last + 1) {
    const from = Math.max(3, before - 50);
    return { thread, starter: message(2), messages: range(from, before - 1), nextCursor: from > 3 ? cursor(from) : null };
}
const legacy = last => ({ thread, messages: range(2, last) });
const numbers = state => state.replies.map(reply => Number(reply.id.slice(5)));
const sequence = (from, to) => range(from, to).map(reply => Number(reply.id.slice(5)));
const below = token => Number(Buffer.from(token.split(".")[1], "base64url").readBigUInt64BE());

test("pages join without gaps or doubles while replies arrive", () => {
    let last = 207, state = refreshThread(undefined, serve(last));
    while (state.nextCursor) {
        const { nextCursor } = state;
        const page = serve(last, below(nextCursor));
        last += 7;
        state = refreshThread(state, serve(last)); // a live notice before the older page is used
        state = prependReplies(state, nextCursor, page);
        const shown = numbers(state);
        assert.deepEqual(shown, sequence(shown[0], last));
    }
    assert.deepEqual(numbers(state), sequence(3, last));
    assert.deepEqual(refreshThread(state, serve(last)), state);
});

test("a refresh that skipped replies starts again instead of hiding a gap", () => {
    const old = prependReplies(refreshThread(undefined, serve(200)), cursor(151), serve(200, 151));
    assert.deepEqual(numbers(old), sequence(101, 200));
    const reset = refreshThread(old, serve(251));
    assert.deepEqual(numbers(reset), sequence(202, 251));
    assert.equal(reset.nextCursor, cursor(202));
    // An older page that was asked for before the reset no longer fits.
    assert.equal(prependReplies(reset, old.nextCursor, serve(200, 101)), reset);
    assert.deepEqual(numbers(refreshThread(old, serve(250))), sequence(201, 250), "touching is not proof of an unbroken run");
    assert.deepEqual(numbers(refreshThread(old, serve(249))), sequence(101, 249));
});

test("a host without pages keeps the first messages and says when there may be more", () => {
    assert.deepEqual([refreshThread(undefined, legacy(200)).truncated, refreshThread(undefined, legacy(201)).truncated], [false, true]);
    const state = refreshThread(undefined, legacy(4));
    assert.deepEqual([state.starter, numbers(state), state.nextCursor], [message(2), [3, 4], null]);
});

test("a page that could hide, repeat or reorder replies is refused", () => {
    const good = serve(100);
    assert.deepEqual(parseForumThreadPage(good), good);
    assert.deepEqual(parseForumThreadPage(serve(2)).messages, []);
    assert.deepEqual(parseForumThreadPage(serve(100, 51), 51), serve(100, 51));
    for (const [page, before] of [
        [{ ...good, nextCursor: cursor(50) }], [{ ...good, nextCursor: "mhc1" + cursor(51).slice(4) }],
        [{ ...good, nextCursor: cursor(51) + "A" }], [{ ...good, nextCursor: undefined }], [{ ...good, extra: 1 }],
        [{ ...good, messages: good.messages.slice(1), nextCursor: cursor(52) }],
        [{ ...good, messages: range(50, 100) }], [{ ...good, messages: good.messages.toReversed(), nextCursor: null }],
        [{ ...good, starter: message(3) }], [{ ...good, messages: range(2, 5), nextCursor: null }],
        [{ thread, messages: good.messages, nextCursor: null }], [legacy(5)], [good, 100n]
    ]) assert.throws(() => parseForumThreadPage(page, before));
});

test("numbers above the exact range of a JavaScript number follow small ones", () => {
    const large = 1585446912000000001n;
    const page = {
        thread, starter: message(2), messages: [...range(4, 51), message(large), message(large + 1n)], nextCursor: cursor(4)
    };
    assert.deepEqual(parseForumThreadPage(page), page);
    assert.throws(() => parseForumThreadPage({ ...page, messages: page.messages.with(48, message(large + 1n)) }));
    assert.throws(() => parseForumThreadPage({ ...page, nextCursor: cursor(large) }));
    assert.throws(() => parseForumThreadPage({ ...page, messages: [message(large)], nextCursor: null }, large));
    // One more reply, one number above the last.
    const newest = { ...page, messages: [...range(5, 51), ...[0n, 1n, 2n].map(step => message(large + step))], nextCursor: cursor(5) };
    const state = refreshThread(refreshThread(undefined, page), newest);
    assert.deepEqual(state.replies, [message(4), ...newest.messages]);
    assert.equal(state.nextCursor, cursor(4));
});

test("only exact page requests may carry the bearer", () => {
    const allowed = query => parseMemberForumRequest(id, "GET", path + query) === "forum-thread";
    for (const query of ["", "?limit=50", "?limit=50&cursor=" + cursor(51)]) assert.ok(allowed(query), query);
    for (const query of ["?", "?limit=51", "?cursor=" + cursor(51), "?limit=50&cursor=", "?limit=50&cursor=51",
        "?limit=50&cursor=" + cursor(0), "?limit=50&cursor=mhc1" + cursor(51).slice(4), "?limit=50&limit=50",
        "?limit=50&cursor=" + cursor(51) + "&x=1", "?limit=50&cursor=" + cursor(51) + "#x"]) assert.ok(!allowed(query), query);
});

async function client(capability, ...replies) {
    const paths = [];
    const queue = [example, { id, name: "Retro", membership: { version: 1, direct: true }, ...capability }, {
        members: [{ id: alice, name: "Member " + alice.slice(2, 10), role: "Members", color: "#C0C5CE" }],
        channels: [{ id: "help", name: "Help", category: "Text", topic: "", type: "forum", canSend: false, canPost: true, canModerate: false,
            forum: { guidelines: "Read.", tags: [{ id: "bug", name: "Bug", required: false, restricted: false }] } }]
    }, ...replies];
    const chat = createChat(() => ({
        canSend: true,
        member: { domain: "games.example", origin: example.origin, id, memberId: alice, current: () => true, trusts: () => true, invalidate() {} },
        async request(_host, requested) {
            paths.push(requested);
            const reply = queue.shift();
            if (reply instanceof Error) throw reply;
            return reply;
        }
    }));
    await chat.community(address);
    paths.length = 0;
    return { paths, read: token => chat.forumThread(address, example.origin, id, "help", "thread-1", token) };
}

test("the client asks for pages only from a host that names them", async () => {
    const pages = await client({ forumPagination: { version: 1 } }, serve(100), serve(100, 51), serve(100));
    assert.deepEqual(await pages.read(), serve(100));
    assert.deepEqual(await pages.read(cursor(51)), serve(100, 51));
    await assert.rejects(pages.read(cursor(51)), /Invalid forum thread page/, "the newest page is not the older one");
    await assert.rejects(pages.read("51"), /Invalid forum thread cursor/);
    assert.deepEqual(pages.paths, ["?limit=50", "?limit=50&cursor=" + cursor(51), "?limit=50&cursor=" + cursor(51)].map(query => path + query));

    const old = await client({}, legacy(4));
    assert.deepEqual(await old.read(), legacy(4));
    await assert.rejects(old.read(cursor(51)), /Forum pages unavailable/);
    assert.deepEqual(old.paths, [path]);
    await assert.rejects(client({ forumPagination: { version: 2 } }), /Unsupported forum pagination/);
});

test("a page of another thread or channel is refused", async () => {
    for (const changes of [{ id: "thread-2" }, { channelId: "other" }]) {
        const other = { ...thread, ...changes };
        const pages = await client({ forumPagination: { version: 1 } }, { ...serve(100), thread: other }, { ...serve(100, 51), thread: other });
        await assert.rejects(pages.read(), /Invalid forum thread page/);
        await assert.rejects(pages.read(cursor(51)), /Invalid forum thread page/);
        const old = await client({}, { ...legacy(4), thread: other });
        await assert.rejects(old.read(), /Invalid forum thread page/);
    }
});

test("only a cursor that the host refuses is expired", async () => {
    const pages = await client({ forumPagination: { version: 1 } }, new BadRequestResponse("400"), new BadRequestResponse("400"), new Error("500"));
    assert.equal(await pages.read(cursor(51)), "expired");
    await assert.rejects(pages.read(), /Forum request failed/);
    await assert.rejects(pages.read(cursor(51)), /Forum request failed/);
});

test("a thread that the host no longer shows is missing, on every kind of read", async () => {
    const gone = () => new NotFoundResponse("404");
    const pages = await client({ forumPagination: { version: 1 } }, gone(), gone(), new Error("500"));
    assert.equal(await pages.read(), "missing");
    assert.equal(await pages.read(cursor(51)), "missing");
    await assert.rejects(pages.read(), /Forum request failed/);
    const old = await client({}, gone(), new Error("500"));
    assert.equal(await old.read(), "missing");
    await assert.rejects(old.read(), /Forum request failed/);
});

// Rows are 100 high. The scroller holds them after a 40 high header and button.
function layout() {
    const scroller = { scrollTop: 0, height: 600 };
    const ref = {
        getDistanceFromTop: () => scroller.scrollTop,
        getDistanceFromBottom: () => 40 + rows.size * 100 - scroller.height - scroller.scrollTop,
        scrollTo: ({ to }) => { scroller.scrollTop = to; },
        scrollToBottom: () => { scroller.scrollTop += ref.getDistanceFromBottom(); }
    };
    // The place only holds if the view moves this scroller, which it must also render.
    const ScrollerAuto = ({ ref: target, className, onScroll, children }) => {
        scroller.scrolled = onScroll;
        assert.match(className, /\bic-forum-scroller\b/);
        target.current = ref;
        return children;
    };
    const rows = new Map();
    const place = (_tree, all) => {
        const shown = all(({ props }) => props.className === "ic-forum-message");
        const live = new Set(shown.map(node => node.key));
        for (const [key, row] of rows) if (!live.has(key)) { row.isConnected = false; rows.delete(key); }
        shown.forEach((node, index) => {
            if (!rows.has(node.key)) rows.set(node.key, { isConnected: true,
                getBoundingClientRect() { return { top: 40 + this.index * 100 - scroller.scrollTop }; } });
            const row = rows.get(node.key);
            row.index = index;
            if (node.props.ref) node.props.ref.current = row;
        });
    };
    return { scroller, place, ScrollerAuto, distance: ref.getDistanceFromBottom, top: number => rows.get("fmsg-" + number).getBoundingClientRect().top };
}

async function open(read, reply) {
    const { scroller, place, top, distance, ScrollerAuto } = layout();
    const ui = createRuntime({ commit: place });
    const { ForumThreadView } = ui.load("ForumThreadView.tsx", "ForumThreadView", { ScrollerAuto, forum: { forumThread: read, forumReply: reply } });
    const ended = [], missing = [], reload = { current() {} };
    const session = { visit: "visit", memberId: alice, check() {}, disconnect() {} };
    const channel = { id: "help", canPost: true, canModerate: false };
    const show = () => ui.render(ForumThreadView, {
        room: { address, server: { origin: example.origin, id, members: [], canSend: true }, channel, session, revoked: () => ended.push(true) },
        thread, tags: [], onBack() {}, onMissing: () => missing.push(true), onUpdated() {}, threadReload: reload,
        limited: undefined, waitSeconds: 0, setLimited() {}, draft: { text: reply ? "Hello" : "" }, update() {}
    });
    show();
    await ui.settle();
    return {
        ui, scroller, top, ended, missing, distance, scrolled: () => scroller.scrolled(),
        shown: () => ui.all(({ props }) => props.className === "ic-forum-message").map(node => Number(node.key.slice(5))),
        async press(label) { ui.button(label).props.onClick(); await ui.settle(); },
        async close() { ui.render(() => null, {}); await ui.settle(); },
        async refresh() { reload.current(); await ui.settle(); }
    };
}

test("the thread opens on the newest replies and keeps the reader's place", async () => {
    let last = 207;
    const view = await open(async (...args) => serve(last, args[6] && below(args[6])));
    assert.deepEqual(view.shown(), [2, ...sequence(158, 207)]);
    view.scroller.scrollTop = 130;
    const place = view.top(158);
    await view.press("Load older replies");
    assert.deepEqual(view.shown(), [2, ...sequence(108, 207)]);
    assert.equal(view.top(158), place);
    last = 210;
    await view.refresh();
    assert.equal(view.top(158), place, "new replies at the end move nothing");
    for (let page = 0; page < 3; page++) await view.press("Load older replies");
    assert.deepEqual(view.shown(), sequence(2, 210));
    assert.equal(view.top(158), place);
    assert.equal(view.ui.button("Load older replies").props["aria-disabled"], true, "it stays, as in text channels");
    assert.match(view.ui.text(), /Beginning of thread/);
    const short = await open(async () => serve(20));
    assert.equal(short.ui.button("Load older replies"), undefined);
});

test("an older page that lost its place changes neither the replies nor the scroll position", async () => {
    let last = 207;
    const pending = Promise.withResolvers();
    const view = await open((...args) => args[6] ? pending.promise : Promise.resolve(serve(last)));
    await view.press("Load older replies");
    assert.equal(view.ui.button("Load older replies").props["aria-disabled"], true);
    last = 300;
    await view.refresh();
    pending.resolve(serve(207, 158));
    await view.ui.settle();
    assert.deepEqual(view.shown(), [2, ...sequence(251, 300)]);
    assert.equal(view.ui.button("Load older replies").props["aria-disabled"], false);
    view.scroller.scrollTop = 900;
    last = 301;
    await view.refresh();
    assert.equal(view.scroller.scrollTop, 900);
});

test("a failed older page can be retried and a revoked one ends the view", async () => {
    const answers = [async () => serve(100), async () => { throw new Error("offline"); }, async () => serve(100, 51),
        async () => { throw new UnauthorizedResponse("401"); }];
    const view = await open(() => answers.shift()());
    await view.press("Load older replies");
    assert.match(view.ui.text(), /Couldn’t load older replies/);
    assert.deepEqual(view.shown(), [2, ...sequence(51, 100)]);
    await view.press("Retry loading older replies");
    assert.deepEqual(view.shown(), sequence(2, 100));
    assert.deepEqual(view.ended, []);

    const revoked = await open((...args) => args[6] ? answers[0]() : Promise.resolve(serve(100)));
    await revoked.press("Load older replies");
    assert.deepEqual(revoked.ended, [true]);
});

test("a missing thread closes on a refresh and on older replies, and only then", async () => {
    for (const act of [view => view.refresh(), view => view.press("Load older replies")]) {
        for (const [failure, closes] of [[new NotFoundResponse("404"), true], [new Error("500"), false], [new BadRequestResponse("400"), false]]) {
            const pages = await client({ forumPagination: { version: 1 } }, serve(100), failure, serve(100));
            const view = await open((...args) => pages.read(args[6]));
            await act(view);
            assert.deepEqual([view.missing, view.ended], [closes ? [true] : [], []], failure.message);
        }
    }
});

test("a cursor from an old host key starts the thread again from its newest replies", async () => {
    let last = 207, key = "old";
    const reads = [];
    const view = await open(async (...args) => {
        reads.push(args[6]);
        if (args[6] && key === "new" && args[6].endsWith("A")) return "expired";
        const page = serve(last, args[6] && below(args[6]));
        return key === "new" && page.nextCursor ? { ...page, nextCursor: page.nextCursor.slice(0, -1) + "E" } : page;
    });
    await view.press("Load older replies");
    key = "new";
    last = 209;
    await view.press("Load older replies");
    assert.deepEqual(view.shown(), [2, ...sequence(160, 209)]);
    assert.doesNotMatch(view.ui.text(), /Couldn’t load older replies|Loading/);
    const notice = "This list started again from the newest replies.";
    assert.ok(view.ui.text().includes(notice));
    await view.refresh();
    assert.ok(view.ui.text().includes(notice), "a refresh does not hide it");
    await view.press("Load older replies");
    assert.deepEqual(view.shown(), [2, ...sequence(110, 209)]);
    assert.ok(!view.ui.text().includes(notice));
    assert.equal(reads.length, 6, "one refused read, one restart, one refresh");
    assert.deepEqual(view.ended, []);
});

test("a thread that starts again on one page has nothing older to load", async () => {
    let last = 207, reads = 0;
    const view = await open(async (...args) => {
        reads++;
        return args[6] && last < 207 ? "expired" : serve(last, args[6] && below(args[6]));
    });
    await view.press("Load older replies");
    last = 30;
    await view.press("Load older replies");
    assert.deepEqual(view.shown(), sequence(2, 30));
    assert.match(view.ui.text(), /Beginning of thread/);
    const button = view.ui.button("Load older replies");
    assert.equal(button.props["aria-disabled"], true);
    const before = reads;
    button.props.onClick();
    await view.ui.settle();
    assert.equal(reads, before);
});

test("an expired cursor frees the button, also when the host gives out the same one again", async () => {
    const reads = [];
    let refuse = true;
    const view = await open(async (...args) => { reads.push(args[6]); return args[6] && refuse ? "expired" : serve(207, args[6] && below(args[6])); });
    for (let i = 1; i <= 2; i++) {
        await view.press("Load older replies");
        assert.equal(view.ui.button("Load older replies").props["aria-disabled"], false);
        assert.equal(reads.filter(Boolean).length, i, "one read for each click");
    }
    refuse = false;
    await view.press("Load older replies");
    assert.deepEqual(view.shown(), [2, ...sequence(108, 207)]);
});

test("a quiet thread sends the newest cursor after a refresh that changed no reply", async () => {
    let key = "A";
    const reads = [];
    const signed = page => page.nextCursor ? { ...page, nextCursor: page.nextCursor.slice(0, -1) + key } : page;
    const view = await open(async (...args) => {
        reads.push(args[6]);
        return args[6] && !args[6].endsWith(key) ? "expired" : signed(serve(207, args[6] && below(args[6])));
    });
    key = "E";
    await view.refresh();
    await view.press("Load older replies");
    assert.deepEqual(view.shown(), [2, ...sequence(108, 207)]);
    assert.ok(reads.at(-1).endsWith("E"));
    assert.equal(reads.length, 3);
});

test("a restart that fails says only that, and the button does nothing while it is dimmed", async () => {
    const pending = Promise.withResolvers();
    let reads = 0, offline = false;
    const view = await open(async (...args) => {
        reads++;
        if (args[6]) return pending.promise;
        if (offline) throw new Error("offline");
        return serve(100);
    });
    offline = true;
    await view.press("Load older replies");
    const button = () => view.ui.button("Load older replies").props;
    assert.equal(button()["aria-disabled"], true);
    assert.equal(button().disabled, undefined, "it keeps keyboard focus");
    button().onClick();
    await view.ui.settle();
    assert.equal(reads, 2);
    pending.resolve("expired");
    await view.ui.settle();
    assert.equal(reads, 3);
    assert.match(view.ui.text(), /Can’t refresh this thread/);
    assert.doesNotMatch(view.ui.text(), /started again/);
    assert.equal(button()["aria-disabled"], false);
});

test("an older page that arrives after the thread was closed does nothing", async () => {
    for (const late of ["revoked", "expired", new UnauthorizedResponse("401"), serve(100, 51)]) {
        const pending = Promise.withResolvers();
        let reads = 0;
        const view = await open((...args) => { reads++; return args[6] ? pending.promise : Promise.resolve(serve(100)); });
        await view.press("Load older replies");
        await view.close();
        if (late instanceof Error) pending.reject(late);
        else pending.resolve(late);
        await view.ui.settle();
        assert.deepEqual([view.ended, reads], [[], 2]);
    }
});

test("new replies only scroll for someone at the end, and one's own always does", async () => {
    let last = 207;
    const mine = Promise.withResolvers();
    const view = await open(async (...args) => serve(last, args[6] && below(args[6])), () => mine.promise);
    const end = () => { view.scroller.scrollTop = 1e6; view.scroller.scrollTop += view.distance(); };
    assert.equal(view.scroller.scrollTop, 0, "a thread opens at its start");
    last = 208;
    await view.refresh();
    assert.equal(view.scroller.scrollTop, 0);
    end();
    view.scrolled();
    last = 210;
    await view.refresh();
    assert.equal(view.distance(), 0, "it follows");
    view.scroller.scrollTop = 700;
    view.scrolled();
    last = 211;
    await view.refresh();
    assert.equal(view.scroller.scrollTop, 700);
    view.ui.all(({ type }) => type === "form")[0].props.onSubmit({ preventDefault() {} });
    last = 212;
    mine.resolve({ message: { ...message(212), authorId: alice } });
    await view.ui.settle();
    assert.equal(view.distance(), 0, "the sent reply is in view");
    view.scroller.scrollTop = 700;
    view.scrolled();
    last = 213;
    await view.refresh();
    assert.equal(view.scroller.scrollTop, 700, "once");
});

test("the thread list and a thread fill the chat area with a scroller, and the reply box can shrink", async () => {
    const css = readFileSync(new URL("../plugin/community.css", import.meta.url), "utf8");
    // Discord clips the area. Without these, the views have nothing to scroll or push the replies out.
    assert.match(css, /\.ic-forum-scroller \{\s*flex: 1 1 0;\s*min-height: 3rem;\s*\}/);
    assert.match(css, /\.ic-forum-footer \{\s*flex: 0 1 auto;\s*max-height: 60%;\s*overflow-y: auto;/);
    assert.match(css, /\.ic-forum-composer textarea \{[^}]*max-height: 40vh;/);
    const ui = createRuntime(), scrollers = [];
    const ForumConversation = ui.drafted(ui.load("ForumConversation.tsx", "ForumConversation", {
        ScrollerAuto: ({ className, children }) => { scrollers.push(className); return children; }, forum: { forumList: () => new Promise(() => {}) }
    }).ForumConversation);
    ui.render(ForumConversation, { expanded: false, toggle() {}, room: {
        ids: {}, address, channel: { id: "help", name: "Help", type: "forum", forum: { tags: [] } }, session: { visit: "visit", memberId: alice },
        server: { id, origin: example.origin, members: [] }, revoked: assert.fail
    } });
    assert.deepEqual([...new Set(scrollers)], ["ic-forum-scroller ic-scroller"]);
});

test("the preview of a thread has the community's emoji, never their codes", async () => {
    const ui = createRuntime(), list = { threads: [{ thread, starter: { ...message(2), content: "hi <:frog:7> <:gone:8>" } }], nextCursor: null };
    const ForumConversation = ui.drafted(ui.load("ForumConversation.tsx", "ForumConversation", { forum: { forumList: async () => list } }).ForumConversation);
    const emoji = { byId: new Map([["7", { id: "7", name: "prince", animated: false }]]), pictures: { use: () => () => {}, read: () => failed } }, failed = { state: "failed" };
    ui.render(ForumConversation, { expanded: false, toggle() {}, room: {
        ids: {}, address, channel: { id: "help", name: "Help", type: "forum", forum: { tags: [] } }, session: { visit: "visit", memberId: alice }, emoji,
        server: { id, origin: example.origin, members: [] }, revoked: assert.fail
    } });
    await ui.settle();
    assert.equal(ui.text(ui.all(({ props }) => props.className === "ic-forum-preview")[0]), "hi :prince: :gone:");
});

test("forum text can be selected", () => {
    const css = readFileSync(new URL("../plugin/community.css", import.meta.url), "utf8");
    assert.match(css, /\.ic-forum-guidelines,\s*\.ic-forum-header h2,\s*\.ic-forum-message \{\s*user-select: text;\s*\}/);
});

test("the browser does not move the scroller as well", () => {
    const css = readFileSync(new URL("../plugin/community.css", import.meta.url), "utf8");
    assert.match(css, /\.ic-forum-messages \{\s*overflow-anchor: none;\s*\}/);
});

test("an old host's cut-off thread says so", async () => {
    const view = await open(async () => legacy(201));
    assert.match(view.ui.text(), /can only show the first 200 messages/);
    assert.equal(view.ui.button("Load older replies"), undefined);
});

test("the button for older rows acts only when there is something to do, and says what happened", () => {
    const ui = createRuntime();
    const { LoadOlder } = ui.load("LoadOlder.tsx", "LoadOlder");
    for (const [state, acts, label, status] of [
        ["idle", true, "Load older messages", ""], ["loading", false, "Load older messages", "Loading…"],
        ["failed", true, "Retry loading older messages", "Couldn’t load older messages."], ["end", false, "Load older messages", "Beginning of channel"],
        ["restarted", true, "Load older messages", "This list started again from the newest messages."]
    ]) {
        let loads = 0;
        ui.render(LoadOlder, { state, rows: "messages", list: "channel", load: () => loads++ });
        const button = ui.button(label);
        button.props.onClick();
        assert.deepEqual([loads, button.props["aria-disabled"]], [Number(acts), !acts], state);
        assert.equal(ui.text(ui.all(({ props }) => props.role === "status")[0]), status);
    }
});
