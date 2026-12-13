import type { Message } from "./chat";

export interface Draft {
    text: string;
    reply?: Message;
    plain?: boolean;
    sending?: { nonce: string };
    failedNonce?: string;
}

export type DraftChange = Draft | ((current: Draft) => Draft);
export type SendDraft = (draft: Draft, nonce: string) => Promise<void>;

export function updateChannelDraft(drafts: Map<string, Draft>, channel: string, change: DraftChange) {
    const current = drafts.get(channel) ?? { text: "" };
    const next = typeof change === "function" ? change(current) : change;
    return next === current ? drafts : new Map(drafts).set(channel, next);
}

// Retries of an unconfirmed write must keep their nonce until the operator
// would see a different payload, even if the editor repeats its change event.
export function changeDraft(draft: Draft, text: string, reply?: Message): Draft {
    if (draft.sending || (text === draft.text && draft.reply?.id === reply?.id &&
        draft.reply?.discordId === reply?.discordId)) return draft;
    return { text, reply, plain: draft.plain };
}

// A failed native editor must keep its working textarea, not its sent payload.
export function clearSentDraft(draft: Draft): Draft {
    return { text: "", plain: draft.plain };
}

// Clearing a filter cannot reveal a deleted reply target or one outside the page.
export function hasReplyTarget({ reply }: Draft, messages?: readonly Message[]) {
    return !!reply && !!messages?.some(message => message.id === reply.id);
}

// Settle only this attempt, even if the channel is removed and reopened.
// The current draft may have switched to the textarea while we waited.
export async function deliverDraft(draft: Draft, update: (change: DraftChange) => void, send: SendDraft) {
    const attempt = { nonce: draft.failedNonce ?? crypto.randomUUID() };
    update({ ...draft, sending: attempt });
    try {
        await send(draft, attempt.nonce);
    } catch {
        update(current => current.sending === attempt ? { ...current, sending: undefined, failedNonce: attempt.nonce } : current);
        return false;
    }
    update(current => current.sending === attempt ? clearSentDraft(current) : current);
    return true;
}
