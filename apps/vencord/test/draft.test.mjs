import assert from "node:assert/strict";
import test from "node:test";
import { changeDraft, changeDraftAttachments, richValue, channelDraftKey, clearSentDraft, deliverDraft, hasReplyTarget, syncChannelDrafts, updateChannelDraft,
    uploadDraftAttachments } from "../plugin/draft.ts";

const reply = { id: "parent", discordId: "44" };
const draft = { text: "Hi", reply, failedNonce: "retry", plain: true };

test("editing text keeps the upload nonce and changing files invalidates the message nonce", () => {
    const file = { file: new File(["hello"], "hello.txt"), nonce: "upload-1" };
    const failed = { ...draft, attachments: [file] };
    assert.equal(changeDraft(failed, failed.text, reply), failed);
    const edited = changeDraft(failed, "New text", reply);
    assert.equal(edited.attachments[0], file);
    assert.equal(edited.failedNonce, undefined);
    const removed = changeDraftAttachments(failed, []);
    assert.equal(removed.attachments, undefined);
    assert.equal(removed.failedNonce, undefined);
    assert.equal(clearSentDraft(failed).attachments, undefined);
});

test("retries reuse confirmed uploads and restart a lost upload with the same nonce", async () => {
    const first = { file: new File(["hello"], "hello.txt"), nonce: "upload-1" };
    const second = { file: new File(["world"], "world.txt"), nonce: "upload-2" };
    const receipts = new WeakMap();
    const attempts = [];
    let open = true;
    async function upload(entry) {
        attempts.push(entry.nonce);
        if (attempts.length === 2) throw new Error("response lost");
        return "id-" + entry.nonce;
    }
    const sendFiles = () => uploadDraftAttachments([first, second], receipts, () => open, upload);
    await assert.rejects(sendFiles(), /response lost/);
    assert.deepEqual(await sendFiles(), ["id-upload-1", "id-upload-2"]);
    assert.deepEqual(await sendFiles(), ["id-upload-1", "id-upload-2"]);
    assert.deepEqual(attempts, ["upload-1", "upload-2", "upload-2"]);
    open = false;
    await assert.rejects(sendFiles(), /Channel view is closed/);
    assert.equal(attempts.length, 3);
});

test("directory refresh keeps renamed drafts but drops removed and remapped channels", () => {
    const general = { id: "general", discordId: "11" };
    const news = { id: "news" };
    const key = channelDraftKey(general);
    const other = { text: "Stay here" };
    const original = syncChannelDrafts([general, news]);
    original.drafts.set(key, draft);
    original.drafts.set(channelDraftKey(news), other);
    const renamed = syncChannelDrafts([news, { ...general, name: "lobby" }], original);
    assert.equal(renamed.drafts.get(key), draft);
    assert.equal(renamed.owners.get(key), original.owners.get(key));
    for (const replacement of [{ ...general, discordId: "12" }, { id: "general" }, { id: "new", discordId: "11" }]) {
        assert.notEqual(channelDraftKey(replacement), key);
        const kept = syncChannelDrafts([replacement, news], original);
        assert.equal(kept.owners.has(key), false);
        assert.equal(kept.drafts.size, 1);
        assert.equal(kept.drafts.get(channelDraftKey(news)), other);
    }
    const removed = syncChannelDrafts([news], original);
    const restored = syncChannelDrafts([general, news], removed);
    assert.equal(restored.drafts.has(key), false);
    assert.notEqual(restored.owners.get(key), original.owners.get(key));
    assert.equal(restored.owners.get(channelDraftKey(news)), original.owners.get(channelDraftKey(news)));
    assert.equal(syncChannelDrafts([], original).drafts.size, 0);
    assert.equal(original.drafts.get(key), draft);
});

test("reselecting a reply or receiving the same editor value preserves retry identity", () => {
    assert.equal(changeDraft(draft, draft.text, { ...reply }), draft);
    const plain = { text: "test", failedNonce: "retry" };
    assert.equal(changeDraft(plain, plain.text), plain);
});

test("a changed payload drops the old nonce and keeps the active editor", () => {
    for (const next of [
        changeDraft(draft, "Edited", reply), changeDraft(draft, draft.text),
        changeDraft(draft, draft.text, { ...reply, id: "other" }),
        changeDraft(draft, draft.text, { ...reply, discordId: "45" })
    ]) {
        assert.equal(next.failedNonce, undefined);
        assert.equal(next.plain, true);
    }
});

test("pending delivery ignores edits, cancellation and new reply targets", () => {
    const pending = { ...draft, sending: { nonce: draft.failedNonce } };
    assert.equal(changeDraft(pending, "edited", reply), pending);
    assert.equal(changeDraft(pending, draft.text), pending);
    assert.equal(changeDraft(pending, draft.text, { id: "other" }), pending);
});

test("a successful retry clears the payload but keeps the fallback editor usable", () => {
    const pending = { ...draft, sending: { nonce: draft.failedNonce } };
    const cleared = clearSentDraft(pending);
    assert.deepEqual(cleared, { text: "", plain: true });
    const next = changeDraft(cleared, "Second message");
    assert.equal(next.text, "Second message");
    assert.equal(next.plain, true);
    assert.equal(next.failedNonce, undefined);
    assert.equal(next.reply, undefined);
    assert.equal(next.sending, undefined);
    assert.equal(clearSentDraft({ text: "Native" }).plain, undefined);
});

