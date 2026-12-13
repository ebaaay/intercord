import assert from "node:assert/strict";
import test from "node:test";
import { changeDraft, clearSentDraft, deliverDraft, hasReplyTarget, updateChannelDraft } from "../plugin/draft.ts";

const reply = { id: "parent", discordId: "44" };
const draft = { text: "Hi", reply, failedNonce: "retry", plain: true };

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
