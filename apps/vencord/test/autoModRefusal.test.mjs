import assert from "node:assert/strict";
import test from "node:test";
import { createRuntime } from "./componentRuntime.mjs";
const { AutoModBlock } = await import("../plugin/autoModBlock.ts");
const alice = "m_" + "A".repeat(43), at = "2026-01-02T03:04:05.000Z";
const html = "<b>Be</b> kind [x](https://e.example) <@1>";
const blocked = { autoModMessage: html };
const session = { visit: "v", memberId: alice, check() {}, disconnect() { assert.fail("ended"); } };
const server = { origin: "https://h.test", id: "retro", name: "R", members: [], canSend: true, channels: [], catalogRevision: 1 };
const Tooltip = ({ children }) => children[0]({});
const load = (ui, file, over = {}) => ui.load(file, "", { AutoModBlock, Tooltip, ...over });
const alerts = ui => ui.all(({ props }) => props.role === "alert").map(node => ui.text(node)).filter(Boolean);
const formOf = ui => ui.all(({ type }) => type === "form")[0];
const event = { preventDefault() {} };

test("composer: text stays, notice is text, nothing is sent again by itself", async () => {
    const ui = createRuntime();
    const { Composer } = load(ui, "Composer.tsx");
    let draft = { text: "bad", plain: true, attachments: undefined }, canSend = true; const sent = [];
    const answers = ["503", "block"];
    const send = async (d, nonce) => { sent.push([d.text, nonce]); const a = answers.shift();
        if (a === "503") throw new Error("Unexpected HTTP status 503"); if (a) throw new AutoModBlock(html); };
    const update = c => { draft = typeof c === "function" ? c(draft) : c; show(); };
    const show = (over = {}) => ui.render(Composer, { room: { channel: { id: "g", name: "g", type: "text", canSend: true }, server: { ...server, canSend, ...over }, session }, people: [], draft, update, send, sent() {} });
    show();
    const press = async () => { ui.find("Send message").props.onClick(); await ui.settle(); };
    await press(); assert.ok(ui.button("Retry"));
    ui.button("Retry").props.onClick(); await ui.settle();
    assert.equal(sent[0][1], sent[1][1]);
    assert.deepEqual(alerts(ui), [html]); assert.equal(ui.button("Retry"), undefined);
    assert.equal(ui.all(({ type }) => type === "b" || type === "a").length, 0);
    canSend = false; show(); canSend = true; show({ catalogRevision: 9 }); await ui.settle();
    ui.render(() => null, {}); show(); await ui.settle();
    assert.equal(sent.length, 2); assert.equal(draft.text, "bad"); assert.deepEqual(alerts(ui), [html]);
    await press(); assert.notEqual(sent[2][1], sent[1][1]); assert.equal(draft.text, "");
    assert.deepEqual(alerts(ui), []);
});

async function forum(answers) {
    const ui = createRuntime(), calls = [];
    const thread = n => ({ id: "thread-" + n, channelId: "help", title: "T" + n, authorId: alice, tags: [], starterId: "fmsg-" + n + "0", pinned: false, locked: false, archived: false, visibility: "public", createdAt: at, activityAt: at });
    const starter = n => ({ id: "fmsg-" + n + "0", authorId: alice, content: "D", createdAt: at });
    const write = (kind, make) => async (...args) => { const input = args.find(v => v?.nonce); calls.push({ kind, ...input }); const a = answers.shift(); return a ? a() : make(input); };
    const ForumConversation = ui.drafted(load(ui, "ForumConversation.tsx", { forum: {
        forumList: async () => ({ threads: [{ thread: thread(1), starter: starter(1) }], nextCursor: null }),
        forumThread: async () => ({ thread: thread(1), messages: [starter(1)] }),
        forumReply: write("reply", ({ content }) => ({ thread: thread(1), message: { id: "fmsg-11", authorId: alice, content, createdAt: at } })),
        forumPost: write("post", ({ title, content }) => ({ thread: { ...thread(3), title }, starter: { ...starter(3), content } })) } }).ForumConversation);
    const show = async (s = session, more) => { ui.render(ForumConversation, { room: { ids: {}, address: "h.test", server: { ...server, ...more }, session: s, revoked: () => assert.fail("revoked"),
        channel: { id: "help", name: "Help", type: "forum", canPost: true, forum: { guidelines: "", tags: [{ id: "bug", name: "Bug", required: false, restricted: false }] } } }, expanded: false, toggle() {} }); await ui.settle(); };
    await show();
    return { ui, calls, show, type: async (l, value) => { ui.find(l).props.onChange({ target: { value } }); await ui.settle(); }, submit: async () => { formOf(ui).props.onSubmit(event); await ui.settle(); },
        press: async n => { n.props.onClick(); await ui.settle(); } };
}

