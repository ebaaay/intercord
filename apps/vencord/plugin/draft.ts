import { AutoModBlock } from "./autoModBlock.ts";
import type { Channel, Message } from "./chat";
import type { SentSticker } from "./expressions";
import type { ForumVisibility } from "./forum";
import type { CleanedFile } from "./imageMetadata";
import type { Picked } from "./mentions";
import type { ActiveLimit, LimitRules, RateLimitedResponse } from "./rateLimit";

// Made by `draftAttachment` only, so that no file skips the cleaning.
export interface DraftAttachment extends CleanedFile {
    nonce: string;
}

export type Unsent = "stopped" | "left" | "failed" | "sticker";

export interface ReplyDraft {
    text: string;
    // An attempt that may be retried with the same nonce while the text is the same.
    attempt?: { key: string; nonce: string; };
}

// The unsent post of a forum, and the unsent replies by thread.
export interface ForumDraft {
    title: string;
    tags: string[];
    content: string;
    visibility: ForumVisibility;
    attempt?: { key: string; nonce: string; };
    replies: Record<string, ReplyDraft>;
}

export interface Draft {
    forum?: ForumDraft;
    text: string;
    reply?: Message;
    // The reply doesn't mention the author it answers.
    quiet?: boolean;
    // Whom the names in the text stand for.
    picked?: Picked[];
    plain?: boolean;
    sending?: { nonce: string };
    failedNonce?: string;
    autoModNotice?: string;
    // The host refused the last attempt, and no earlier one may have been posted.
    refused?: boolean;
    // The host refused the last attempt. Editing does not shorten the wait.
    limited?: ActiveLimit;
    // Why the last attempt ended before the message was posted.
    unsent?: Unsent;
    attachments?: DraftAttachment[];
    // One at a time, as Discord's own box has it.
    stickers?: SentSticker[];
}

export type DraftChange = Draft | ((current: Draft) => Draft);
export type SendDraft = (draft: Draft, nonce: string) => Promise<void>;

// Discord's editor draws this and only reports the plain text back.
export function richValue(text: string) {
    return text.split("\n").map(line => ({ type: "line", children: [{ text: line }] }));
}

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
export function changeDraft(draft: Draft, text: string, reply?: Message, quiet?: boolean): Draft {
    if (draft.sending || (text === draft.text && draft.reply?.id === reply?.id &&
        draft.reply?.discordId === reply?.discordId && (quiet === undefined || quiet === !!draft.quiet))) return draft;
    const silent = quiet ?? (draft.reply?.id === reply?.id && draft.quiet);
    return {
        text, reply, plain: draft.plain, ...reply && silent && { quiet: true }, ...text && draft.picked && { picked: draft.picked },
        ...draft.attachments && { attachments: draft.attachments }, ...draft.stickers && { stickers: draft.stickers },
        ...draft.limited && { limited: draft.limited }
    };
}

export function changeDraftAttachments(draft: Draft, attachments: DraftAttachment[]): Draft {
    if (draft.sending) return draft;
    const next: Draft = { ...draft, attachments };
    delete next.failedNonce;
    delete next.refused;
    if (!attachments.length) delete next.attachments;
    return next;
}

// Another sticker, or none, is another message for the host.
export function changeDraftSticker(draft: Draft, sticker?: SentSticker): Draft {
    if (draft.sending) return draft;
    const next: Draft = { ...draft, ...sticker && { stickers: [{ id: sticker.id, name: sticker.name }] } };
    delete next.failedNonce;
    delete next.refused;
    delete next.unsent;
    if (!sticker) delete next.stickers;
    return next;
}

const stopped = new WeakSet<DraftAttachment>();
// Errors that came before the post of the message.
const unposted = new WeakMap<object, Unsent>();

// Also stops between two files, when nothing is on its way.
export function stopUploads(files: DraftAttachment[]) {
    for (const file of files) stopped.add(file);
}

export async function uploadDraftAttachments(
    files: DraftAttachment[],
    receipts: WeakMap<DraftAttachment, string>,
    open: () => boolean,
    upload: (entry: DraftAttachment, check: () => void) => Promise<string>
) {
    const ids: string[] = [];
    for (const file of files) stopped.delete(file);
    function check() {
        if (!open()) throw new Error("Channel view is closed");
        if (files.some(file => stopped.has(file))) throw new Error("Upload stopped");
    }
    try {
        for (const file of files) {
            check();
            let id = receipts.get(file);
            if (id === undefined) {
                id = await upload(file, check);
                receipts.set(file, id);
            }
            ids.push(id);
        }
        check();
        return ids;
    } catch (error) {
        const failure = error instanceof Error ? error : new Error("Upload failed");
        unposted.set(failure, !open() ? "left" : files.some(file => stopped.has(file)) ? "stopped" : "failed");
        throw failure;
    }
}

// The host posts nothing with a sticker that is gone, and answers a repeated post before it looks for one.
export function stickerRefused(error: unknown) {
    // A file that was refused before has its own reason.
    if (!(error instanceof Error) || unposted.has(error) || !/\bUnexpected HTTP status 422\b/.test(error.message)) return false;
    unposted.set(error, "sticker");
    return true;
}

// A failed native editor must keep its working textarea, not its sent payload.
export function clearSentDraft(draft: Draft): Draft {
    return { text: "", plain: draft.plain };
}

// Clearing a filter cannot reveal a deleted reply target or one outside the page.
export function hasReplyTarget({ reply }: Draft, messages?: readonly Message[]) {
    return !!reply && !!messages?.some(message => message.id === reply.id);
}

// The host has no room for it, so nothing was stored.
export class NoRoom extends Error {}

// Only the message of an error survives desktop IPC.
export function refusedByHost(error: unknown) {
    return error instanceof NoRoom || error instanceof Error && /\bUnexpected HTTP status 403\b/.test(error.message);
}

// Settle only this attempt, even if the channel is removed and reopened.
// The current draft may have switched to the textarea while we waited.
export async function deliverDraft(draft: Draft, update: (change: DraftChange) => void, send: SendDraft, rules?: LimitRules) {
    const attempt = { nonce: draft.failedNonce ?? crypto.randomUUID() };
    const pending: Draft = { ...draft, sending: attempt };
    delete pending.limited;
    delete pending.refused;
    delete pending.autoModNotice;
    delete pending.unsent;
    update(pending);
    try {
        await send(draft, attempt.nonce);
    } catch (error) {
        if (error instanceof AutoModBlock) {
            update(current => current.sending === attempt
                ? { ...current, sending: undefined, failedNonce: undefined, autoModNotice: error.message } : current);
            return false;
        }
        const { limited } = error as Partial<RateLimitedResponse>;
        // An earlier try with this nonce may have been posted without our knowing.
        const unclear = draft.failedNonce && !draft.unsent && !draft.refused;
        const reason = unposted.get(error as object), unsent = unclear && reason !== "sticker" ? undefined : reason;
        const refused = !unclear && refusedByHost(error);
        update(current => current.sending === attempt
            ? { ...current, sending: undefined, failedNonce: attempt.nonce, ...unsent && { unsent }, ...refused && { refused },
                ...limited && { limited: { ...limited, rules } } } : current);
        return false;
    }
    update(current => current.sending === attempt ? clearSentDraft(current) : current);
    return true;
}
