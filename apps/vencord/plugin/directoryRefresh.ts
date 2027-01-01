import type { createChat } from "./chat";

type Directory = Awaited<ReturnType<ReturnType<typeof createChat>["community"]>>;

// Within one poll, only an explicit revoke can shrink the visible directory.
// Do not restore those channels from the older read or discard changes to other channels.
export function reconcileDirectory(started: Directory, current: Directory, next: Directory) {
    if (started === current) return next;
    const removed = new Set(started.channels.map(channel => channel.id));
    for (const channel of current.channels) removed.delete(channel.id);
    const kept = removed.size ? { ...next, channels: next.channels.filter(channel => !removed.has(channel.id)) } : next;
    // The read may have begun before a message that was announced meanwhile.
    const before = new Map(started.channels.map(channel => [channel.id, channel.latestMessageId]));
    return withNewest(kept, current.channels.flatMap(({ id, latestMessageId }) =>
        latestMessageId && latestMessageId !== before.get(id) ? [[id, latestMessageId]] : []));
}

const messageNumber = (id = "msg-0") => BigInt(id.slice(4));

// The same directory with the messages that the host has announced since.
export function withNewest(directory: Directory, news: [channel: string, message: string, ...unknown[]][]): Directory {
    const newest = new Map(news.map(([channel, message]) => [channel, message]));
    let changed = false;
    const channels = directory.channels.map(channel => {
        const message = newest.get(channel.id);
        if (!message || messageNumber(message) <= messageNumber(channel.latestMessageId)) return channel;
        changed = true;
        return { ...channel, latestMessageId: message };
    });
    return changed ? { ...directory, channels } : directory;
}

// A reconnect or foreground event can arrive while the minute poll is in flight.
// Coalesce those notices, but never lose the read owed after the last one.
export function createDirectoryRefresh(previous: Directory, read: () => Promise<Directory>,
    apply: (next: Directory | undefined, started: Directory) => void, hidden: () => boolean,
    resume: { current: Directory | undefined; }, visible: () => Directory = () => previous,
    unchanged: (same: Directory) => void = () => {}) {
    let stopped = false;
    let busy = false;
    let queued = false;
    let replacement: Directory | undefined;

    async function refresh() {
        if (stopped || hidden()) return;
        if (replacement) {
            resume.current = replacement;
            return;
        }
        if (busy) {
            queued = true;
            return;
        }
        busy = true;
        queued = false;
        const started = visible();
        let next: Directory | undefined;
        try {
            next = await read();
        } catch {
            // Keep the last directory. Retry only if another notice arrived.
        }
        busy = false;
        if (stopped) return;
        if (next && (next.id !== previous.id || next.origin !== previous.origin ||
            next.guildSnapshot?.id !== previous.guildSnapshot?.id ||
            next.messageActions?.version !== previous.messageActions?.version ||
            next.historyPagination?.version !== previous.historyPagination?.version ||
            next.memberMessageActions?.version !== previous.memberMessageActions?.version ||
            next.messageAttachments?.version !== previous.messageAttachments?.version)) {
            stopped = true;
            apply(undefined, started);
        } else if (next && JSON.stringify(next) !== JSON.stringify(started)) {
            // Apply removals now. Only the effect for this exact snapshot can inherit a queued read.
            replacement = next;
            if (queued) resume.current = next;
            apply(next, started);
        } else {
            if (next) unchanged(next);
            if (queued) refresh();
        }
    }

    const pending = resume.current === previous;
    resume.current = undefined;
    if (pending) refresh();
    return { refresh, stop() { stopped = true; } };
}
