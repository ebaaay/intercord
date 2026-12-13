import assert from "node:assert/strict";
import test from "node:test";
import { changeDraft, clearSentDraft, hasReplyTarget } from "../plugin/draft.ts";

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
    const pending = { ...draft, sending: true };
    assert.equal(changeDraft(pending, "edited", reply), pending);
    assert.equal(changeDraft(pending, draft.text), pending);
    assert.equal(changeDraft(pending, draft.text, { id: "other" }), pending);
});

test("a successful retry clears the payload but keeps the fallback editor usable", () => {
    const pending = { ...draft, sending: true };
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
