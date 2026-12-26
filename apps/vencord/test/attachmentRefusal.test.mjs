import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime, modules } from "./componentRuntime.mjs";

const { changeDraft, changeDraftAttachments, deliverDraft } = modules["./draft"];
const alice = "m_" + "A".repeat(43), fileId = "att-" + "a".repeat(64);
const session = { visit: "visit", memberId: alice, memberLabel: "Alice", check() {}, disconnect() {} };
const server = { id: "retro", origin: "https://host.test", name: "Retro", canSend: true, messageAttachments: true, members: [{ id: alice, name: "Alice" }] };
const channel = { id: "general", name: "general", type: "text", canSend: true, canAttach: true };
const saved = { id: "msg-1", authorId: alice, content: "Hello", createdAt: "2026-01-02T03:04:05.000Z" };
const entry = nonce => ({ file: new File(["hello"], nonce + ".txt"), nonce });

// The real hook and the real delivery, with a host that answers from a list.
async function history({ uploads = [], posts = [] }) {
    const ui = createRuntime(), seen = [];
    const attachmentReceipts = new WeakMap();
    let current;
    const { useHistory } = ui.load("history.ts", "useHistory", {
        api: { history: async () => ({ messages: [], authors: [], nextCursor: null }) },
        attachmentApi: {
            attachmentUpload: async (...args) => { seen.push("upload " + args[4].nonce); return uploads.shift() ?? { id: fileId }; },
            send: async (...args) => { seen.push("post " + args.at(-1).length); return posts.shift() ?? saved; }
        }
    });
    const room = { address: "host.test", server, channel, session, revoked() {}, refreshDirectory: { current() {} }, attachmentReceipts, beginDelete() {} };
    ui.render(function Probe() { current = useHistory(room); return null; }, {});
    await ui.settle();
    const state = { draft: undefined, seen, attachmentReceipts };
    state.send = draft => {
        state.draft = draft;
        return deliverDraft(draft, change => { state.draft = typeof change === "function" ? change(state.draft) : change; }, current.send);
    };
    return state;
}

test("a full space keeps the message and its files, and posts nothing", async () => {
    const files = [entry("one"), entry("two")];
    const view = await history({ uploads: [undefined, { attachmentRefused: "member_storage" }] });
    assert.equal(await view.send({ text: "Hello", attachments: files }), false);
    assert.deepEqual(view.seen, ["upload one", "upload two"]);
    assert.deepEqual([view.draft.text, view.draft.attachments, view.draft.noSpace], ["Hello", files, "member_storage"]);
    assert.equal(changeDraft(view.draft, "Changed").noSpace, "member_storage");
    assert.equal(changeDraftAttachments(view.draft, [files[0]]).noSpace, undefined);
    let failed = view.draft;
    await deliverDraft(failed, change => { failed = typeof change === "function" ? change(failed) : change; }, async () => { throw new Error("offline"); });
    assert.equal(failed.noSpace, undefined, "another failure is not a full space");
    assert.equal(await view.send(changeDraftAttachments(view.draft, [files[0]])), true);
    assert.deepEqual(view.seen.slice(2), ["post 1"], "the first file is already there");
    assert.equal(view.draft.text, "");
});

test("a file that the host removed meanwhile is uploaded once more", async () => {
    const gone = { attachmentRefused: "files" };
    const files = [entry("one")];
    const view = await history({ posts: [gone] });
    view.attachmentReceipts.set(files[0], fileId);
    assert.equal(await view.send({ text: "Hello", attachments: files }), true);
    assert.deepEqual(view.seen, ["post 1", "upload one", "post 1"]);

    const refused = await history({ posts: [gone, gone] });
    refused.attachmentReceipts.set(files[0], fileId);
    assert.equal(await refused.send({ text: "Hello", attachments: files }), false);
    assert.deepEqual(refused.seen, ["post 1", "upload one", "post 1"], "never in a loop");

    // These were uploaded a moment ago, so age is not why the host refused them.
    const fresh = await history({ posts: [gone] });
    assert.equal(await fresh.send({ text: "Hello", attachments: files }), false);
    assert.deepEqual(fresh.seen, ["upload one", "post 1"]);
    assert.deepEqual([fresh.draft.text, fresh.draft.refused, fresh.draft.noSpace], ["Hello", true, undefined]);
    assert.equal(await fresh.send(fresh.draft), true, "Retry uploads it again");
    assert.deepEqual(fresh.seen.slice(2), ["upload one", "post 1"]);
});

test("the composer says whose space is full instead of offering Retry", async () => {
    const ui = createRuntime();
    const { Composer } = ui.load("Composer.tsx", "Composer", { attachmentApi: {}, Tooltip: ({ children }) => children[0]({}) });
    const show = draft => ui.render(Composer, { room: { channel, server, session }, people: [], update() {}, send() {}, sent() {},
        draft: { text: "Hello", plain: true, failedNonce: "n", attachments: [entry("one")], ...draft } });
    show({ noSpace: "member_storage" });
    assert.match(ui.text(), /You have no space left for files in this community\. Your message was kept\. Remove files to send it\./);
    assert.doesNotMatch(ui.text(), /Couldn’t confirm delivery/);
    show({ noSpace: "community_storage" });
    assert.match(ui.text(), /This community has no space left for files\./);
    show({ refused: true });
    assert.match(ui.text(), /This message wasn’t sent\. The community refused it/);
    show({});
    assert.doesNotMatch(ui.text(), /space left/);
});