test("reply navigation only clears search for a parent in the unfiltered page", () => {
    const other = { id: "other" };
    assert.equal(hasReplyTarget(draft, [other, reply]), true);
    assert.equal(hasReplyTarget(draft, [other]), false);
    assert.equal(hasReplyTarget(draft, []), false);
    assert.equal(hasReplyTarget(draft, undefined), false);
    assert.equal(hasReplyTarget({ text: "" }, [reply]), false);
});

test("falling back during a pending send preserves the textarea, reply and retry identity", async () => {
    const other = { text: "Another channel" };
    let drafts = new Map([["general", { text: "Hi", reply }], ["news", other]]);
    const current = () => drafts.get("general");
    const update = change => { drafts = updateChannelDraft(drafts, "general", change); };
    const attempts = [];
    const first = Promise.withResolvers();
    function send(draft, nonce) {
        attempts.push({ text: draft.text, reply: draft.reply, nonce });
        return attempts.length === 1 ? first.promise : Promise.resolve();
    }

    const pending = deliverDraft(current(), update, send);
    assert.equal(current().sending.nonce, attempts[0].nonce);
    update(value => ({ ...value, plain: true })); // The native editor's error boundary fires.
    first.reject(new Error("Lost acknowledgement"));
    assert.equal(await pending, false);
    assert.deepEqual(current(), { text: "Hi", reply, plain: true, sending: undefined, failedNonce: attempts[0].nonce });

    assert.equal(await deliverDraft(current(), update, send), true);
    assert.deepEqual(attempts[1], attempts[0]);
    assert.deepEqual(current(), { text: "", plain: true });
    update(changeDraft(current(), "Next post"));
    assert.equal(await deliverDraft(current(), update, send), true);
    assert.notEqual(attempts[2].nonce, attempts[0].nonce);
    assert.equal(attempts[2].reply, undefined);
    assert.equal(drafts.get("news"), other);
});

test("only a refusal without an unclear try before it says that nothing was sent", async () => {
    const lost = new Error("Lost acknowledgement");
    // The error as it arrives through desktop IPC.
    const denied = new Error("Error invoking remote method: Error: Unexpected HTTP status 403");
    const cases = [
        [[denied], [true]],
        [[denied, denied], [true, true]],
        // The first try may be stored, whatever the host answers later.
        [[lost, denied, denied], [undefined, undefined, undefined]],
        [[denied, lost, denied], [true, undefined, undefined]]
    ];
    for (const [errors, expected] of cases) {
        let draft = { text: "Hi" };
        const nonces = new Set(), refused = [];
        for (const error of errors) {
            await deliverDraft(draft, change => { draft = typeof change === "function" ? change(draft) : change; },
                async (_, nonce) => { nonces.add(nonce); throw error; });
            refused.push(draft.refused);
        }
        assert.equal(nonces.size, 1);
        assert.deepEqual(refused, expected);
        // Another text is another message, so a refusal is certain again.
        draft = changeDraft(draft, "Changed");
        await deliverDraft(draft, change => { draft = typeof change === "function" ? change(draft) : change; }, async () => { throw denied; });
        assert.equal(draft.refused, true);
    }
});

test("an upload that fails after an unclear try does not say that nothing was sent", async () => {
    const file = { file: new File(["hi"], "a.txt"), nonce: "f" };
    const fail = () => uploadDraftAttachments([file], new WeakMap(), () => true, async () => { throw new Error("offline"); });
    for (const [first, unsent] of [["Lost acknowledgement", undefined], ["Unexpected HTTP status 403", "failed"]]) {
        let draft = { text: "", attachments: [file] };
        const update = change => { draft = typeof change === "function" ? change(draft) : change; };
        await deliverDraft(draft, update, async () => { throw new Error(first); });
        await deliverDraft(draft, update, fail);
        assert.equal(draft.unsent, unsent);
    }
});

test("late completion does not recreate a removed draft", async () => {
    for (const lost of [false, true]) {
        let drafts = new Map([["general", { text: "Hi", reply }]]);
        const update = change => { drafts = updateChannelDraft(drafts, "general", change); };
        const ack = Promise.withResolvers();
        const pending = deliverDraft(drafts.get("general"), update, () => ack.promise);
        drafts = new Map();
        if (lost) ack.reject(new Error("offline"));
        else ack.resolve();
        assert.equal(await pending, !lost);
        assert.equal(drafts.has("general"), false);
    }
});

test("a late completion cannot settle a newer send after the same channel reopens", async () => {
    for (const lost of [false, true]) {
        let drafts = new Map([["general", { text: "First" }]]);
        const update = change => { drafts = updateChannelDraft(drafts, "general", change); };
        const current = () => drafts.get("general");
        const first = Promise.withResolvers();
        const second = Promise.withResolvers();
        const oldSend = deliverDraft(current(), update, () => first.promise);
        drafts = new Map([["general", { text: "Second", plain: true }]]);
        const newSend = deliverDraft(current(), update, () => second.promise);
        const pending = current();
        if (lost) first.reject(new Error("offline"));
        else first.resolve();
        await oldSend;
        assert.equal(current(), pending);
        second.resolve();
        assert.equal(await newSend, true);
        assert.deepEqual(current(), { text: "", plain: true });
    }
});

test("the editor gets a kept draft line by line, with every space", () => {
    assert.deepEqual(richValue("  @everyone 🎉\n\nsecond  "), ["  @everyone 🎉", "", "second  "]
        .map(text => ({ type: "line", children: [{ text }] })));
});
