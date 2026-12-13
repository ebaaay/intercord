import assert from "node:assert/strict";
import test from "node:test";
import { changeDraft, clearSentDraft, hasReplyTarget, reconcileDelivery } from "../plugin/draft.ts";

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

test("a nonce replay outside the latest 50 refreshes history without appending or regressing the tail", () => {
    const page = Array.from({ length: 50 }, (_, i) => ({ id: "m" + (i + 3) }));
    let current = [...page];
    let polls = 0;
    const append = message => { current = [...current, message].slice(-50); };
    const refresh = () => { polls++; }; // Deliberately leave the authoritative read in flight.
    reconcileDelivery(draft, { id: "m1" }, append, refresh);
    assert.equal(polls, 1);
    assert.deepEqual(current, page);
    assert.equal(current.at(-1).id, "m52");

    reconcileDelivery(changeDraft(draft, "New post"), { id: "m53" }, append, refresh);
    assert.equal(polls, 1);
    assert.equal(current.at(-1).id, "m53");
});
