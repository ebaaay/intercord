import type { AttachmentReference, HistoryChanges, Message } from "./chat";

function sameAttachments(previous: AttachmentReference[] = [], next: AttachmentReference[] = []) {
    return previous.length === next.length && previous.every((item, index) => {
        const other = next[index];
        return item.id === other.id && item.filename === other.filename &&
            item.contentType === other.contentType && item.size === other.size && item.sha256 === other.sha256;
    });
}

// A page and a write acknowledgement may arrive in either order. A successful
// page is authoritative, even when its contents are identical to the last one.
export function createHistorySync() {
    let revision = 0;
    let recentReads = 0;

    // A prepend must yield to recent reads and writes without cancelling either.
    function beginPrepend() {
        const started = revision;
        const reads = recentReads;
        return () => started === revision && reads === recentReads;
    }

    function invalidate() {
        revision++;
    }

    function beginRead() {
        recentReads++;
        const started = revision;
        return () => {
            if (started !== revision) return false;
            invalidate();
            return true;
        };
    }

    // A replay may confirm a row outside the current page without a live event.
    // A late acknowledgement may precede a newer edit or deletion on the server.
    async function write<T>(request: () => Promise<T>, apply: (row: T) => void, refresh: () => void, replay = false) {
        const started = revision;
        const row = await request();
        const stale = started !== revision;
        invalidate();
        if (stale || replay) refresh();
        else apply(row);
    }

    return { beginRead, beginPrepend, write, invalidate };
}

function memberSequence(message: Message) {
    if (message.discordId !== undefined) return undefined;
    const match = /^msg-([1-9][0-9]{0,19})$/.exec(message.id);
    if (!match) return undefined;
    const sequence = BigInt(match[1]);
    return sequence <= 0x7fffffffffffffffn ? sequence : undefined;
}

function memberHistoryPage(page: Message[]) {
    return page.length > 0 && page.every(message => memberSequence(message) !== undefined);
}

// A recent page that starts beyond the cached newest sequence cannot be
// merged without hiding an intermediate range that only an older cursor can
// recover. Treat that boundary as a reset so the refreshed frontier stays usable.
export function memberHistoryRefreshHasGap(old: Message[], page: Message[]) {
    if (!old.length || !memberHistoryPage(page)) return false;
    const cachedNewest = memberSequence(old[old.length - 1]);
    const refreshedOldest = memberSequence(page[0])!;
    return cachedNewest !== undefined && refreshedOldest > cachedNewest + 1n;
}

// The later range wins on overlap, including deletions inside its bounds.
export function mergeHistoryPages(earlier: Message[], later: Message[]) {
    if (memberHistoryPage(later)) {
        const first = memberSequence(later[0])!;
        const ids = new Set(later.map(m => m.id));
        // Member rows are chronological keyset pages without Discord IDs.
        // Keep only strictly older rows; gaps, overlap and deletions in the
        // later range are authoritative.
        const prefix = earlier.filter(m => !ids.has(m.id) && (memberSequence(m) ?? first) < first);
        return [...prefix, ...later];
    }
    const first = later[0]?.discordId;
    if (!first) return later;
    const ids = new Set(later.map(m => m.id));
    const deleted = new Set(later.filter(m => m.parentDeleted && m.replyTo).map(m => m.replyTo));
    const prefix = earlier.filter(m => m.discordId && BigInt(m.discordId) < BigInt(first) &&
        !ids.has(m.id) && !deleted.has(m.id)).map(m =>
        deleted.has(m.replyTo) && !m.parentDeleted ? { ...m, parentDeleted: true as const } : m);
    return [...prefix, ...later];
}

// What the host says became of loaded messages that the newest page does not
// cover. The text of a deleted message goes, also from the replies to it.
export function applyHistoryChanges(old: Message[] | undefined, { updated, deleted }: HistoryChanges) {
    if (!old || !updated.length && !deleted.length) return old;
    const current = new Map(updated.map(message => [message.id, message]));
    const gone = new Set(deleted);
    return old.filter(message => !gone.has(message.id)).map(message => current.get(message.id) ??
        (message.replyTo && gone.has(message.replyTo) ? { ...message, parentDeleted: true as const } : message));
}

// The change that last named each message, and the last one that may have changed any of them.
export interface TouchedMessages { any?: string; messages: Record<string, string>; }

export function touchMessages(old: TouchedMessages, { latest, updated, reset }: HistoryChanges, since?: string): TouchedMessages {
    if (reset || since === undefined) return { any: latest, messages: {} };
    if (!updated.length) return old;
    return { ...old, messages: { ...old.messages, ...Object.fromEntries(updated.map(({ id }) => [id, latest])) } };
}

export function refreshHistory(old: Message[] | undefined, page: Message[], expanded: boolean) {
    // Member pages use opaque sequence cursors and may shrink after deletions
    // while still covering the known older history. Legacy Discord pages keep
    // their full-page refresh rule. A refreshed range beyond the cached
    // sequence frontier cannot be merged without dropping the skipped range.
    const member = memberHistoryPage(page);
    const merge = member ? !memberHistoryRefreshHasGap(old ?? [], page) : page.length === 50;
    const rows = expanded && old && merge ? mergeHistoryPages(old, page) : page;
    return old?.length === rows.length && old.every((m, i) => {
        const next = rows[i];
        return m === next || m.id === next.id && m.discordId === next.discordId && m.authorId === next.authorId &&
            m.createdAt === next.createdAt && m.editedAt === next.editedAt &&
            m.replyTo === next.replyTo && m.parentDeleted === next.parentDeleted && m.pinned === next.pinned && m.content === next.content &&
            sameAttachments(m.attachments, next.attachments) && JSON.stringify(m.reactions) === JSON.stringify(next.reactions) &&
            JSON.stringify(m.mentions) === JSON.stringify(next.mentions) && JSON.stringify(m.poll) === JSON.stringify(next.poll) && JSON.stringify(m.stickers) === JSON.stringify(next.stickers) && JSON.stringify(m.embeds) === JSON.stringify(next.embeds) && m.thread?.id === next.thread?.id;
    }) ? old : rows;
}

// A confirmation can outlive the conversation. Block new actions, not writes already in flight.
export function guardHistoryWrite<Args extends unknown[]>(viewOpen: { current: boolean; }, write: (...args: Args) => Promise<void>) {
    return (...args: Args) => viewOpen.current ? write(...args) : Promise.reject(new Error("Channel view is closed"));
}