test("forum post: title, text and tags stay, new number, no resend", async () => {
    const f = await forum([() => blocked, () => { throw new Error("Unexpected HTTP status 503"); }]);
    await f.type("New thread title", "Bad title"); await f.type("Starter message", "Bad text");
    f.ui.all(({ type, props }) => type === "input" && props.type === "checkbox")[0].props.onChange(); await f.ui.settle();
    await f.submit();
    assert.deepEqual(alerts(f.ui), [html]);
    await f.show({ ...session, visit: "v2" }, { canSend: false }); await f.show();
    assert.equal(f.calls.length, 1);
    assert.equal(f.ui.find("New thread title").props.value, "Bad title"); assert.equal(f.ui.find("Starter message").props.value, "Bad text");
    await f.submit(); await f.submit();
    assert.deepEqual(f.calls.map(c => c.tags.length), [1, 1, 1]);
    assert.notEqual(f.calls[0].nonce, f.calls[1].nonce); assert.equal(f.calls[1].nonce, f.calls[2].nonce, "an unclear one keeps its number");
});

test("forum reply: text stays, new number, also when it is refused after going back", async () => {
    const wait = Promise.withResolvers();
    const f = await forum([() => blocked, () => wait.promise]);
    const open = () => f.press(f.ui.all(({ props }) => props.className === "ic-forum-thread")[0]);
    await open(); await f.type("Reply to thread", "Bad"); await f.submit();
    assert.deepEqual(alerts(f.ui), [html]); assert.equal(f.ui.find("Reply to thread").props.value, "Bad");
    await f.press(f.ui.button("Back to threads")); await open();
    assert.equal(f.calls.length, 1); assert.equal(f.ui.find("Reply to thread").props.value, "Bad");
    await f.submit(); await f.press(f.ui.button("Back to threads"));
    wait.resolve(blocked); await f.ui.settle(); await open();
    assert.equal(f.ui.find("Reply to thread").props.value, "Bad");
    await f.submit();
    assert.equal(new Set(f.calls.map(c => c.nonce)).size, 3);
});

test("edit through the channel view: new number after a block, the same after an unclear answer", async () => {
    const ui = createRuntime(); let history; const nonces = [], answers = [new Error("503"), blocked, null];
    const saved = { id: "msg-1", authorId: alice, content: "x", createdAt: at, editedAt: at };
    const { useHistory } = load(ui, "history.ts", { api: { history: async () => ({ messages: [], authors: [], nextCursor: null }),
        edit: async (...a) => { nonces.push(a.at(-1)); const r = answers.shift(); if (r instanceof Error) throw r; return r ?? saved; } } });
    const room = { address: "h.test", server, channel: { id: "g", name: "g", type: "text" }, revoked() {}, session, refreshDirectory: { current() {} }, attachmentReceipts: new WeakMap(), beginDelete() {} };
    ui.render(function Probe() { history = useHistory(room); return null; }, {}); await ui.settle();
    const message = { id: "msg-1", authorId: alice, content: "old", createdAt: at };
    await assert.rejects(history.edit(message, "bad"), /503/);
    await assert.rejects(history.edit(message, "bad"), e => e instanceof AutoModBlock && e.message === html);
    await history.edit(message, "bad");
    assert.equal(nonces[0], nonces[1]); assert.notEqual(nonces[1], nonces[2]); assert.equal(nonces.length, 3);
});

