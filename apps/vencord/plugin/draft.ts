import type { StorageReason, AttachmentRefusedResponse } from "./attachmentRefusal";
import type { Channel, Message } from "./chat";
import type { ActiveLimit, LimitRules, RateLimitedResponse } from "./rateLimit";

export interface DraftAttachment {
    file: File;
    nonce: string;
}

export interface Draft {
    text: string;
    reply?: Message;
    plain?: boolean;
    sending?: { nonce: string };
    failedNonce?: string;
    // The host answered the last attempt with a refusal, so nothing was sent.
    refused?: boolean;
    // The host refused the last attempt. Editing does not shorten the wait.
    limited?: ActiveLimit;
    attachments?: DraftAttachment[];
    // Whose space for files is full. Only other files can change that.
    noSpace?: StorageReason;
}

export type DraftChange = Draft | ((current: Draft) => Draft);
export type SendDraft = (draft: Draft, nonce: string) => Promise<void>;

// A directory refresh can reuse a local ID for a different wire channel.
// Use the same identity for stored drafts and the mounted conversation.
export function channelDraftKey(channel: Channel) {
    return `${channel.id}:${channel.discordId ?? ""}`;
}

export interface ChannelDrafts {
    owners: Map<string, symbol>;
    drafts: Map<string, Draft>;
}

// A channel that disappeared and returned with the same IDs is a new lifetime.
// Keep the token across renames so a pending delivery can still settle.
export function syncChannelDrafts(channels: Channel[], previous?: ChannelDrafts): ChannelDrafts {
    const owners = new Map<string, symbol>();
    const drafts = new Map<string, Draft>();
    for (const channel of channels) {
        const key = channelDraftKey(channel);
        owners.set(key, previous?.owners.get(key) ?? Symbol());
        const draft = previous?.drafts.get(key);
        if (draft) drafts.set(key, draft);
    }
    return { owners, drafts };
}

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
    return {
        text, reply, plain: draft.plain, ...draft.attachments && { attachments: draft.attachments },
        ...draft.limited && { limited: draft.limited }, ...draft.noSpace && { noSpace: draft.noSpace }
    };
}

export function changeDraftAttachments(draft: Draft, attachments: DraftAttachment[]): Draft {
    if (draft.sending) return draft;
    const next: Draft = { ...draft, attachments };
    delete next.failedNonce;
    delete next.refused;
    delete next.noSpace;
    if (!attachments.length) delete next.attachments;
    return next;
}

export async function uploadDraftAttachments(
    files: DraftAttachment[],
    receipts: WeakMap<DraftAttachment, string>,
    open: () => boolean,
    upload: (entry: DraftAttachment) => Promise<string>
) {
    const ids: string[] = [];
    for (const file of files) {
        if (!open()) throw new Error("Channel view is closed");
        let id = receipts.get(file);
        if (id === undefined) {
            id = await upload(file);
            receipts.set(file, id);
        }
        ids.push(id);
    }
    if (!open()) throw new Error("Channel view is closed");
    return ids;
}

// The host removes a file that waited too long for its message. Upload the files
// again, once, when it refuses one that an earlier attempt had uploaded.
export async function sendWithAttachments<T>(
    files: DraftAttachment[],
    receipts: WeakMap<DraftAttachment, string>,
    upload: () => Promise<string[]>,
    post: (ids: string[]) => Promise<T>
) {
    const reused = files.some(file => receipts.has(file));
    try {
        return await post(await upload());
    } catch (error) {
        if ((error as Partial<AttachmentRefusedResponse>).attachmentRefused !== "files") throw error;
        for (const file of files) receipts.delete(file);
        if (!reused) throw error;
    }
    return post(await upload());
}

// A failed native editor must keep its working textarea, not its sent payload.
export function clearSentDraft(draft: Draft): Draft {
    return { text: "", plain: draft.plain };
}

// Clearing a filter cannot reveal a deleted reply target or one outside the page.
export function hasReplyTarget({ reply }: Draft, messages?: readonly Message[]) {
    return !!reply && !!messages?.some(message => message.id === reply.id);
}

// Only the message of an error survives desktop IPC.
export function refusedByHost(error: unknown) {
    return error instanceof Error && /\bUnexpected HTTP status 403\b/.test(error.message);
}

// Settle only this attempt, even if the channel is removed and reopened.
// The current draft may have switched to the textarea while we waited.
export async function deliverDraft(draft: Draft, update: (change: DraftChange) => void, send: SendDraft, rules?: LimitRules) {
    const attempt = { nonce: draft.failedNonce ?? crypto.randomUUID() };
    const pending: Draft = { ...draft, sending: attempt };
    delete pending.limited;
    delete pending.refused;
    delete pending.noSpace;
    update(pending);
    try {
        await send(draft, attempt.nonce);
    } catch (error) {
        const { limited, attachmentRefused } = error as Partial<RateLimitedResponse & AttachmentRefusedResponse>;
        update(current => current.sending === attempt
            ? { ...current, sending: undefined, failedNonce: attempt.nonce,
                ...(attachmentRefused === "files" || refusedByHost(error)) && { refused: true },
                ...attachmentRefused && attachmentRefused !== "files" && { noSpace: attachmentRefused },
                ...limited && { limited: { ...limited, rules } } } : current);
        return false;
    }
    update(current => current.sending === attempt ? clearSentDraft(current) : current);
    return true;
}
