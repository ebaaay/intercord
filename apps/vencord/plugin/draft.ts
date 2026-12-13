import type { Message } from "./chat";

export interface Draft {
    text: string;
    reply?: Message;
    plain?: boolean;
    sending?: boolean;
    failedNonce?: string;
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

// Replaying a nonce may confirm a post older than the latest page. It emits
// no new live event, so explicitly refresh instead of appending the old row.
export function reconcileDelivery(draft: Draft, saved: Message, append: (message: Message) => void, refresh: () => void) {
    if (draft.failedNonce) refresh();
    else append(saved);
}
