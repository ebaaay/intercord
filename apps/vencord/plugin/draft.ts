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
